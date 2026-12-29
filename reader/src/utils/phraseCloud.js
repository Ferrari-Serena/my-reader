/**
 * 词组「运行时云端终判」纯逻辑（浏览器与 Node 测试共用，不 import Vue）。
 *
 * 判定链：静态标注 → L1 cue → 本地缓存 → 云端终判。
 * 本文件只做最后一跳的请求载荷净化、响应校验、本地缓存与静默降级；
 * 不发请求的判定（是否要问云端）也放在这里，便于直接断言。
 */

import { scopedStorage } from '../storage/namespace.js'

export const CLOUD_PATH = '/api/phrase/resolve'
export const CLOUD_CONFIG_PATH = '/api/phrase/config'
// 2026-12-25：Worker 上游超时 15s（thinking），前端留余量 20s（要能等到 Worker 回 503/uncertain）。
export const CLOUD_TIMEOUT_MS = 20_000
export const CLOUD_CONFIG_TIMEOUT_MS = 1500
export const CLOUD_CACHE_PREFIX = 'mr.phrase.cloud.v4.'
export const CLOUD_CACHE_MAX = 200
export const CLOUD_CACHE_SCHEMA_VERSION = 'v4'
export const CLOUD_CACHE_MODEL_VERSION = 'qwen4:35b-a3b-ctx16k'
export const CLOUD_CACHE_PROMPT_VERSION = 'p3-abstain-literal'
export const CLOUD_CACHE_LEXICON_VERSION = 'l4'
export const CLOUD_VERSIONS_STORAGE_KEY = 'mr.phrase.cloudVersions.v1'
export const CLOUD_VERSIONS_TTL_MS = 60 * 60 * 1000
export const CLOUD_READY_TTL_MS = 60 * 1000
export const CLOUD_CLIENT_VERSION = 2

const LEGACY_CLOUD_CACHE_PREFIX = 'mr.phrase.cloud.'
const VERSION_FIELDS = ['schema', 'model', 'prompt', 'lexicon']

export const DEFAULT_CLOUD_VERSIONS = Object.freeze({
  schema: CLOUD_CACHE_SCHEMA_VERSION,
  model: CLOUD_CACHE_MODEL_VERSION,
  prompt: CLOUD_CACHE_PROMPT_VERSION,
  lexicon: CLOUD_CACHE_LEXICON_VERSION,
})

let memoryVersions = null
let memoryReady = null

const MAX_ID = 128
const MAX_PHRASE = 80
const MAX_SENTENCE = 1200
const MAX_SENSES = 12
const MAX_SENSE_ID = 200

/**
 * 云端解决「本地 L1/静态标注没给出唯一答案」的情况：多义项（zero/multi/fallback）＋
 * A′（2026-12-28）后包含单义项字面 cue 命中（state='literal'）：字面出现不算义项证据，
 * 交云端二选一（rank1 / ABSTAIN）。单义项若已 unique/annotated 仍不问云端。
 */
export function cloudNeeded(senses, resolution) {
  if (!Array.isArray(senses) || senses.length < 1) return false
  if (!resolution) return true
  return !['unique', 'annotated'].includes(resolution.state)
}

/** 每个义项只保留服务端需要的 rank + zh，避免把前端多余的 cue 结构一并上送。 */
function cleanSenses(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const seenIds = new Set()
  const out = []
  for (const s of raw) {
    if (!s || typeof s.id !== 'string' || !s.id.trim()) continue
    if (!Number.isInteger(s.rank) || typeof s.zh !== 'string' || !s.zh.trim()) continue
    const id = s.id.trim().slice(0, MAX_SENSE_ID)
    if (seen.has(s.rank)) continue
    if (seenIds.has(id)) continue
    seen.add(s.rank)
    seenIds.add(id)
    out.push({ id, rank: s.rank, zh: s.zh.slice(0, 160).trim() })
    if (out.length >= MAX_SENSES) break
  }
  return out
}

function boundedString(v, max) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s.length <= max ? s : s.slice(0, max)
}

/**
 * 把调用方给的对象净化成可安全 POST 的载荷；不合法返回 null。
 * 一律只返回白名单字段，服务端仍会再验一遍（前端净化只是省请求）。
 */
export function buildCloudPayload(input) {
  if (!input || typeof input !== 'object') return null
  const senses = cleanSenses(input.senses)
  if (senses.length < 1) return null
  const bookId = boundedString(input.bookId, MAX_ID)
  const phrase = boundedString(input.phrase, MAX_PHRASE)
  const sentence = boundedString(input.sentence, MAX_SENTENCE)
  if (!bookId || !phrase || !sentence) return null
  if (!Number.isInteger(input.start) || !Number.isInteger(input.end)) return null
  if (input.start < 0 || input.end < input.start) return null
  const out = {
    bookId,
    start: input.start,
    end: input.end,
    phrase,
    sentence,
    senses,
    clientVersion: CLOUD_CLIENT_VERSION,
  }
  // 句内被点 occurrence 的字符区间（span 锚定）：合法才带；旧调用不带也兼容。
  const a = input.anchor
  if (a && typeof a === 'object' &&
      Number.isInteger(a.start) && Number.isInteger(a.end) &&
      a.start >= 0 && a.end > a.start && a.end <= sentence.length) {
    out.anchor = { start: a.start, end: a.end }
  }
  return out
}

/** 稳定串化：对象键按字典序，避免同一请求因字段顺序不同而生成不同缓存键。 */
function stableString(value) {
  if (Array.isArray(value)) return '[' + value.map(stableString).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableString(value[k])).join(',') + '}'
  }
  return JSON.stringify(value)
}

function normalizeVersions(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  for (const field of VERSION_FIELDS) {
    const value = typeof raw[field] === 'string' ? raw[field].trim() : ''
    if (!value || value.length > 120) return null
    out[field] = value
  }
  return out
}

/** 测试用：清掉模块内的版本记忆，避免跨用例串味。 */
export function resetCloudVersionsCache() {
  memoryVersions = null
  memoryReady = null
}

/**
 * 取一次配置端。返回 `{ versions, ready }`；失败回 null（调用方各自决定降级）。
 * `ready` 缺省按可用处理：回滚到还没有该字段的旧 Worker 时，前端不该把云端判死。
 */
async function requestCloudConfig(fetchImpl, configPath) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), CLOUD_CONFIG_TIMEOUT_MS)
  try {
    const res = await fetchImpl(configPath || CLOUD_CONFIG_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const data = await res.json()
    return {
      versions: normalizeVersions(data && data.versions),
      ready: data && data.ready === false ? false : true,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取当前缓存代际。优先顺序：
 *   调用方注入 → 本次页面已取过 → localStorage 未过期 → /api/phrase/config → 内置常量。
 * 配置端失败时退回常量，不把「取不到版本」变成「不能判断」。
 *
 * 顺带记住配置端的 `ready`，供 `fetchCloudReady` 复用同一次请求。
 */
export async function fetchCloudVersions(opts = {}) {
  const injected = normalizeVersions(opts.versions)
  if (injected) {
    memoryVersions = injected
    return { ...injected }
  }
  if (memoryVersions) return { ...memoryVersions }

  const storage = opts.storage || scopedStorage()
  try {
    const rec = JSON.parse((storage && storage.getItem(CLOUD_VERSIONS_STORAGE_KEY)) || 'null')
    const cached = normalizeVersions(rec && rec.versions)
    const age = rec && Number.isFinite(rec.at) ? Date.now() - rec.at : -1
    if (cached && age >= 0 && age < CLOUD_VERSIONS_TTL_MS) {
      memoryVersions = cached
      return { ...cached }
    }
  } catch { /* 坏记录当作未命中 */ }

  const fetchImpl = opts.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') return { ...DEFAULT_CLOUD_VERSIONS }

  const got = await requestCloudConfig(fetchImpl, opts.configPath)
  if (!got) return { ...DEFAULT_CLOUD_VERSIONS }
  memoryReady = { value: got.ready, at: Date.now() }
  if (!got.versions) return { ...DEFAULT_CLOUD_VERSIONS }
  memoryVersions = got.versions
  try {
    storage && storage.setItem(CLOUD_VERSIONS_STORAGE_KEY, JSON.stringify({ versions: got.versions, at: Date.now() }))
  } catch { /* 存不下只影响下次启动，不影响本次 */ }
  return { ...got.versions }
}

/**
 * 云端词组是否开着。用途是「关闸时不发 POST」，服务端 503 仍是兜底。
 *
 * 优先顺序：调用方注入 → 注入版本（视为可用）→ 60s 内的配置记忆 → 配置端。
 * B4 / RT 前置审：配置端失败必须 fail-closed（不 POST）；P1 需告知/预览/撤销后再开启。
 */
export async function fetchCloudReady(opts = {}) {
  if (typeof opts.ready === 'boolean') return opts.ready
  if (normalizeVersions(opts.versions)) return true
  if (memoryReady && Date.now() - memoryReady.at < CLOUD_READY_TTL_MS) return memoryReady.value

  const fetchImpl = opts.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') return false

  const got = await requestCloudConfig(fetchImpl, opts.configPath)
  if (!got) return false
  memoryReady = { value: got.ready, at: Date.now() }
  if (got.versions) memoryVersions = got.versions
  return got.ready
}

/**
 * 本地缓存键。句子只存在本机 localStorage，不上送、不出设备。
 * 2026-12-25：用句内被点 occurrence（anchor）代替段内 start/end —— 同句不同段落可共享，
 * 同句两处不同 occurrence 仍分开（span 锚定后答案可能不同）。
 */
export function cloudCacheKey(payload, versions = DEFAULT_CLOUD_VERSIONS) {
  const v = normalizeVersions(versions) || DEFAULT_CLOUD_VERSIONS
  const a = payload.anchor && Number.isInteger(payload.anchor.start) && Number.isInteger(payload.anchor.end)
    ? [payload.anchor.start, payload.anchor.end]
    : [-1, -1]
  return stableString([
    v.schema,
    v.model,
    v.prompt,
    v.lexicon,
    payload.bookId,
    a[0],
    a[1],
    payload.phrase,
    payload.sentence,
    payload.senses,
  ])
}

function storageKey(payload, versions) {
  return CLOUD_CACHE_PREFIX + cloudCacheKey(payload, versions)
}

/** 读取本地缓存；命中回整数 rank，未命中/损坏回 undefined（与「未定 null」区分）。 */
export function readCloudCache(storage, payload, versions = DEFAULT_CLOUD_VERSIONS) {
  if (!storage) return undefined
  let raw
  try {
    raw = storage.getItem(storageKey(payload, versions))
  } catch {
    return undefined
  }
  if (!raw) return undefined
  try {
    const rec = JSON.parse(raw)
    return Number.isInteger(rec?.rank) ? rec.rank : undefined
  } catch {
    return undefined
  }
}

/** 写本地缓存；容量溢出时按前缀清掉最旧的缓存记录。 */
export function writeCloudCache(storage, payload, rank, versions = DEFAULT_CLOUD_VERSIONS) {
  if (!storage || !Number.isInteger(rank)) return
  try {
    storage.setItem(storageKey(payload, versions), JSON.stringify({ rank, at: Date.now() }))
  } catch {
    return
  }
  pruneCloudCache(storage)
}

/** 按前缀取全部缓存键，只保留最近 MAX 条。 */
export function pruneCloudCache(storage) {
  if (!storage || typeof storage.key !== 'function' || typeof storage.removeItem !== 'function') return
  try {
    const rows = []
    const legacy = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (!key) continue
      if (key.startsWith(LEGACY_CLOUD_CACHE_PREFIX) && !key.startsWith(CLOUD_CACHE_PREFIX)) {
        legacy.push(key)
        continue
      }
      if (!key.startsWith(CLOUD_CACHE_PREFIX)) continue
      let at = 0
      try {
        const rec = JSON.parse(storage.getItem(key) || '{}')
        at = Number.isFinite(rec.at) ? rec.at : 0
      } catch { at = 0 }
      rows.push({ key, at })
    }
    for (const key of legacy) {
      try { storage.removeItem(key) } catch { /* 忽略单条删除失败 */ }
    }
    if (rows.length <= CLOUD_CACHE_MAX) return
    rows.sort((a, b) => a.at - b.at)
    for (const row of rows.slice(0, rows.length - CLOUD_CACHE_MAX)) {
      try { storage.removeItem(row.key) } catch { /* 忽略单条删除失败 */ }
    }
  } catch { /* 容量清理失败不阻断主流程 */ }
}

/** P1 设置内「清除已保存的句义判断记录」：清掉本机全部当前版本缓存（mr.phrase.cloud.v4.*）＋本地纠正，返回清除条数。 */
export function clearCloudCache(storage = scopedStorage()) {
  resetCloudVersionsCache()
  if (!storage || typeof storage.key !== 'function' || typeof storage.removeItem !== 'function') return 0
  const keys = []
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && key.startsWith(CLOUD_CACHE_PREFIX)) keys.push(key)
    }
    for (const key of keys) storage.removeItem(key)
    storage.removeItem(CLOUD_CORRECTION_KEY)
  } catch { return 0 }
  return keys.length
}

// ═══ 本地纠正（Wave 2 · 2026-12-25）══════════════════════════════════════
// 用户手动选择正确义项：只写本机 localStorage，不上报服务端。
// 下次点同一句（同 bookId＋同句内 anchor＋phrase＋sentence＋senses）直接命中，覆盖之前结果。

export const CLOUD_CORRECTION_KEY = 'mr.phrase.corrections.v1'
export const CLOUD_CORRECTION_MAX = 300

function correctionKeyForPayload(p) {
  const a = p.anchor ? [p.anchor.start, p.anchor.end] : [-1, -1]
  return stableString([p.bookId, a[0], a[1], p.phrase, p.sentence, p.senses])
}

function readCorrectionMap(storage) {
  if (!storage) return {}
  try {
    const raw = storage.getItem(CLOUD_CORRECTION_KEY)
    const obj = raw ? JSON.parse(raw) : null
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}

/** 读本地纠正；无/坏/rank 不在候选里回 null。 */
export function readCorrection(storage, input) {
  const p = buildCloudPayload(input)
  if (!p) return null
  const rec = readCorrectionMap(storage)[correctionKeyForPayload(p)]
  const rank = rec && Number.isInteger(rec.rank) ? rec.rank : null
  return rank !== null && p.senses.some(s => s.rank === rank) ? rank : null
}

/** 写本地纠正（覆盖同键旧值）；rank 不在候选里/存储不可写回 false。 */
export function writeCorrection(storage, input, rank) {
  const p = buildCloudPayload(input)
  if (!p || !Number.isInteger(rank) || !p.senses.some(s => s.rank === rank)) return false
  if (!storage || typeof storage.setItem !== 'function') return false
  const map = readCorrectionMap(storage)
  map[correctionKeyForPayload(p)] = { rank, at: Date.now() }
  const rows = Object.entries(map).sort((a, b) => Number((b[1] && b[1].at) || 0) - Number((a[1] && a[1].at) || 0))
  for (const [k] of rows.slice(CLOUD_CORRECTION_MAX)) delete map[k]
  try {
    storage.setItem(CLOUD_CORRECTION_KEY, JSON.stringify(map))
    return true
  } catch {
    return false
  }
}

/**
 * 云端响应 → { rank, source }；非法/未定回 null。
 *
 * 兼容三代 Worker：
 *   `confidence:'selected'` → 新（第 0 步之后）
 *   `confidence:'certain'`  → 第 0 步首版（措辞已废，仍认）
 *   `confidence` 缺失       → 旧 Worker（回滚或灰度期），标 `legacy`
 * 三者都必须过「rank 在候选表里」这一关。
 *
 * `source` 是 provenance（这话从哪来），不是置信度：
 *   model = 本次模型选的；cache = 服务端/本地缓存；legacy = 旧版 Worker 回的。
 */
export function cloudAnswerFromResponse(data, senses) {
  if (!data || typeof data !== 'object') return null
  if (data.status !== 'cloud') return null
  if (!Number.isInteger(data.rank)) return null
  if (!Array.isArray(senses) || !senses.some(s => s.rank === data.rank)) return null
  const conf = typeof data.confidence === 'string' ? data.confidence : ''
  const cal = {}
  if (typeof data.calibration_version === 'string' && data.calibration_version.trim()) cal.calibration_version = data.calibration_version.trim()
  if (typeof data.p_correct === 'number' && Number.isFinite(data.p_correct) && data.p_correct >= 0 && data.p_correct <= 1) cal.p_correct = data.p_correct
  if (typeof data.method === 'string' && data.method.trim()) cal.method = data.method.trim()
  const hasCal = Object.keys(cal).length > 0
  if (conf === 'selected' || conf === 'certain') {
    return { rank: data.rank, source: data.source === 'cache' ? 'cache' : 'model', ...(hasCal ? { calibration: cal } : {}) }
  }
  if (conf === '') return { rank: data.rank, source: 'legacy', ...(hasCal ? { calibration: cal } : {}) }
  return null
}

/** 只要 rank 的旧接口。 */
export function cloudRankFromResponse(data, senses) {
  const answer = cloudAnswerFromResponse(data, senses)
  return answer ? answer.rank : null
}

/** 在途请求去重键（同 payload 复用；含句内 anchor，不含段内 start/end）。 */
export function cloudPayloadKey(input) {
  const p = buildCloudPayload(input)
  if (!p) return ''
  const a = p.anchor ? [p.anchor.start, p.anchor.end] : [-1, -1]
  return stableString([p.bookId, a[0], a[1], p.phrase, p.sentence, p.senses])
}

/**
 * 词组云端请求池（2026-12-25 P0）：
 * - 同 payload 短时间重复点击 → 复用同一个在途 Promise（不重复调模型）；
 * - `abortAll()` 在关闭弹窗时中断全部在途请求（省配额、不浪费）。
 */
export function createCloudRequestPool() {
  const inflight = new Map()
  const controllers = new Set()

  function request(input, opts = {}) {
    const key = cloudPayloadKey(input)
    if (key && inflight.has(key)) return inflight.get(key)
    let ctrl = null
    if (typeof AbortController === 'function') {
      ctrl = new AbortController()
      controllers.add(ctrl)
    }
    const p = resolveCloudSense(input, ctrl ? { ...opts, signal: ctrl.signal } : opts)
      .then((r) => {
        if (ctrl) controllers.delete(ctrl)
        return r
      }, (e) => {
        if (ctrl) controllers.delete(ctrl)
        throw e
      })
      .finally(() => {
        if (key && inflight.get(key) === p) inflight.delete(key)
      })
    if (key) inflight.set(key, p)
    return p
  }

  function abortAll() {
    for (const c of controllers) {
      try { c.abort() } catch { /* 单个取消失败不影响其余 */ }
    }
    controllers.clear()
    inflight.clear()
  }

  return { request, abortAll }
}

/**
 * 发一次云端终判。恒不抛：
 *   { status:'cloud', rank, source }  拿到一条（source: model|cache|legacy）
 *   { status:'uncertain', reason }    服务端判断不了；reason 区分「不确定 / 上下文不足」
 *   { status:'disabled' }        云端词组已关闸，没发请求
 *   { status:'unavailable' }     云端没配/不可用
 *   { status:'invalid' }         载荷净化失败
 *   { status:'offline' }         网络/超时错误
 *
 * 不自行判「该不该发」：调用方先用 cloudNeeded 挡住可本地解决的问题。
 */
export async function resolveCloudSense(input, opts = {}) {
  const payload = buildCloudPayload(input)
  if (!payload) return { status: 'invalid', rank: null }

  const versions = await fetchCloudVersions(opts)
  const storage = opts.storage || scopedStorage()
  const cached = readCloudCache(storage, payload, versions)
  if (cached !== undefined) return { status: 'cloud', rank: cached, source: 'cache', cached: true }

  if (!(await fetchCloudReady(opts))) return { status: 'disabled', rank: null }

  const fetchImpl = opts.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') return { status: 'offline', rank: null }
  const apiBase = opts.apiBase || CLOUD_PATH
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : CLOUD_TIMEOUT_MS

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const extSignal = opts.signal || null
  const onExtAbort = () => ctrl.abort()
  if (extSignal) {
    if (extSignal.aborted) ctrl.abort()
    else extSignal.addEventListener('abort', onExtAbort, { once: true })
  }
  try {
    const res = await fetchImpl(apiBase, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      if (res.status === 400) return { status: 'invalid', rank: null }
      if (res.status === 401) return { status: 'unauthorized', rank: null }
      if (res.status === 429) return { status: 'rate_limited', rank: null }
      if (res.status === 503) return { status: 'unavailable', rank: null }
      return { status: 'error', rank: null }
    }
    const data = await res.json()
    const answer = cloudAnswerFromResponse(data, payload.senses)
    if (!answer) {
      let reason = ''
      if (data && data.status === 'uncertain') {
        if (data.confidence === 'insufficient_context') reason = 'insufficient_context'
        else if (data.confidence === 'parse_fail') reason = 'parse_fail'
      }
      return { status: 'uncertain', rank: null, reason }
    }
    writeCloudCache(storage, payload, answer.rank, versions)
    return { status: 'cloud', rank: answer.rank, source: answer.source, ...(answer.calibration ? { calibration: answer.calibration } : {}) }
  } catch {
    return { status: 'offline', rank: null }
  } finally {
    clearTimeout(timer)
    if (extSignal) {
      try { extSignal.removeEventListener('abort', onExtAbort) } catch { /* ignore */ }
    }
  }
}
