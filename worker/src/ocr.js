/**
 * BYO-OCR 服务端端点（W-16 · 2026-12-13 规格 draft·A）
 *
 *   POST /api/ocr/page?page=<0-based>&consent=1
 *
 * 边界（规格 §三／§七）：
 *   · 必须有效 mr_session；只收 image/jpeg；单页 ≤ OCR_MAX_PAGE_BYTES（默认 5 MiB）
 *   · 配额按「用户 × UTC 日」计页；原子 UPSERT，超限 429
 *   · 图像只转发，不落 R2／D1／日志；上游只回 blocks，Worker 原样回传（不回上游响应头）
 *   · OCR_ENABLED=0 ⇒ 404（不暴露端点存在）
 *
 * 上游契约（规格 §二／§四）：OCR_ORIGIN + `/ocr/page`，
 *   Authorization: Bearer <OCR_TOKEN>；可选 CF-Access-Client-Id/Secret（Tunnel＋service token）
 *   回 { engine, image:{w,h}, blocks:[{text,bbox?,conf?}], timing:{received_at,queue_start,infer_start,infer_end,responded_at,server_ms} }
 */

import { corsFor } from './cors.js'
import { sessionUserId } from './authapi.js'

export const ROUTE = '/api/ocr/page'
export const DEFAULT_MAX_PAGE_BYTES = 5 * 1024 * 1024
export const DEFAULT_MAX_PAGES_PER_DAY = 200
export const DEFAULT_TIMEOUT_MS = 25000
export const MAX_PAGE_INDEX = 9999
export const MAX_BLOCKS = 4000
export const MAX_BLOCK_CHARS = 20000

/** 配额三步：确保行 → 原子自增（仅在 pages<limit 时生效）→ 读回页数 */
export const SQL_OCR_ENSURE = `INSERT OR IGNORE INTO ocr_usage(user_id, day, pages, bytes) VALUES (?, ?, 0, 0)`
export const SQL_OCR_INC = `UPDATE ocr_usage SET pages = pages + 1, bytes = bytes + ?
WHERE user_id = ? AND day = ? AND pages < ?`
export const SQL_OCR_SELECT = `SELECT pages FROM ocr_usage WHERE user_id = ? AND day = ?`

export const SQL_OCR_METRIC = `INSERT INTO metric_counters(day, name, n) VALUES (?, 'ocr_pages', 1)
ON CONFLICT(day, name) DO UPDATE SET n = n + 1`

/**
 * 幂等建表：D1 迁移权限不在当前 API token 时，由 Worker 自身 binding 兜底建一次。
 * 权威 schema 仍是 migrations/0017_ocr_usage.sql；两处必须保持一致。
 * 注意：D1 `exec` 按换行拆语句，这里必须用单行 prepare，不能写成多行 exec。
 */
export const SQL_OCR_DDL_TABLE = `CREATE TABLE IF NOT EXISTS ocr_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, pages INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day))`
export const SQL_OCR_DDL_INDEX = `CREATE INDEX IF NOT EXISTS idx_ocr_usage_day ON ocr_usage (day)`

export async function ensureOcrTable(env) {
  await env.DB.prepare(SQL_OCR_DDL_TABLE).run()
  await env.DB.prepare(SQL_OCR_DDL_INDEX).run()
}

/** 扣一页；返回 { allowed, pages }。表缺失时抛错，由调用方自愈一次。 */
export async function chargeQuota(env, userId, day, bytes, limit) {
  await env.DB.prepare(SQL_OCR_ENSURE).bind(userId, day).run()
  const upd = await env.DB.prepare(SQL_OCR_INC).bind(bytes, userId, day, limit).run()
  const allowed = !!upd && !!upd.meta && Number(upd.meta.changes) > 0
  const row = await env.DB.prepare(SQL_OCR_SELECT).bind(userId, day).first()
  return { allowed, pages: row ? Number(row.pages) : 0 }
}

const json = (cors, body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...cors,
    ...extra,
  },
})

const notFound = (cors) => new Response('Not found', {
  status: 404,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
})

const fail = (cors, status, error, extra = {}) => json(cors, { ok: false, error }, status, extra)

/** 调试开关：只在 OCR_DEBUG=1 时把内部错误文本带回响应（排障用，默认关） */
const debugBody = (env, error, extra = {}) => {
  const body = { ok: false, error }
  if (String(env.OCR_DEBUG || '') === '1') body.detail = extra.detail
  return body
}

/** UTC 日（YYYY-MM-DD）；配额日界与音频同口径 */
export function utcDay(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10)
}

/** 0–9999 的整数页索引；非法返 null */
export function parsePage(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!/^\d+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_PAGE_INDEX ? n : null
}

function intEnv(raw, dflt) {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : dflt
}

/** blocks 只留 {text, bbox?, conf?}；超上限截断并报 truncated */
export function sanitizeBlocks(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  let chars = 0
  let truncated = false
  for (const b of list) {
    if (out.length >= MAX_BLOCKS) { truncated = true; break }
    if (!b || typeof b.text !== 'string') continue
    const text = b.text.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (chars + text.length > MAX_BLOCK_CHARS) { truncated = true; break }
    const item = { text }
    if (Array.isArray(b.bbox) && b.bbox.length >= 4) {
      const box = b.bbox.slice(0, 4).map(Number)
      if (box.every(Number.isFinite)) item.bbox = box
    }
    if (Number.isFinite(Number(b.conf))) item.conf = Number(b.conf)
    chars += text.length
    out.push(item)
  }
  return { blocks: out, truncated }
}

function serverTiming(timing) {
  const t = timing || {}
  const q = Number(t.queue_start) - Number(t.received_at)
  const i = Number(t.infer_end) - Number(t.infer_start)
  if (!Number.isFinite(q) || !Number.isFinite(i) || q < 0 || i < 0) return null
  return `queue;dur=${q}, infer;dur=${i}`
}

/** 90 天清理：挂到现有 17 3 * * * cron（与注销真删同批） */
export async function purgeOcrUsage(env, now = Date.now()) {
  const cutoff = new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const r = await env.DB.prepare('DELETE FROM ocr_usage WHERE day < ?').bind(cutoff).run()
  return { deleted: (r && r.meta && r.meta.changes) || 0, cutoff }
}

export async function handleOcr(request, env, deps = {}) {
  const url = new URL(request.url)
  if (url.pathname !== ROUTE) return null
  const cors = corsFor(request, env)

  // 关闭态：不暴露端点存在
  if (String(env.OCR_ENABLED || '') !== '1') return notFound(cors)
  if (request.method !== 'POST') {
    return fail(cors, 405, 'method-not-allowed', { Allow: 'POST' })
  }

  // 鉴权：有效会话（deps 仅供测试注入）
  const checkSession = deps.sessionUserId || sessionUserId
  let userId = null
  try { userId = await checkSession(request, env) } catch (e) {
    console.error('ocr session check failed:', e && e.message)
    userId = null
  }
  if (!userId) return fail(cors, 401, 'unauthenticated')

  // 参数
  const page = parsePage(url.searchParams.get('page'))
  if (page === null) return fail(cors, 400, 'invalid-page')
  if (url.searchParams.get('consent') !== '1') return fail(cors, 400, 'consent-required')

  // 类型与体积
  const ct = String(request.headers.get('Content-Type') || '').toLowerCase()
  if (!ct.startsWith('image/jpeg')) return fail(cors, 415, 'unsupported-media-type')
  const maxBytes = intEnv(env.OCR_MAX_PAGE_BYTES, DEFAULT_MAX_PAGE_BYTES)
  const declared = Number(request.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > maxBytes) return fail(cors, 413, 'page-too-large')

  let bytes
  try { bytes = await request.arrayBuffer() } catch (e) {
    console.error('ocr body read failed:', e && e.message)
    return fail(cors, 400, 'invalid-body')
  }
  if (bytes.byteLength === 0) return fail(cors, 400, 'empty-body')
  if (bytes.byteLength > maxBytes) return fail(cors, 413, 'page-too-large')

  const limit = intEnv(env.OCR_MAX_PAGES_PER_USER_DAY, DEFAULT_MAX_PAGES_PER_DAY)
  const day = utcDay()
  let used = null
  try {
    const charged = await chargeQuota(env, userId, day, bytes.byteLength, limit)
    if (!charged.allowed) {
      return fail(cors, 429, 'quota-exceeded', { 'X-OCR-Quota-Remaining': '0' })
    }
    used = charged.pages
  } catch (e) {
    // 迁移未跑（token 无 D1 权限）时自愈一次；权威 schema 见 0017
    if (/no such table/i.test(String(e && e.message))) {
      try {
        await ensureOcrTable(env)
        const charged = await chargeQuota(env, userId, day, bytes.byteLength, limit)
        if (!charged.allowed) {
          return fail(cors, 429, 'quota-exceeded', { 'X-OCR-Quota-Remaining': '0' })
        }
        used = charged.pages
      } catch (e2) {
        console.error('ocr quota init failed:', e2 && e2.message)
        return json(cors, debugBody(env, 'ocr-quota-unavailable', { detail: 'init: ' + String(e2 && e2.message) }), 503)
      }
    } else {
      console.error('ocr quota failed:', e && e.message)
      return json(cors, debugBody(env, 'ocr-quota-unavailable', { detail: 'quota: ' + String(e && e.message) }), 503)
    }
  }
  if (!Number.isFinite(used)) {
    return fail(cors, 429, 'quota-exceeded', { 'X-OCR-Quota-Remaining': '0' })
  }

  // 上游
  const origin = String(env.OCR_ORIGIN || '').replace(/\/+$/, '')
  const token = String(env.OCR_TOKEN || '').trim()
  if (!origin || !token) return fail(cors, 503, 'ocr-unavailable')

  const timeoutMs = intEnv(env.OCR_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  const upstreamUrl = `${origin}/ocr/page?page=${page}`
  const headers = {
    'Content-Type': 'image/jpeg',
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  }
  if (env.CF_ACCESS_CLIENT_ID) headers['CF-Access-Client-Id'] = String(env.CF_ACCESS_CLIENT_ID)
  if (env.CF_ACCESS_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = String(env.CF_ACCESS_CLIENT_SECRET)

  let upstream
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers,
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const name = e && e.name
    if (name === 'AbortError' || name === 'TimeoutError') return fail(cors, 504, 'ocr-timeout')
    console.error('ocr upstream unreachable:', e && e.message)
    return fail(cors, 503, 'ocr-unavailable')
  }

  if (!upstream.ok) {
    console.error('ocr upstream status:', upstream.status)
    return fail(cors, 502, 'ocr-upstream-error')
  }

  let body
  try { body = await upstream.json() } catch (e) {
    console.error('ocr upstream invalid json:', e && e.message)
    return fail(cors, 502, 'ocr-upstream-error')
  }

  const timing = body && body.timing
  const image = body && body.image
  if (!timing || !Number.isFinite(Number(timing.received_at)) || !Number.isFinite(Number(timing.responded_at))
    || !image || !Number.isFinite(Number(image.w)) || !Number.isFinite(Number(image.h))) {
    console.error('ocr upstream shape invalid')
    return fail(cors, 502, 'ocr-upstream-error')
  }

  const { blocks, truncated } = sanitizeBlocks(body.blocks)

  // 观测计数：成功页计一次；失败不回滚配额（防靠失败刷页）
  try {
    await env.DB.prepare(SQL_OCR_METRIC).bind(day).run()
  } catch (e) {
    console.error('ocr metric failed:', e && e.message)
  }

  const remaining = Math.max(0, limit - used)
  const st = serverTiming(timing)
  const extra = { 'X-OCR-Quota-Remaining': String(remaining) }
  if (st) extra['Server-Timing'] = st

  return json(cors, {
    ok: true,
    page,
    engine: (body && body.engine) || null,
    image: { w: Number(image.w), h: Number(image.h) },
    blocks,
    truncated,
    timing,
    quota: { limit, used, remaining },
    consent: 1,
  }, 200, extra)
}
