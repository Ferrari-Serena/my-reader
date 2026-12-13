/**
 * ocr.js 的验证（W-16 · BYO-OCR 服务端端点）
 * 用法: node verify-ocr.mjs
 *
 * 覆盖（规格 §九.1）：
 *   ① 关闭态 404；无会话 401；非 POST 405
 *   ② 参数：page 非法／consent 缺失 400
 *   ③ 类型 415；体积 413（声明与实际各一）
 *   ④ 配额原子扣减：第 N+1 页 429，X-OCR-Quota-Remaining: 0
 *   ⑤ 上游：500→502、超时→504、未配置→503、形状坏→502
 *   ⑥ 成功：200、blocks 形状、no-store、Server-Timing、配额剩余
 *   ⑦ 只落计数：ocr_usage / metric_counters 无文本、无 bbox
 *   ⑧ 90 天清理
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { handleOcr, purgeOcrUsage, parsePage, sanitizeBlocks, utcDay } from './src/ocr.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}

const db = new DatabaseSync(':memory:')
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
db.exec(readFileSync(new URL('./migrations/0017_ocr_usage.sql', import.meta.url), 'utf8'))

function d1(database) {
  return {
    prepare(sql) {
      const stmt = database.prepare(sql)
      let args = []
      const api = {
        bind(...a) { args = a; return api },
        async run() { const r = stmt.run(...args); return { success: true, meta: { changes: r.changes } } },
        async first() { const row = stmt.get(...args); return row === undefined ? null : row },
        async all() { return { results: stmt.all(...args) } },
      }
      return api
    },
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out },
    exec(sql) { database.exec(sql) },
  }
}

const env = {
  DB: d1(db),
  OCR_ENABLED: '1',
  OCR_ORIGIN: 'https://ocr.test',
  OCR_TOKEN: 'ocr-test-token',
  OCR_MAX_PAGE_BYTES: '10',
  OCR_MAX_PAGES_PER_USER_DAY: '2',
  OCR_TIMEOUT_MS: '1000',
}
const envHi = { ...env, OCR_MAX_PAGES_PER_USER_DAY: '100' }
const asUser = { sessionUserId: async () => 'u1' }
const asAnon = { sessionUserId: async () => null }

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])

function req({ page = '0', consent = '1', ct = 'image/jpeg', body = JPEG, method = 'POST', contentLength } = {}) {
  const headers = { 'Content-Type': ct }
  if (contentLength != null) headers['Content-Length'] = String(contentLength)
  const init = { method, headers }
  if (method !== 'GET' && method !== 'HEAD') init.body = body
  return new Request(`https://my-reader.ferrari11.com/api/ocr/page?page=${page}&consent=${consent}`, init)
}

const UPSTREAM_OK = {
  engine: { name: 'paddleocr', version: '3.7.0', model: 'PP-OCRv6_medium' },
  image: { w: 1654, h: 2339 },
  blocks: [{ text: 'Hello OCR', bbox: [10, 20, 300, 60], conf: 0.98 }],
  timing: {
    received_at: 1000, queue_start: 1002, infer_start: 1005,
    infer_end: 1050, responded_at: 1057, server_ms: 57,
  },
}

const realFetch = globalThis.fetch
function mockFetch(fn) { globalThis.fetch = fn }

async function call(opts = {}, deps = asUser, e = env) {
  return handleOcr(req(opts), e, deps)
}

async function main() {
  console.log('— 基础分流 —')
  t('关闭态 404', (await handleOcr(req(), { ...env, OCR_ENABLED: '0' }, asUser)).status === 404)
  t('无会话 401', (await handleOcr(req(), env, asAnon)).status === 401)
  t('GET 405', (await call({ method: 'GET' })).status === 405)
  t('非 /api/ocr/page 返 null', (await handleOcr(new Request('https://x/api/ocr/other', { method: 'POST' }), env, asUser)) === null)

  console.log('— 参数／类型／体积 —')
  t('page=abc 400', (await call({ page: 'abc' })).status === 400)
  t('page=-1 400', (await call({ page: '-1' })).status === 400)
  t('consent 缺失 400', (await call({ consent: '0' })).status === 400)
  t('非 JPEG 415', (await call({ ct: 'image/png' })).status === 415)
  t('声明超限 413', (await call({ contentLength: 999 })).status === 413)
  t('实际超限 413', (await call({ body: new Uint8Array(11) })).status === 413)
  t('空 body 400', (await call({ body: new Uint8Array(0) })).status === 400)

  console.log('— 上游错误 —')
  mockFetch(async () => new Response('boom', { status: 500 }))
  t('上游 500 → 502', (await call({ page: '1' }, asUser, envHi)).status === 502)

  mockFetch(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e })
  t('超时 → 504', (await call({ page: '2' }, asUser, envHi)).status === 504)

  mockFetch(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
  t('形状坏 → 502', (await call({ page: '3' }, asUser, envHi)).status === 502)

  t('未配置 OCR_ORIGIN → 503', (await handleOcr(req({ page: '4' }), { ...envHi, OCR_ORIGIN: '' }, asUser)).status === 503)
  t('未配置 OCR_TOKEN → 503', (await handleOcr(req({ page: '5' }), { ...envHi, OCR_TOKEN: '' }, asUser)).status === 503)

  console.log('— 成功与配额 —')
  mockFetch(async () => new Response(JSON.stringify(UPSTREAM_OK), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  db.exec("DELETE FROM ocr_usage")
  const ok1 = await call({ page: '6' })
  const b1 = await ok1.json()
  t('200', ok1.status === 200)
  t('ok:true', b1.ok === true)
  t('blocks 形状', Array.isArray(b1.blocks) && b1.blocks[0].text === 'Hello OCR' && Array.isArray(b1.blocks[0].bbox))
  t('image/engine', b1.image.w === 1654 && b1.engine.name === 'paddleocr')
  t('no-store', ok1.headers.get('Cache-Control') === 'no-store')
  t('Server-Timing', /queue;dur=2/.test(ok1.headers.get('Server-Timing') || '') && /infer;dur=45/.test(ok1.headers.get('Server-Timing') || ''))
  t('quota 1/2', b1.quota && b1.quota.used === 1 && b1.quota.remaining === 1)
  t('X-OCR-Quota-Remaining=1', ok1.headers.get('X-OCR-Quota-Remaining') === '1')

  const ok2 = await call({ page: '7' })
  t('第 2 页 200', ok2.status === 200)
  const ok3 = await call({ page: '8' })
  t('第 3 页 429', ok3.status === 429)
  t('429 剩余 0', ok3.headers.get('X-OCR-Quota-Remaining') === '0')

  const usage = db.prepare("SELECT pages, bytes FROM ocr_usage WHERE user_id='u1'").get()
  t('D1 只记页数/字节', usage && usage.pages === 2 && usage.bytes === 8)
  const metric = db.prepare("SELECT n FROM metric_counters WHERE name='ocr_pages'").get()
  t('metric ocr_pages=2', metric && metric.n === 2)

  console.log('— 工具函数与清理 —')
  t('parsePage 边界', parsePage('0') === 0 && parsePage('9999') === 9999 && parsePage('10000') === null)
  t('sanitizeBlocks 截断', sanitizeBlocks([{ text: 'x'.repeat(20001) }]).truncated === true)
  const oldDay = '2000-01-01'
  db.prepare("INSERT INTO ocr_usage(user_id, day, pages, bytes) VALUES('old', ?, 1, 1)").run(oldDay)
  const purged = await purgeOcrUsage(env, Date.now())
  t('90 天清理', purged.deleted >= 1 && db.prepare("SELECT COUNT(*) AS n FROM ocr_usage WHERE day='2000-01-01'").get().n === 0)
  t('utcDay 形态', /^\d{4}-\d{2}-\d{2}$/.test(utcDay()))

  console.log('— 缺表自愈（D1 迁移未跑）—')
  const db2 = new DatabaseSync(':memory:')
  db2.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
  mockFetch(async () => new Response(JSON.stringify(UPSTREAM_OK), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  const healed = await handleOcr(req({ page: '9' }), { ...env, DB: d1(db2) }, asUser)
  t('缺表自愈 200', healed.status === 200)
  t('自愈后建表', db2.prepare("SELECT name FROM sqlite_master WHERE name='ocr_usage'").get() !== undefined)

  globalThis.fetch = realFetch
  console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { globalThis.fetch = realFetch; console.error(e); process.exit(1) })
