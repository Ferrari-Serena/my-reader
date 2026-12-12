/**
 * Pages Function：/api/admin/* 只读代理（W-18 / M3）
 *
 * 浏览器只同源请求 /api/admin/<name>；令牌只在本函数里注入，绝不回传。
 * 白名单只有三条 GET；查询串只透传 days / limit；其余一律丢掉。
 */
const ALLOWED = new Set([
  'admin/registrations',
  'admin/feedback',
  'admin/usage',
])
const QUERY_ALLOW = new Set(['days', 'limit'])

export async function onRequestGet({ request, env, params }) {
  const seg = Array.isArray(params.path) ? params.path : [String(params.path || '')]
  const key = seg.join('/')
  if (!ALLOWED.has(key)) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } })
  }
  if (!env.WORKER_ORIGIN || !env.ADMIN_READ_TOKEN) {
    return new Response('Not configured', { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }

  const incoming = new URL(request.url)
  const target = new URL('/api/' + key, env.WORKER_ORIGIN)
  for (const [k, v] of incoming.searchParams) {
    if (QUERY_ALLOW.has(k)) target.searchParams.set(k, v)
  }

  let upstream
  try {
    upstream = await fetch(target.toString(), {
      headers: { Authorization: `Bearer ${env.ADMIN_READ_TOKEN}` },
      cf: { cacheTtl: 0 },
    })
  } catch (e) {
    return new Response('Upstream unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } })
  }

  const headers = new Headers()
  headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  return new Response(upstream.body, { status: upstream.status, headers })
}

export function onRequest() {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: 'GET', 'Cache-Control': 'no-store' },
  })
}
