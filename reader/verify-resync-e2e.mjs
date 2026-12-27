/**
 * verify-resync-e2e.mjs · 删书 → 重新导入同一本 → 另一台设备再同步（Playwright + 系统 Chrome + vite dev）
 *
 * 复现 2026-12-27 Ferrari 真机报的场景：
 *   A/B 两台设备同一账号；A 导入一本 → B 同步到 → A 删书 → B 同步后没了 →
 *   A 立刻重新导入同一本（同 bookId）→ B 再同步 → 应该又能看到这本书。
 * 服务端是**有状态的**小模拟（records / recordTombstones 的 LWW 语义照 worker/src/sync.js 的
 * buildSyncOps：只有 updatedAt 严格更新才覆盖；book DELETE 写墓碑用服务端当前时间）。
 * 用法：node verify-resync-e2e.mjs（不挂 npm test 链：需要本机 Chrome）
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.VR_PORT || 5198)
const BASE = `http://127.0.0.1:${PORT}`
const FIX = (f) => join(HERE, 'test-fixtures', f)
const CODE = 'ZZZZZZZZ'
const NS = `u.${CODE}`
const ACCOUNT_KEY = `${NS}.reader-sync-code`

function waitServer(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      const req = http.get(url, (r) => { r.resume(); resolve(true) })
      req.on('error', () => { if (Date.now() - t0 > timeoutMs) reject(new Error('vite not ready')); else setTimeout(tick, 300) })
      req.setTimeout(3000, () => { try { req.destroy() } catch {} })
    }
    tick()
  })
}

let pass = 0, fail = 0
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
  const t0 = Date.now()
  for (;;) {
    try { if (await fn()) return true } catch { /* retry */ }
    if (Date.now() - t0 > timeoutMs) return false
    await sleep(stepMs)
  }
}

/** 有状态小服务端：records/recordTombstones 的 LWW（照 worker buildSyncOps 口径）＋书体 R2 */
function makeServer() {
  const records = {} // 'kind:id' → { kind, id, payload, updatedAt, deletedAt }
  const books = {}   // bookId → 书体 JSON 文本
  const isKey = (s) => s.slice(0, s.indexOf(':'))

  function opOrder(op) {
    const cur = records[op.key]
    if (!cur) return true
    return op.ts > cur.updatedAt
  }
  function push(body) {
    let accepted = 0, rejected = 0
    for (const rec of Array.isArray(body.records) ? body.records : []) {
      const key = rec.kind + ':' + rec.id
      const ts = String((rec.payload && rec.payload.updatedAt) || '')
      const op = { key, kind: rec.kind, id: rec.id, ts, deleted: false, payload: rec.payload }
      if (opOrder(op)) { records[key] = { kind: op.kind, id: op.id, payload: op.payload, updatedAt: ts, deletedAt: null }; accepted++ }
      else rejected++
    }
    for (const tb of Array.isArray(body.recordTombstones) ? body.recordTombstones : []) {
      const key = tb.kind + ':' + tb.id
      const ts = String(tb.deletedAt || '')
      const op = { key, kind: tb.kind, id: tb.id, ts, deleted: true }
      if (opOrder(op)) { records[key] = { kind: op.kind, id: op.id, payload: null, updatedAt: ts, deletedAt: ts }; accepted++ }
      else rejected++
    }
    return { accepted, rejected }
  }
  function pull() {
    const recs = [], tombs = []
    for (const row of Object.values(records)) {
      if (row.deletedAt) tombs.push({ kind: row.kind, id: row.id, deletedAt: row.deletedAt })
      else recs.push({ kind: row.kind, id: row.id, payload: row.payload })
    }
    return { words: {}, tombstones: {}, records: recs, recordTombstones: tombs, progress: {}, serverNow: new Date().toISOString() }
  }
  /** 书体 DELETE：删对象 ＋ 写墓碑（服务端当前时间），与 worker/src/booksync.js 一致 */
  function deleteBook(bookId) {
    const removed = bookId in books
    delete books[bookId]
    const now = new Date().toISOString()
    const key = 'book:' + bookId
    const cur = records[key]
    if (!cur || now > cur.updatedAt) {
      records[key] = { kind: 'book', id: bookId, payload: null, updatedAt: now, deletedAt: now }
    }
    return { ok: true, bookId, removed, tombstoned: true }
  }
  return { records, books, push, pull, deleteBook, isKey }
}

async function wireRoutes(page, server) {
  const me = { user: { id: 'u1', email: 'z@test', emailVerified: true, syncCode: CODE }, csrf: 'c' }
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(me) }))
  await page.route('**/api/auth/claim', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, code: CODE, claimed: false }) }))
  await page.route('**/api/sync/pull', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(server.pull()) }))
  await page.route('**/api/sync/push', (route) => {
    let body = {}
    try { body = JSON.parse(route.request().postData() || '{}') } catch { body = {} }
    const r = server.push(body)
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...r, serverNow: new Date().toISOString() }) })
  })
  await page.route('**/api/sync/progress', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/sync/book/**', (route) => {
    const req = route.request()
    const m = req.method()
    const id = decodeURIComponent(new URL(req.url()).pathname.split('/').pop() || '')
    if (m === 'GET') {
      if (!(id in server.books)) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found', bookId: id }) })
      return route.fulfill({ status: 200, contentType: 'application/json', body: server.books[id] })
    }
    if (m === 'PUT') { server.books[id] = req.postData() || ''; return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, bookId: id }) }) }
    if (m === 'DELETE') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(server.deleteBook(id)) })
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
  })
  await page.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
  await page.route('**/api/book/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
  await page.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
}

/** 一台「已登录该账号」的设备：把分区与同步码种进 localStorage */
async function seedDevice(page) {
  await page.goto(BASE + '/__seed')
  await page.evaluate(({ ns, key }) => {
    localStorage.clear()
    localStorage.setItem('mr-auth-seen', '1')
    localStorage.setItem('mr.ns.migrated.v1', '1')
    localStorage.setItem('mr.ns.current', ns)
    localStorage.setItem(key, 'ZZZZZZZZ')
  }, { ns: NS, key: ACCOUNT_KEY })
}

async function importBook(page, file) {
  await page.goto(BASE + '/#/import', { waitUntil: 'load' })
  await page.waitForTimeout(600)
  await page.locator('input.file-cover').setInputFiles(file)
  await page.waitForTimeout(400)
  const boxes = await page.locator('input[type=checkbox]').all()
  for (const b of boxes) { try { if (!(await b.isChecked())) await b.check({ force: true }) } catch { /* ignore */ } }
  const btn = page.getByRole('button', { name: '开始导入' })
  await btn.click({ timeout: 5000 }).catch(() => {})
  await page.waitForFunction(() => {
    const s = document.body.innerText
    return s.includes('已加入书架') || s.includes('已在书架里') || s.includes('这个文件没能导入')
  }, null, { timeout: 15000 }).catch(() => {})
  return page.evaluate(() => document.body.innerText)
}

async function main() {
  const viteBin = join(HERE, 'node_modules', 'vite', 'bin', 'vite.js')
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' })
  await waitServer(BASE + '/', 60000)
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const server = makeServer()
  try {
    const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } })
    // 可选：把 A 设备的本地钟拨快 N 毫秒（模拟「手机时钟偏差」，验时间戳冲突）
    const SKEW_MS = Number(process.env.VR_SKEW_MS || 0)
    if (SKEW_MS) {
      await ctxA.addInitScript((skew) => {
        const RealDate = Date
        class SkewedDate extends RealDate {
          constructor(...a) { if (a.length === 0) super(RealDate.now() + skew); else super(...a) }
          static now() { return RealDate.now() + skew }
        }
        window.Date = SkewedDate
      }, SKEW_MS)
    }
    const A = await ctxA.newPage()
    const B = await ctxB.newPage()
    const errs = []
    A.on('pageerror', (e) => errs.push('A ' + e))
    B.on('pageerror', (e) => errs.push('B ' + e))
    for (const p of [A, B]) { p.on('dialog', (d) => d.accept()) ; await wireRoutes(p, server) }
    await seedDevice(A); await seedDevice(B)

    // 1. A 导入一本
    const a1 = await importBook(A, FIX('sample.epub'))
    t('A 导入成功', a1.includes('已加入书架') || a1.includes('已在书架里'), a1.slice(0, 120))
    const bookKeyOf = () => Object.keys(server.records).find((k) => k.startsWith('book:') && !server.records[k].deletedAt) || ''
    await waitFor(() => !!bookKeyOf(), 8000)
    const bookKey = bookKeyOf()
    t('A 的书进了账号（records 里有 book meta）', !!bookKey, Object.keys(server.records))
    const bookId = bookKey ? bookKey.slice(5) : ''
    t('A 的书体已上云（R2 模拟）', !!server.books[bookId], Object.keys(server.books))

    // 2. B 打开书架 → 同步到
    await B.goto(BASE + '/#/books', { waitUntil: 'load' })
    const bSees1 = await waitFor(async () => (await B.evaluate(() => document.body.innerText)).includes('sample') || (await B.evaluate(() => document.body.innerText)).includes('Import Sample Book'), 10000)
    t('B 第一次同步就能看到这本书（或待加载行）', bSees1, (await B.evaluate(() => document.body.innerText)).slice(0, 160))

    // 3. A 删书（管理 → ✕ → confirm）→ 等墓碑上云
    await A.goto(BASE + '/#/books', { waitUntil: 'load' })
    await A.waitForTimeout(800)
    await A.getByRole('button', { name: '管理' }).click().catch(() => {})
    await A.waitForTimeout(200)
    const rm = A.locator('button.book-remove').first()
    t('A 书架有删书按钮（管理态）', await rm.isVisible().catch(() => false))
    await rm.click().catch(() => {})
    await A.waitForTimeout(1200)
    const deleted = await waitFor(() => server.records['book:' + bookId] && !!server.records['book:' + bookId].deletedAt, 6000)
    t('删后服务端 book 行是墓碑', deleted, server.records['book:' + bookId])

    // 4. B 再进书架 → 跟着没了
    await B.goto(BASE + '/#/books', { waitUntil: 'load' })
    const bGone = await waitFor(async () => !(await B.evaluate(() => document.body.innerText)).includes('sample'), 8000)
    t('B 同步后书也没了（跨设备删书）', bGone, (await B.evaluate(() => document.body.innerText)).slice(0, 160))

    // 5. A 立刻重新导入同一本（bookId 相同）
    const a2 = await importBook(A, FIX('sample.epub'))
    t('A 第二次导入成功', a2.includes('已加入书架') || a2.includes('已在书架里'), a2.slice(0, 120))
    const reAlive = await waitFor(() => { const r = server.records['book:' + bookId]; return r && !r.deletedAt }, 8000)
    const rowAfter = server.records['book:' + bookId] || null
    t('重导后服务端 book 行恢复为存活（墓碑被新记录盖掉）', reAlive, rowAfter && { updatedAt: rowAfter.updatedAt, deletedAt: rowAfter.deletedAt })

    // 6. B 再同步（书架刷新）→ 应该又能看到
    await B.goto(BASE + '/#/books', { waitUntil: 'load' })
    const bSees2 = await waitFor(async () => (await B.evaluate(() => document.body.innerText)).includes('sample') || (await B.evaluate(() => document.body.innerText)).includes('Import Sample Book'), 10000)
    t('B 再同步后能重新看到书（删后重导同 bookId）', bSees2, {
      body: (await B.evaluate(() => document.body.innerText)).slice(0, 200),
      records: Object.keys(server.records),
    })
    // B 的书架上应该是「我的书架」里那本（本机已落盘），不是只有「待加载」行
    const bBody2 = await B.evaluate(() => document.body.innerText)
    t('B 上看不到「待加载」（预取成功、书在本机）', !bBody2.includes('待加载'), bBody2.slice(0, 200))

    t('无 pageerror', errs.length === 0, errs)
    await ctxA.close(); await ctxB.close()
  } finally {
    try { await browser.close() } catch {}
    try { srv.kill() } catch {}
  }
  console.log(`\n═══ resync e2e 结果: ${pass} 通过, ${fail} 失败 ═══`)
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error('E2E ERROR', e); process.exit(2) })
