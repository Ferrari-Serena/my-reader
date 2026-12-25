/**
 * 运营后台只读端点（W-18 / M3）
 *
 *   GET /api/admin/registrations?days=14  → 每天注册数（Asia/Shanghai 日界，排除已删除账号）
 *   GET /api/admin/feedback?limit=20      → 反馈状态计数＋未首响最老 N 条（不返回正文/联系方式/归属）
 *   GET /api/admin/usage?days=14          → 四项核心用量按天（缺项补 0）
 *
 * 鉴权：**独立只读 token** `ADMIN_READ_TOKEN`（2026-12-12 Ferrari 裁），不与
 * `METRICS_TOKEN` 共用 —— 后台页面被攻破也删不了词组数据。未配置 / 不符一律 404
 * （沿用「不暴露端点存在」口径）。只允许 GET；写方法即使带对 token 也 405。
 *
 * 数据最小化：反馈只回 id/category/status/created_at/read_at/first_response_at；
 * 永不回 message/contact/context/user_id/anon_key。注册只回按天聚合数。
 */

export const ROUTE_PREFIX = '/api/admin'
export const DEFAULT_DAYS = 14
export const MAX_DAYS = 90
export const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 100
export const USAGE_NAMES = ['model_calls', 'rate_429', 'abstain', 'cache_hits']
export const FEEDBACK_STATUSES = ['new', 'read', 'closed']
export const TZ = 'Asia/Shanghai'

export const SQL_REGISTRATIONS = `SELECT date(created_at / 1000, 'unixepoch', '+8 hours') AS day,
       COUNT(*) AS n
  FROM users
 WHERE deleted_at IS NULL
   AND created_at >= ?
 GROUP BY day
 ORDER BY day`

export const SQL_FEEDBACK_COUNTS = `SELECT
  COALESCE(SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END), 0) AS n_new,
  COALESCE(SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END), 0) AS n_read,
  COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS n_closed,
  COALESCE(SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END), 0) AS n_unread,
  COALESCE(SUM(CASE WHEN first_response_at IS NULL THEN 1 ELSE 0 END), 0) AS n_awaiting
  FROM feedback`

export const SQL_FEEDBACK_TODO = `SELECT id, category, status, created_at, read_at, first_response_at
  FROM feedback
 WHERE first_response_at IS NULL
 ORDER BY created_at ASC
 LIMIT ?`

export const SQL_USAGE = `SELECT day, name, n
  FROM metric_counters
 WHERE day >= ?
   AND name IN ('model_calls', 'rate_429', 'abstain', 'insufficient_context', 'parse_fail', 'cache_hits')
 ORDER BY day, name`

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
})

const notFound = () => new Response('Not found', {
  status: 404,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
})

/** 1–90；缺失/非法回默认 14，超上限夹到 90 */
export function clampDays(raw) {
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DAYS
  return Math.min(n, MAX_DAYS)
}

/** 1–100；缺失/非法回默认 20，超上限夹到 100 */
export function clampLimit(raw) {
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT
  return Math.min(n, MAX_LIMIT)
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/** 上海时区的 YYYY-MM-DD（UTC+8，不依赖运行时的 locale/ICU） */
export function shanghaiDay(ms) {
  return new Date(Number(ms) + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 上海时区的 ISO 字符串（带 +08:00；同一瞬间的上海墙钟表示） */
export function shanghaiIso(ms) {
  return new Date(Number(ms) + SHANGHAI_OFFSET_MS).toISOString().replace(/\.\d{3}Z$/, '+08:00')
}

/** 某个上海日的 00:00 对应的 UTC 毫秒 */
export function dayStartMs(day) {
  const [y, m, d] = String(day).split('-').map(Number)
  return Date.UTC(y, m - 1, d) - 8 * 60 * 60 * 1000
}

function addDays(day, n) {
  return shanghaiDay(dayStartMs(day) + n * 24 * 60 * 60 * 1000)
}

/** 生成从 from 到 to（含）的连续日期表，用于补 0 */
function dayRange(from, to) {
  const out = []
  let cur = from
  for (let i = 0; i < MAX_DAYS + 1; i++) {
    out.push(cur)
    if (cur === to) break
    cur = addDays(cur, 1)
  }
  return out
}

function adminAllowed(request, env) {
  const token = String((env && env.ADMIN_READ_TOKEN) || '').trim()
  return !!token && request.headers.get('Authorization') === `Bearer ${token}`
}

function windowFor(days, now) {
  const to = shanghaiDay(now)
  const from = addDays(to, -(days - 1))
  return { from, to, tz: TZ, startMs: dayStartMs(from) }
}

async function registrations(env, url, now) {
  const days = clampDays(url.searchParams.get('days'))
  const w = windowFor(days, now)
  let rows
  try {
    rows = ((await env.DB.prepare(SQL_REGISTRATIONS).bind(w.startMs).all()).results) || []
  } catch (e) {
    console.error('admin registrations read failed:', e && e.message)
    return json({ ok: false, error: 'db read failed' }, 500)
  }
  const byDay = new Map(rows.map((r) => [String(r.day), Number(r.n) || 0]))
  const list = dayRange(w.from, w.to).map((day) => ({ day, n: byDay.get(day) || 0 }))
  return json({
    ok: true,
    as_of: shanghaiIso(now),
    window: { from: w.from, to: w.to, tz: TZ },
    total: list.reduce((n, d) => n + d.n, 0),
    days: list,
  })
}

async function feedback(env, url, now) {
  const limit = clampLimit(url.searchParams.get('limit'))
  try {
    const c = await env.DB.prepare(SQL_FEEDBACK_COUNTS).first()
    const rows = ((await env.DB.prepare(SQL_FEEDBACK_TODO).bind(limit).all()).results) || []
    return json({
      ok: true,
      as_of: shanghaiIso(now),
      counts: {
        new: Number(c && c.n_new) || 0,
        read: Number(c && c.n_read) || 0,
        closed: Number(c && c.n_closed) || 0,
        unread: Number(c && c.n_unread) || 0,
        awaiting_first_response: Number(c && c.n_awaiting) || 0,
      },
      items: rows.map((r) => ({
        id: Number(r.id),
        category: String(r.category || 'other'),
        status: String(r.status || 'new'),
        created_at: Number(r.created_at) || 0,
        read_at: r.read_at === null || r.read_at === undefined ? null : Number(r.read_at),
        first_response_at: r.first_response_at === null || r.first_response_at === undefined ? null : Number(r.first_response_at),
      })),
    })
  } catch (e) {
    console.error('admin feedback read failed:', e && e.message)
    return json({ ok: false, error: 'db read failed' }, 500)
  }
}

async function usage(env, url, now) {
  const days = clampDays(url.searchParams.get('days'))
  const w = windowFor(days, now)
  let rows
  try {
    rows = ((await env.DB.prepare(SQL_USAGE).bind(w.from).all()).results) || []
  } catch (e) {
    console.error('admin usage read failed:', e && e.message)
    return json({ ok: false, error: 'db read failed' }, 500)
  }
  const byDay = new Map()
  for (const r of rows) {
    const day = String(r.day)
    if (!byDay.has(day)) byDay.set(day, {})
    byDay.get(day)[String(r.name)] = Number(r.n) || 0
  }
  const list = dayRange(w.from, w.to).map((day) => {
    const got = byDay.get(day) || {}
    const row = { day }
    for (const name of USAGE_NAMES) row[name] = got[name] || 0
    return row
  })
  return json({
    ok: true,
    as_of: shanghaiIso(now),
    window: { from: w.from, to: w.to },
    days: list,
  })
}

/**
 * 分发。非 /api/admin/* 回 null（与 handleFeedback / handleAuth 同一协议）。
 * 顺序：先鉴权（无 token 404，不泄露路径存在），再判方法（405）。
 */
export async function handleAdmin(request, env) {
  const url = new URL(request.url)
  if (url.pathname !== ROUTE_PREFIX && !url.pathname.startsWith(`${ROUTE_PREFIX}/`)) return null
  if (!adminAllowed(request, env)) return notFound()
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ ok: false, error: 'method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Allow: 'GET' },
    })
  }
  const now = Date.now()
  if (url.pathname === `${ROUTE_PREFIX}/registrations`) return registrations(env, url, now)
  if (url.pathname === `${ROUTE_PREFIX}/feedback`) return feedback(env, url, now)
  if (url.pathname === `${ROUTE_PREFIX}/usage`) return usage(env, url, now)
  return notFound()
}
