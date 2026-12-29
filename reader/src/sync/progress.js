/**
 * 阅读 / 音频进度的本地存储格式 —— 键格式与取值形状的唯一归属地。
 *
 * 进度同步的做法是：把远程较新的位置**写回同名 localStorage key**，
 * 于是 useReadingPosition.loadPosition 和 AudioPlayer 的恢复逻辑一行都不用改。
 * 代价是同步层必须知道这些键长什么样，所以就都收在这里，
 * 由 useReadingPosition / AudioPlayer 反过来 import，避免格式在两处各写一遍。
 *
 * 音频键为什么不用完整 audioUrl：那个串里嵌着域名（https://my-reader.ferrari11.com/...），
 * 而这个 app 已经换过一次域名（github.io 子路径 → 自定义域），
 * 一旦再换，旧键全成孤儿，同步逻辑里还硬编码着域名。
 * 值为什么是对象而不是光秃的秒数：LWW 需要时间戳，纯数字没法比新旧。
 *
 * 2026-12-29：进度**复位标记**（reset marker）。
 *   删书 / 清空该书音频时，只删本地键不够 —— 账号 sync_progress 里的旧进度会在下一次
 *   pull 被 `applyRemoteProgress` 写回本地（同 bookId、同 ch-01 章节号，删后重导同一份
 *   PDF 会原样复活）。而服务端进度是只增不删的表。做法：
 *     · 发起端：清本地键 + 记一条带时间戳的复位标记（scope='book' 清阅读+音频；'audio'
 *       只清音频位置）并随 `/api/sync/progress` 推上去；
 *     · 所有端：pull 回来先处理复位标记，记下**水位线**（watermark）再忽略更旧的进度条目，
 *       并把本地更旧的键删掉。水位线保证同一次 pull 里排在复位标记后面的旧条目不会被写回。
 *   标记键以 `reset:` 开头，放在进度通道里走（服务端不认内容、只按 key 存取）。
 */

import { nsKey, toLocalKey } from '../storage/namespace.js'
import { nowIso } from './clock.js'

export const READING_POS_PREFIX = 'reader-reading-pos:'
export const AUDIO_POS_PREFIX = 'reader-audio-pos:'
export const PROGRESS_RESET_PREFIX = 'reset:'

/** 待推送的复位标记（同步键 → { payload, updatedAt }）；推送成功后划掉 */
const PENDING_RESETS_KEY = 'reader-progress-resets'
/** 每本书已见到的复位水位线 { bookId: { reading: ts, audio: ts } } */
const WATERMARK_KEY = 'reader-progress-watermark'

export function readingStorageKey(bookId) {
  return READING_POS_PREFIX + bookId
}

export function audioStorageKey(bookId, chapterId) {
  return `${AUDIO_POS_PREFIX}${bookId}/${chapterId}`
}

/** 本地键 → 同步键（reading:<bookId> / audio:<bookId>/<chapterId>） */
function toSyncKey(storageKey) {
  if (storageKey.startsWith(READING_POS_PREFIX)) {
    return 'reading:' + storageKey.slice(READING_POS_PREFIX.length)
  }
  if (storageKey.startsWith(AUDIO_POS_PREFIX)) {
    return 'audio:' + storageKey.slice(AUDIO_POS_PREFIX.length)
  }
  return null
}

/** 同步键 → 本地键 */
function toStorageKey(syncKey) {
  if (syncKey.startsWith('reading:')) return READING_POS_PREFIX + syncKey.slice(8)
  if (syncKey.startsWith('audio:')) return AUDIO_POS_PREFIX + syncKey.slice(6)
  return null
}

/** 同步键属于哪本书；认不出回 '' */
export function progressBookOf(syncKey) {
  if (typeof syncKey !== 'string') return ''
  if (syncKey.startsWith('reading:')) return syncKey.slice(8)
  if (syncKey.startsWith('audio:')) {
    const rest = syncKey.slice(6)
    const i = rest.indexOf('/')
    return i >= 0 ? rest.slice(0, i) : rest
  }
  return ''
}

/** 这条进度管的是阅读位置还是音频位置（复位水位线分两档） */
function progressFieldOf(syncKey) {
  return syncKey.startsWith('audio:') ? 'audio' : 'reading'
}

function readJsonMap(key) {
  try {
    const raw = localStorage.getItem(nsKey(key))
    const obj = raw ? JSON.parse(raw) : null
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch { return {} }
}

function writeJsonMap(key, map) {
  try {
    if (Object.keys(map).length) localStorage.setItem(nsKey(key), JSON.stringify(map))
    else localStorage.removeItem(nsKey(key))
  } catch { /* 配额满 / 私有模式：记不下也不影响阅读 */ }
}

/** 当前分区里所有进度本地键（带已有解析结果；坏 JSON 也收，只是 value=null） */
function listLocalProgress() {
  const out = []
  try {
    const fullKeys = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k) fullKeys.push(k)
    }
    for (const fullKey of fullKeys) {
      // 只收当前账号分区的进度（§8.11）：账号区键带前缀，去前缀后再认进度键
      const key = toLocalKey(fullKey)
      if (!key) continue
      const syncKey = toSyncKey(key)
      if (!syncKey) continue
      let value = null
      try { value = JSON.parse(localStorage.getItem(fullKey)) } catch { value = null }
      out.push({ fullKey, key, syncKey, value })
    }
  } catch { /* 存储不可用（私有模式）时当作没有进度 */ }
  return out
}

/** 已见到的进度复位水位线 */
export function loadProgressWatermarks() {
  return readJsonMap(WATERMARK_KEY)
}

function bumpWatermark(bookId, scope, ts) {
  if (!bookId || !ts) return
  const wm = readJsonMap(WATERMARK_KEY)
  const cur = (wm[bookId] && typeof wm[bookId] === 'object' && !Array.isArray(wm[bookId])) ? { ...wm[bookId] } : {}
  const fields = scope === 'audio' ? ['audio'] : ['reading', 'audio']
  for (const f of fields) {
    if (typeof cur[f] !== 'string' || ts > cur[f]) cur[f] = ts
  }
  wm[bookId] = cur
  writeJsonMap(WATERMARK_KEY, wm)
}

/**
 * 把某本书的本地进度键删掉。
 * @param {string} bookId
 * @param {{scope?: 'book'|'audio', upTo?: string|null}} [opts] scope='book' 清阅读+音频；'audio' 只清音频。
 *   upTo 给定时只删 updatedAt ≤ 该时刻的（没有时间戳的旧格式一并删）；不给就全删。
 * @returns {string[]} 被删的本地键（去前缀）
 */
export function clearBookLocalProgress(bookId, { scope = 'book', upTo = null } = {}) {
  const id = String(bookId || '')
  if (!id) return []
  const removed = []
  for (const e of listLocalProgress()) {
    if (progressBookOf(e.syncKey) !== id) continue
    if (scope === 'audio' && !e.syncKey.startsWith('audio:')) continue
    const ts = e.value && typeof e.value === 'object' && typeof e.value.updatedAt === 'string'
      ? e.value.updatedAt : ''
    if (upTo && ts && ts > upTo) continue // 比截止时刻新（删后读过）的保留
    try {
      localStorage.removeItem(e.fullKey)
      removed.push(e.key)
    } catch { /* 单个键删不掉不影响其余 */ }
  }
  return removed
}

/**
 * 发起一次「某本书进度复位」：删本地键 + 记水位线 + 排一条待推送的复位标记。
 * 标记会被 `collectLocalProgress` 一起带进 `/api/sync/progress` 推上去，别的设备 pull 时照做。
 * @param {string} bookId
 * @param {'book'|'audio'} [scope] 'book' = 阅读+音频都清（删书）；'audio' = 只清音频位置（清空音频）
 * @returns {string|null} 复位标记的同步键（`reset:<bookId>:<ts>`）
 */
export function queueProgressReset(bookId, scope = 'book', { at = null } = {}) {
  const id = String(bookId || '')
  if (!id) return null
  const sc = scope === 'audio' ? 'audio' : 'book'
  const ts = typeof at === 'string' && at ? at : nowIso()
  clearBookLocalProgress(id, { scope: sc })
  bumpWatermark(id, sc, ts)
  const key = `${PROGRESS_RESET_PREFIX}${id}:${ts}`
  const payload = { kind: 'reset', bookId: id, scope: sc, updatedAt: ts }
  const map = readJsonMap(PENDING_RESETS_KEY)
  map[key] = { payload, updatedAt: ts }
  writeJsonMap(PENDING_RESETS_KEY, map)
  return key
}

/** 待推送的复位标记（给单测与推送落账用） */
export function loadPendingProgressResets() {
  return readJsonMap(PENDING_RESETS_KEY)
}

/** 推送成功后把已送出的复位标记划掉（失败就留着，下次推送再带） */
export function clearPendingProgressResets(keys) {
  const done = new Set((keys || []).filter(k => typeof k === 'string' && k))
  if (!done.size) return
  const map = readJsonMap(PENDING_RESETS_KEY)
  let changed = false
  for (const k of done) {
    if (k in map) { delete map[k]; changed = true }
  }
  if (changed) writeJsonMap(PENDING_RESETS_KEY, map)
}

/**
 * 收集本机进度，整理成推送载荷。
 * 只收带 updatedAt 的条目——没有时间戳就没法参与 LWW，推上去只会捣乱。
 *
 * 只取最近 MAX_PUSH_ENTRIES 条：进度是每次保存都全量带上推的，一个读了很多书的设备
 * 能有几千条（每本 × 每章一条音频位置），全塞进请求体既慢又没必要。
 * 按时间倒序截断后，久未触碰的位置不再上推；等用户再打开那本书，位置会被重新打上时间戳，
 * 自然回到窗口内。真正要「接着上次读」的位置永远是最新的那批。
 * 待推送的进度复位标记不受这个窗口限制（它们通常只有几条，且漏了就会让旧位置复活）。
 */
const MAX_PUSH_ENTRIES = 300

export function collectLocalProgress() {
  const all = []
  try {
    for (const e of listLocalProgress()) {
      const value = e.value
      if (!value || typeof value !== 'object') continue
      if (typeof value.updatedAt !== 'string' || !value.updatedAt) continue
      all.push([e.syncKey, value])
    }
  } catch { /* 存储不可用（私有模式）时当作没有进度 */ }

  all.sort((a, b) => (a[1].updatedAt < b[1].updatedAt ? 1 : a[1].updatedAt > b[1].updatedAt ? -1 : 0))

  const out = {}
  for (const [syncKey, value] of all.slice(0, MAX_PUSH_ENTRIES)) {
    out[syncKey] = { payload: value, updatedAt: value.updatedAt }
  }
  for (const [k, v] of Object.entries(readJsonMap(PENDING_RESETS_KEY))) {
    if (!k.startsWith(PROGRESS_RESET_PREFIX) || !v || typeof v !== 'object' || !v.payload) continue
    out[k] = v
  }
  return out
}

/**
 * 把远程进度写回本地键。远程更新才写——本地更新的话本地赢，
 * 否则正在阅读的设备会被别的设备的旧位置拽回去。
 *
 * 复位标记先于普通条目处理：先记下水位线、删掉本地更旧的键，再让更旧的普通条目被水位线挡住
 * （同一次 pull 里服务端旧行仍在，顺序不保证）。
 * @returns {string[]} 实际写入的本地键（调用方据此判断要不要刷新界面）
 */
export function applyRemoteProgress(progress) {
  const written = []
  const resets = []
  const regular = []
  for (const [syncKey, payload] of Object.entries(progress || {})) {
    if (typeof syncKey !== 'string' || !payload || typeof payload !== 'object') continue
    if (syncKey.startsWith(PROGRESS_RESET_PREFIX)) resets.push(payload)
    else regular.push([syncKey, payload])
  }

  // 第一步：处理复位标记（记水位线 + 删本地更旧的键）
  for (const payload of resets) {
    if (payload.kind !== 'reset') continue
    const bookId = typeof payload.bookId === 'string' ? payload.bookId : ''
    const ts = typeof payload.updatedAt === 'string' ? payload.updatedAt : ''
    if (!bookId || !ts) continue
    const scope = payload.scope === 'audio' ? 'audio' : 'book'
    bumpWatermark(bookId, scope, ts)
    clearBookLocalProgress(bookId, { scope, upTo: ts })
  }

  // 第二步：普通条目（比水位线旧的忽略）
  const wm = readJsonMap(WATERMARK_KEY)
  for (const [syncKey, payload] of regular) {
    const key = toStorageKey(syncKey)
    if (!key) continue
    const remoteTs = payload.updatedAt
    if (typeof remoteTs !== 'string' || !remoteTs) continue
    const bookId = progressBookOf(syncKey)
    const floor = wm[bookId] && typeof wm[bookId] === 'object'
      ? wm[bookId][progressFieldOf(syncKey)] : ''
    if (typeof floor === 'string' && floor && remoteTs <= floor) continue
    const fullKey = nsKey(key)
    try {
      const cur = JSON.parse(localStorage.getItem(fullKey) || 'null')
      const curTs = (cur && typeof cur.updatedAt === 'string') ? cur.updatedAt : ''
      // 并列不写：同刻说明内容一致，少动一次少一分竞态
      if (remoteTs > curTs) {
        localStorage.setItem(fullKey, JSON.stringify(payload))
        written.push(key)
      }
    } catch { /* 单条失败不影响其余 */ }
  }
  return written
}
