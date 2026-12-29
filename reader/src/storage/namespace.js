/**
 * 账号分区（2026-12-27 Ferrari 裁 A/A；方案台账 §8.11）。
 *
 * 一件事：**本机的用户数据按账号分区，未登录＝游客区**。同机换账号（登出／登入另一号）
 * 不得看到或补发上一账号的数据。
 *
 * 命名空间（namespace）：
 *   · 游客区 = ''（旧键兼容：**不加前缀**，老键原样读写 —— 现有测试与老用户数据都走这条路）
 *   · 账号区 = 'u.<syncCode>'（键前缀 `mrns.u.<CODE>.`；IndexedDB 库名 `my-reader-books:u.<CODE>`）
 * 为什么用 syncCode 而不是 user.id：① 它是服务端给账号的主码（认领一次后永不改）；
 * ② 老版本离线时本地只有 `reader-sync-code`，没有 user.id —— 首次迁移据此就能判归属，不依赖联网。
 *
 * 一次性老数据迁移（`initNamespace`，启动最早、同步跑）：
 *   · 旧键里存在合法 `reader-sync-code`（旧版只有登录认领过才会写）→ 所有无前缀数据键搬到
 *     `u.<该码>`（＝最后认领/登录过的那个账号）；旧书库 `my-reader-books` 拷到
 *     `my-reader-books:u.<该码>` 再删旧库（`legacyDb.js`）。
 *   · 没有旧同步码（从未登录过的纯游客）→ 旧数据留在原地＝游客区，不搬。
 *   · 写 `mr.ns.migrated.v1`，之后不再迁；启动分区取 `mr.ns.current`（上次会话），缺省游客区。
 *
 * 切区（`setNamespace`）：订阅者（useSync / useVocabulary / localAdapter / bookDb / bookSync）
 * 各自重载内存态；在途请求由调用方带「发起时分区」守卫，回包跨区丢弃。
 * 该模块自身不 import 任何业务模块（`legacyDb` 用动态 import，避免环）。
 */

export const NS_PREFIX = 'mrns.'
export const NS_CURRENT_KEY = 'mr.ns.current'
export const NS_MIGRATED_KEY = 'mr.ns.migrated.v1'
export const BOOK_DB_BASE = 'my-reader-books'

/** 同步码形状（与 useSync / tenant / worker 同口径：8 位大写字母数字） */
const CODE_RE = /^[A-Z0-9]{8}$/

/** 旧/新同步码归一：去除非字母数字、转大写；不合格回 '' */
export function normalizeSyncCode(raw) {
  const clean = (raw == null ? '' : raw + '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return CODE_RE.test(clean) ? clean : ''
}

/** 账号主码 → 命名空间（空码 → 游客区 ''） */
export function nsOfCode(code) {
  const c = normalizeSyncCode(code)
  return c ? 'u.' + c : ''
}

/** 命名空间 → 账号主码（游客区 / 非法 → ''） */
export function codeOfNs(ns) {
  if (typeof ns !== 'string' || !ns.startsWith('u.')) return ''
  const c = ns.slice(2)
  return CODE_RE.test(c) ? c : ''
}

/** 规范化命名空间：只认 '' 或合法 `u.<CODE>`，其余一律游客区 */
export function normalizeNs(ns) {
  return nsOfCode(codeOfNs(ns))
}

export function isAccountNs(ns) {
  return codeOfNs(ns) !== ''
}

/**
 * 哪些键是「用户数据 / 同步态」（要分区、要随迁移搬家）。
 * 设备级键（mr.ns.*、mr-auth-seen、reader-gen-note-*、mr-feedback-key、mr.phrase.cloudVersions.v1）
 * 不在其中 —— 它们是设备偏好/配置缓存，不属于任何账号。
 */
export function isNamespacedDataKey(key) {
  if (typeof key !== 'string' || !key) return false
  if (key === 'reader-sync-code' || key === 'reader-sync-conflicts') return true
  if (key === 'reader-books-retired' || key === 'reader-books-to-publish') return true
  if (key === 'reader-audio-index' || key === 'reader-last-export-at') return true
  if (key === 'reader-progress-resets' || key === 'reader-progress-watermark') return true
  if (key === 'mr.phrase.corrections.v1') return true
  if (key.startsWith('reader-vocab-') || key.startsWith('reader-records-')) return true
  if (key.startsWith('reader-reading-pos:') || key.startsWith('reader-audio-pos:')) return true
  if (key.startsWith('mr.phrase.cloud.')) return true
  return false
}

function safeStorage() {
  try { return globalThis.localStorage || null } catch { return null }
}

let _ns = ''
let _epoch = 0
let _booted = false
let _dbMigration = Promise.resolve()
const _listeners = []

export function currentNs() { return _ns }
export function nsEpoch() { return _epoch }

/** 分区内的本地键（默认当前分区）：游客区不加前缀（旧键兼容）；账号区加 `mrns.<ns>.` */
export function nsKey(key, ns = _ns) {
  return ns ? NS_PREFIX + ns + '.' + key : key
}

/** 完整 localStorage 键 → 当前分区的本地键；不属于当前分区 → null */
export function toLocalKey(fullKey, ns = _ns) {
  if (typeof fullKey !== 'string') return null
  if (ns) {
    const p = NS_PREFIX + ns + '.'
    return fullKey.startsWith(p) ? fullKey.slice(p.length) : null
  }
  if (fullKey.startsWith(NS_PREFIX)) return null
  return fullKey
}

/** BYO 书库 IndexedDB 名：游客区 = 老库名（兼容）；账号区 = `my-reader-books:u.<CODE>` */
export function bookDbNameFor(ns = _ns) {
  return ns ? BOOK_DB_BASE + ':' + ns : BOOK_DB_BASE
}

/** 订阅分区变化（切区/迁移后重载内存态）。返回退订函数 */
export function onNamespaceChange(fn) {
  if (typeof fn !== 'function') return () => {}
  _listeners.push(fn)
  return () => {
    const i = _listeners.indexOf(fn)
    if (i >= 0) _listeners.splice(i, 1)
  }
}

/** 列出某个分区在 base 存储里的「本地键」（去前缀；不含设备级键） */
export function listNsKeys(store, ns = _ns) {
  const out = []
  if (!store || typeof store.key !== 'function') return out
  const prefix = ns ? NS_PREFIX + ns + '.' : ''
  try {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i)
      if (!k) continue
      if (ns) {
        if (!k.startsWith(prefix)) continue
        const local = k.slice(prefix.length)
        if (isNamespacedDataKey(local)) out.push(local)
      } else {
        if (k.startsWith(NS_PREFIX)) continue
        if (isNamespacedDataKey(k)) out.push(k)
      }
    }
  } catch { /* 私有模式 */ }
  return out
}

/**
 * 把数据从分区 from 搬到 to（本地键原样保留，只换前缀）。
 * 目标已存在同名键时不覆盖目标（保留目标，删源，避免两处并存）。
 * @returns {number} 搬动的键数
 */
export function moveNamespaceData(fromNs, toNs, { store = null } = {}) {
  const s = store || safeStorage()
  if (!s) return 0
  const from = normalizeNs(fromNs)
  const to = normalizeNs(toNs)
  if (from === to) return 0
  let moved = 0
  for (const local of listNsKeys(s, from)) {
    const src = nsKey(local, from)
    const dst = nsKey(local, to)
    let raw
    try { raw = s.getItem(src) } catch { continue }
    if (raw == null) continue
    try {
      if (s.getItem(dst) == null) s.setItem(dst, raw)
      s.removeItem(src)
      moved++
    } catch { /* 单键失败不影响其余 */ }
  }
  return moved
}

/**
 * 一次性老数据迁移（本地键）。幂等：已迁过（`mr.ns.migrated.v1`）直接回 no-op。
 * @returns {{migrated:boolean, target:string, dbTarget:string}} target = 搬去的命名空间（''=留游客区）
 */
export function migrateLegacyData({ store = null } = {}) {
  const s = store || safeStorage()
  if (!s) return { migrated: false, target: '', dbTarget: '' }
  try {
    if (s.getItem(NS_MIGRATED_KEY) === '1') return { migrated: false, target: '', dbTarget: '' }
  } catch { /* 坏存储当没迁过 */ }
  let legacyCode = ''
  try { legacyCode = normalizeSyncCode(s.getItem('reader-sync-code')) } catch { legacyCode = '' }
  let target = ''
  if (legacyCode) {
    target = nsOfCode(legacyCode)
    moveNamespaceData('', target, { store: s })
  }
  try { s.setItem(NS_MIGRATED_KEY, '1') } catch { /* 配额满：下次再判（幂等） */ }
  return { migrated: true, target, dbTarget: target ? bookDbNameFor(target) : '' }
}

/**
 * 启动初始化（同步；必须在任何模块读 localStorage 之前调用 —— 见 sync/namespaceBoot.js）。
 * 幂等：多次调用返回当前分区。
 */
export function initNamespace({ store = null } = {}) {
  if (_booted) return _ns
  _booted = true
  const s = store || safeStorage()
  if (s) {
    const mig = migrateLegacyData({ store: s })
    if (mig.dbTarget && typeof indexedDB !== 'undefined') {
      const dst = mig.dbTarget
      _dbMigration = import('./legacyDb.js')
        .then((m) => m.migrateLegacyDb(BOOK_DB_BASE, dst))
        .catch(() => ({ moved: 0 }))
    }
    let stored = null
    try { stored = s.getItem(NS_CURRENT_KEY) } catch { stored = null }
    _ns = stored && stored !== 'g' ? normalizeNs(stored) : ''
  }
  _epoch++
  return _ns
}

/** 首次打开书库前等一等：旧书库搬迁（若有）落定再开，避免新旧库各读一半 */
export function whenDbMigrationDone() { return _dbMigration }

/**
 * 切分区（并持久化 `mr.ns.current`）。同分区 → no-op 返回 false。
 * 订阅者按注册顺序同步调用（localAdapter 先于 useVocabulary 先于 useSync）。
 */
export function setNamespace(rawNs) {
  const next = normalizeNs(rawNs)
  if (next === _ns) return false
  _ns = next
  _epoch++
  try {
    const s = safeStorage()
    if (s) s.setItem(NS_CURRENT_KEY, next || 'g')
  } catch { /* 私密模式：内存里仍切 */ }
  for (const fn of [..._listeners]) {
    try { fn(next) } catch { /* 单个订阅者失败不影响其余 */ }
  }
  return true
}

/** 测试/演练用：把 boot 标记复位（不应用于运行时代码） */
export function resetNamespaceForTests({ booted = false } = {}) {
  _ns = ''
  _epoch++
  if (booted) _booted = false
}

/**
 * 按当前分区包装一个 Storage（getItem/setItem/removeItem/key/length/clear）。
 * 游客区直接返回原 storage（零开销、与旧行为逐字一致）；账号区只暴露 `mrns.<ns>.*` 键并去前缀。
 * 给那些「按 key/length 遍历」的调用方（progress / phraseCloud / exportBundle）用。
 */
export function scopedStorage(base = null, ns = _ns) {
  const b = base || safeStorage()
  if (!b) return null
  if (!ns) return b
  const prefix = NS_PREFIX + ns + '.'
  const localKeys = () => {
    const out = []
    try {
      for (let i = 0; i < b.length; i++) {
        const k = b.key(i)
        if (k && k.startsWith(prefix)) out.push(k.slice(prefix.length))
      }
    } catch { /* 私有模式 */ }
    return out
  }
  return {
    get length() { return localKeys().length },
    key(i) { return localKeys()[i] ?? null },
    getItem(k) { try { return b.getItem(prefix + k) } catch { return null } },
    setItem(k, v) { b.setItem(prefix + k, v) },
    removeItem(k) { try { b.removeItem(prefix + k) } catch { /* 私有模式 */ } },
    clear() { for (const k of localKeys()) { try { b.removeItem(prefix + k) } catch { /* ignore */ } } }
  }
}
