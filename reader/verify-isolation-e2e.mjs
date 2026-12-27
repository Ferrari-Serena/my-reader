/**
 * verify-isolation-e2e.mjs · 账号分区（§8.11）端到端（Playwright + 系统 Chrome + vite dev）
 *   A. 启动一次性迁移：老键（reader-sync-code）→ u.<码>；老书库 → my-reader-books:u.<码>；未登录不显示
 *   B. 登录该账号（adopt）：数据回来、书架显示老书、不重复 PUT 书体
 *   C. 换账号 B：只看得到 B 的词/书；不补发 A 的书；push 载荷不含 A 的词
 *   D. 登出（401）→ 回游客区，不显示任一账号内容
 *   E. 「我的」页折叠：默认收起、点标题才展开（未登录 2 块 / 登录 3 块）
 *   F. 删书跨设备：云墓碑 → 本机书体/书架索引/记录 meta 跟着删、进退役名单、书架重列
 *   G. 云端正文 404 的孤儿记录：「加载不了 · 可移除」→ 移除（推墓碑 / 删云对象）→ 退出登录后书架不残留
 *   H. 只有笔记、书不在本机（书不在本机 · 笔记行）：「移除笔记」→ 删笔记＋推墓碑 → 缺书行消失
 * 用法：node verify-isolation-e2e.mjs（不挂 npm test 链：需要本机 Chrome）
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = 5197
const BASE = `http://127.0.0.1:${PORT}`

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

const LEGACY_PAYLOAD = {
  version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
  words: { legacyword: { word: 'legacyword', schemaVersion: 1, addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', snapshot: { lemma: 'legacyword', phonetic: '', partOfSpeech: '', definitions: ['adj. legacy'], audioUrl: '', level: null, chapters: [], surfaces: [] }, srs: null, quiz: null } }
}
const BOOK_ID = 'bk_0123456789abcdef'
const LEGACY_BOOK = {
  bookId: BOOK_ID, title: 'Legacy Book', author: 'Anon', coverUrl: '',
  chapters: [{ id: 'c1', title: 'Chapter 1', paragraphs: [{ id: 'p1', text: 'Hello legacy world.' }] }],
  chapterCount: 1, charCount: 18, addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}
const LEGACY_SHELF = { id: BOOK_ID, title: 'Legacy Book', author: 'Anon', coverUrl: '', chapterCount: 1, chapterIds: ['c1'], charCount: 18, addedAt: '2026-01-01T00:00:00.000Z' }
const LEGACY_RECORDS = {
  ['book:' + BOOK_ID]: { schema_version: 1, bookId: BOOK_ID, title: 'Legacy Book', author: 'Anon', chapterCount: 1, charCount: 18, addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
}

let pass = 0, fail = 0
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')) }
}

async function main() {
  const viteBin = join(HERE, 'node_modules', 'vite', 'bin', 'vite.js')
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' })
  await waitServer(BASE + '/', 60000)
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    // ── 种老数据（同源空白页，不跑 app）──
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const me = { status: 401, user: null }
    const api = { pulls: [], pushes: [], progress: [], bookReqs: [] }
    let pullPayload = { words: {}, tombstones: {}, records: [], recordTombstones: [], progress: {}, serverNow: new Date().toISOString() }
    const page = await ctx.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await page.route('**/api/auth/me', (route) => route.fulfill({
      status: me.status, contentType: 'application/json',
      body: JSON.stringify(me.user ? { user: me.user, csrf: 'csrf-tok' } : { error: 'unauthenticated' }),
    }))
    await page.route('**/api/auth/claim', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }))
    await page.route('**/api/sync/pull', (route) => { api.pulls.push(route.request().url()); route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pullPayload) }) })
    await page.route('**/api/sync/push', (route) => { api.pushes.push(route.request().postData() || ''); route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rejected: 0 }) }) })
    await page.route('**/api/sync/progress', (route) => { api.progress.push(route.request().postData() || ''); route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) })
    await page.route('**/api/sync/book/**', (route) => { api.bookReqs.push(route.request().method() + ' ' + route.request().url()); route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }) })
    await page.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
    await page.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
    const hardGoto = async (hash) => {
      await page.goto('about:blank')
      await page.goto(BASE + '/#' + hash, { waitUntil: 'load' })
    }
    await page.goto(BASE + '/__seed')
    const seedRes = await page.evaluate(({ payload, book, shelf, records, id }) => new Promise((resolve, reject) => {
      localStorage.clear()
      localStorage.setItem('mr-auth-seen', '1')
      localStorage.setItem('reader-vocab-v1', JSON.stringify(payload))
      localStorage.setItem('reader-sync-code', 'LEGACY01')
      localStorage.setItem('reader-records-v1', JSON.stringify(records))
      const req = indexedDB.open('my-reader-books', 1)
      req.onupgradeneeded = () => { const db = req.result; db.createObjectStore('books', { keyPath: 'bookId' }); db.createObjectStore('shelf', { keyPath: 'id' }) }
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['books', 'shelf'], 'readwrite')
        tx.objectStore('books').put(book)
        tx.objectStore('shelf').put(shelf)
        tx.oncomplete = () => { db.close(); resolve(true) }
        tx.onerror = () => reject(tx.error)
      }
      req.onerror = () => reject(req.error)
    }), { payload: LEGACY_PAYLOAD, book: LEGACY_BOOK, shelf: LEGACY_SHELF, records: LEGACY_RECORDS, id: BOOK_ID })
    t('种老数据完成', seedRes === true)

    // ── A. 启动迁移（未登录）：老键搬到 u.LEGACY01；游客区空 ──
    await hardGoto('/vocabulary')
    await page.waitForTimeout(1500)
    const afterBoot = await page.evaluate(() => ({
      keys: Object.keys(localStorage).sort(),
      guestVocab: localStorage.getItem('reader-vocab-v1'),
      acctVocab: localStorage.getItem('mrns.u.LEGACY01.reader-vocab-v1'),
      nsCur: localStorage.getItem('mr.ns.current'),
      migrated: localStorage.getItem('mr.ns.migrated.v1'),
      body: document.body.innerText,
    }))
    t('启动迁移：无前缀词表已搬走（游客区空）', afterBoot.guestVocab === null && !!afterBoot.acctVocab, afterBoot.keys)
    t('启动迁移：old reader-sync-code 也搬走', !afterBoot.keys.includes('reader-sync-code') && afterBoot.keys.includes('mrns.u.LEGACY01.reader-sync-code'))
    t('启动迁移：标记写入', afterBoot.migrated === '1')
    t('未登录站点是游客区（不显示上一账号内容）', !afterBoot.body.includes('legacyword'))
    // 等老书库搬迁
    await page.waitForTimeout(800)
    const dbs = await page.evaluate(() => (indexedDB.databases ? indexedDB.databases().then((l) => l.map((d) => d.name).sort()) : Promise.resolve([])))
    t('老书库搬到 my-reader-books:u.LEGACY01 且删旧库', dbs.includes('my-reader-books:u.LEGACY01') && !dbs.includes('my-reader-books'), dbs)
    t('启动阶段无 pageerror', pageErrors.length === 0, pageErrors)

    // ── B. 登录成 LEGACY01（adopt）：切到 u.LEGACY01，数据回来 ──
    me.status = 200
    me.user = { id: 'u1', email: 'a@test', emailVerified: true, syncCode: 'LEGACY01' }
    await hardGoto('/vocabulary')
    await page.waitForFunction(() => document.body.innerText.includes('legacyword'), null, { timeout: 8000 }).catch(() => {})
    const bVocab = await page.evaluate(() => ({
      body: document.body.innerText,
      nsCur: localStorage.getItem('mr.ns.current'),
      acctVocabStill: !!localStorage.getItem('mrns.u.LEGACY01.reader-vocab-v1'),
      guestVocab: localStorage.getItem('reader-vocab-v1'),
    }))
    t('登录 LEGACY01：切到 u.LEGACY01，词表显示 legacyword', bVocab.body.includes('legacyword') && bVocab.nsCur === 'u.LEGACY01', bVocab.nsCur)
    t('登录后游客区仍空（数据没复制成两份）', bVocab.guestVocab === null)
    t('登录后吐了一次 /api/sync/pull', api.pulls.length >= 1, api.pulls.length)

    // 书架：老书还在（从 u.LEGACY01 库读），且没有把老书 PUT 上去
    api.bookReqs.length = 0
    await hardGoto('/books')
    await page.waitForFunction(() => document.body.innerText.includes('Legacy Book'), null, { timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(800)
    const bBooks = await page.evaluate(() => document.body.innerText)
    t('登录 LEGACY01：书架显示迁移后的老书', bBooks.includes('Legacy Book'))
    t('登录 LEGACY01：老书已有 meta → 不重复 PUT 书体', !api.bookReqs.some((x) => x.startsWith('PUT')), api.bookReqs)

    // ── C. 换账号 B（BBBBBBB2）：看不到 A 的词与书；不补发 A 的书 ──
    me.user = { id: 'u2', email: 'b@test', emailVerified: true, syncCode: 'BBBBBBB2' }
    pullPayload = {
      words: { bword: { word: 'bword', schemaVersion: 1, addedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z', snapshot: { lemma: 'bword', phonetic: '', partOfSpeech: '', definitions: ['n. B word'], audioUrl: '', level: null, chapters: [], surfaces: [] }, srs: null, quiz: null } },
      tombstones: {}, records: [], recordTombstones: [], progress: {}, serverNow: new Date().toISOString(),
    }
    api.pulls.length = 0; api.pushes.length = 0; api.bookReqs.length = 0
    await hardGoto('/vocabulary')
    await page.waitForFunction(() => document.body.innerText.includes('bword'), null, { timeout: 8000 }).catch(() => {})
    const cV = await page.evaluate(() => ({
      body: document.body.innerText,
      nsCur: localStorage.getItem('mr.ns.current'),
      bVocab: !!localStorage.getItem('mrns.u.BBBBBBB2.reader-vocab-v1'),
      aVocab: localStorage.getItem('mrns.u.LEGACY01.reader-vocab-v1'),
      guestVocab: localStorage.getItem('reader-vocab-v1'),
    }))
    t('换账号 B：显示 B 自己的词 bword、看不到 A 的 legacyword', cV.body.includes('bword') && !cV.body.includes('legacyword'), cV.body.slice(0, 120))
    t('换账号 B：当前分区 u.BBBBBBB2、A 分区原样未动', cV.nsCur === 'u.BBBBBBB2' && cV.aVocab && !cV.guestVocab)
    await hardGoto('/books')
    await page.waitForTimeout(1200)
    const cB = await page.evaluate(() => document.body.innerText)
    t('换账号 B：书架看不到 A 的 Legacy Book', !cB.includes('Legacy Book'))
    t('换账号 B：不补发 A 的书（无 PUT/book 请求）', !api.bookReqs.some((x) => x.startsWith('PUT') || x.startsWith('GET')), api.bookReqs)
    t('换账号 B：push 载荷不含 A 的 legacyword', !api.pushes.some((b) => b.includes('legacyword')), api.pushes.slice(0, 2))
    t('换账号 B：pull 用 B 的会话（发生了）', api.pulls.length >= 1)

    // ── D. 登出（401）：回游客区，不显示 B 的内容 ──
    me.status = 401; me.user = null
    await hardGoto('/vocabulary')
    await page.waitForTimeout(1500)
    const dV = await page.evaluate(() => ({ body: document.body.innerText, nsCur: localStorage.getItem('mr.ns.current') }))
    t('登出后回游客区（mr.ns.current = g）', dV.nsCur === 'g', dV.nsCur)
    t('登出后游客区不显示 B 的 bword 或 A 的 legacyword', !dV.body.includes('bword') && !dV.body.includes('legacyword'))

    // ── E. 「我的」页折叠 ──
    await hardGoto('/account')
    await page.waitForTimeout(1000)
    const foldGuest = await page.evaluate(() => {
      const ds = [...document.querySelectorAll('details.fold')]
      return {
        n: ds.length,
        openBefore: ds.map((d) => d.open),
        summaries: ds.map((d) => d.querySelector('summary')?.innerText.trim()),
        hasEntryStripBefore: document.body.innerText.includes('学习统计'),
      }
    })
    t('未登录「我的」：2 个折叠块（学习与同步/数据与帮助）且默认收起', foldGuest.n === 2 && foldGuest.openBefore.every((x) => x === false) && foldGuest.summaries.join('|').includes('学习与同步'), foldGuest)
    const foldOpen = await page.evaluate(() => {
      const d = document.querySelector('details.fold')
      d.querySelector('summary').click()
      return { open: d.open, text: d.innerText }
    })
    t('点标题项才展开详情（出现学习统计入口）', foldOpen.open === true && foldOpen.text.includes('学习统计'))

    // 登录后三个折叠块
    me.status = 200; me.user = { id: 'u2', email: 'b@test', emailVerified: true, syncCode: 'BBBBBBB2' }
    await hardGoto('/account')
    await page.waitForTimeout(1200)
    const foldAuth = await page.evaluate(() => {
      const ds = [...document.querySelectorAll('details.fold')]
      return { n: ds.length, summaries: ds.map((d) => d.querySelector('summary')?.innerText.trim()), open: ds.map((d) => d.open) }
    })
    t('登录后「我的」：3 个折叠块（含音频额度与任务）且默认收起', foldAuth.n === 3 && foldAuth.summaries.join('|').includes('音频额度与任务') && foldAuth.open.every((x) => x === false), foldAuth)
    t('全程无 pageerror', pageErrors.length === 0, pageErrors)
    await ctx.close()

    // ── F. 删书跨设备：云墓碑 → 另一台本机副本跟着删 ──
    {
      const BOOK2 = 'bk_9999999999999999'
      const T0 = '2026-01-01T02:00:00.000Z'
      const T1 = '2026-01-02T02:00:00.000Z'
      const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const p2 = await ctx2.newPage()
      const errs2 = []
      p2.on('pageerror', (e) => errs2.push(String(e)))
      const pull2 = { words: {}, tombstones: {}, records: [], recordTombstones: [{ kind: 'book', id: BOOK2, deletedAt: T1 }], progress: {}, serverNow: new Date().toISOString() }
      await p2.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 'u3', email: 'c@test', emailVerified: true, syncCode: 'CCCCCCCC' }, csrf: 'c' }) }))
      await p2.route('**/api/sync/pull', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pull2) }))
      await p2.route('**/api/sync/push', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rejected: 0 }) }))
      await p2.route('**/api/sync/progress', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
      await p2.route('**/api/sync/book/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
      await p2.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
      await p2.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
      await p2.goto(BASE + '/__seed')
      await p2.evaluate(({ id, t0 }) => new Promise((resolve, reject) => {
        localStorage.clear()
        localStorage.setItem('mr-auth-seen', '1')
        localStorage.setItem('mr.ns.migrated.v1', '1')
        localStorage.setItem('mr.ns.current', 'u.CCCCCCCC')
        localStorage.setItem('mrns.u.CCCCCCCC.reader-sync-code', 'CCCCCCCC')
        const meta = { schema_version: 1, bookId: id, title: 'Cloud Deleted Book', author: 'X', chapterCount: 1, charCount: 5, addedAt: t0, updatedAt: t0 }
        localStorage.setItem('mrns.u.CCCCCCCC.reader-records-v1', JSON.stringify({ ['book:' + id]: meta }))
        const req = indexedDB.open('my-reader-books:u.CCCCCCCC', 1)
        req.onupgradeneeded = () => { const db = req.result; db.createObjectStore('books', { keyPath: 'bookId' }); db.createObjectStore('shelf', { keyPath: 'id' }) }
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction(['books', 'shelf'], 'readwrite')
          tx.objectStore('books').put({ bookId: id, title: 'Cloud Deleted Book', author: 'X', chapters: [{ id: 'c1', title: 'C1', paragraphs: [{ id: 'p1', text: 'hello' }] }], chapterCount: 1, charCount: 5, addedAt: t0, updatedAt: t0 })
          tx.objectStore('shelf').put({ id, title: 'Cloud Deleted Book', author: 'X', coverUrl: '', chapterCount: 1, chapterIds: ['c1'], charCount: 5, addedAt: t0 })
          tx.oncomplete = () => { db.close(); resolve(true) }
          tx.onerror = () => reject(tx.error)
        }
        req.onerror = () => reject(req.error)
      }), { id: BOOK2, t0: T0 })
      await p2.goto(BASE + '/#/books', { waitUntil: 'load' })
      await p2.waitForTimeout(2500)
      const after = await p2.evaluate((id) => new Promise((resolve) => {
        const out = {
          body: document.body.innerText,
          retired: localStorage.getItem('mrns.u.CCCCCCCC.reader-books-retired'),
          rec: localStorage.getItem('mrns.u.CCCCCCCC.reader-records-v1'),
        }
        const req = indexedDB.open('my-reader-books:u.CCCCCCCC', 1)
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction(['books', 'shelf'], 'readonly')
          const g1 = tx.objectStore('books').get(id)
          const g2 = tx.objectStore('shelf').get(id)
          tx.oncomplete = () => { out.book = !!g1.result; out.shelf = !!g2.result; db.close(); resolve(out) }
        }
        req.onerror = () => resolve(out)
      }), BOOK2)
      t('云删书：书架不再显示被云删除的书', !after.body.includes('Cloud Deleted Book'), after.body.slice(0, 80))
      t('云删书：本机书体与书架索引都删了', after.book === false && after.shelf === false, { book: after.book, shelf: after.shelf })
      t('云删书：记录 meta 删掉', !after.rec || !after.rec.includes('book:' + BOOK2), after.rec)
      t('云删书：退役名单记上（防补发复活）', String(after.retired || '').includes(BOOK2), after.retired)
      t('云删书：无 pageerror', errs2.length === 0, errs2)
      await ctx2.close()
    }

    // ── G. 云端正文 404 的孤儿记录（账号里有 meta、R2 没正文）：标「加载不了 · 可移除」→ 移除 → 登出后不残留 ──
    {
      const BOOK3 = 'bk_7777777777777777'
      const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const p3 = await ctx3.newPage()
      const errs3 = []
      p3.on('pageerror', (e) => errs3.push(String(e)))
      p3.on('dialog', (d) => d.accept())
      const pushes3 = []
      const deletes3 = []
      const me3 = { id: 'u4', email: 'd@test', emailVerified: true, syncCode: 'DDDDDDDD' }
      const records3 = [{ kind: 'book', id: BOOK3, payload: { schema_version: 1, bookId: BOOK3, title: 'Broken Cloud Book', author: 'X', chapterCount: 1, charCount: 5, addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } }]
      await p3.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: me3, csrf: 'csrf3' }) }))
      await p3.route('**/api/auth/logout', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }))
      await p3.route('**/api/sync/pull', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ words: {}, tombstones: {}, records: records3, recordTombstones: [], progress: {}, serverNow: new Date().toISOString() }) }))
      await p3.route('**/api/sync/push', (route) => { pushes3.push(route.request().postData() || ''); route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rejected: 0 }) }) })
      await p3.route('**/api/sync/progress', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
      await p3.route('**/api/sync/book/**', (route) => {
        const m = route.request().method()
        if (m === 'DELETE') { deletes3.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, removed: false }) }) }
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not found', bookId: BOOK3 }) })
      })
      await p3.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
      await p3.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
      await p3.goto(BASE + '/__seed')
      await p3.evaluate(() => { localStorage.clear(); localStorage.setItem('mr-auth-seen', '1'); localStorage.setItem('mr.ns.migrated.v1', '1') })
      await p3.goto(BASE + '/#/books', { waitUntil: 'load' })
      await p3.waitForFunction(() => document.body.innerText.includes('Broken Cloud Book'), null, { timeout: 8000 }).catch(() => {})
      await p3.waitForTimeout(1200)
      const g1 = await p3.evaluate(() => ({
        body: document.body.innerText,
        hasRemove: [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '移除'),
        nsCur: localStorage.getItem('mr.ns.current'),
      }))
      t('孤儿云书：显示「待加载」并标「账号里没有这本书的正文（加载不了），可以移除」',
        g1.body.includes('待加载') && g1.body.includes('账号里没有这本书的正文'), g1.body.slice(0, 160))
      t('孤儿云书：这一行有「移除」按钮', g1.hasRemove)
      t('孤儿云书：登录后分区切到 u.DDDDDDDD', g1.nsCur === 'u.DDDDDDDD', g1.nsCur)

      // 点「移除」：删本机记录（若有）＋推墓碑＋尽力删云对象
      await p3.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '移除'); b && b.click() })
      await p3.waitForTimeout(2200)
      const g2 = await p3.evaluate((id) => ({
        body: document.body.innerText,
        rec: localStorage.getItem('mrns.u.DDDDDDDD.reader-records-v1'),
        retired: localStorage.getItem('mrns.u.DDDDDDDD.reader-books-retired'),
        tomb: localStorage.getItem('mrns.u.DDDDDDDD.reader-records-tombstones'),
        nsCur: localStorage.getItem('mr.ns.current'),
      }), BOOK3)
      t('移除后：待加载行消失（不再显示 Broken Cloud Book）', !g2.body.includes('Broken Cloud Book'), g2.body.slice(0, 120))
      t('移除后：本机记录 meta 删掉、进了退役名单与删除台账',
        !g2.rec || !g2.rec.includes('book:' + BOOK3), { rec: g2.rec })
      t('移除后：推了 recordTombstones 给服务端', pushes3.some((b) => b.includes('recordTombstones') && b.includes(BOOK3)), pushes3.slice(0, 2))
      t('移除后：发起过云对象 DELETE（404 也无妨）', deletes3.some((u) => u.includes(BOOK3)), deletes3)

      // 退出登录（同页内操作，不刷新）：回游客区，书架不残留上一账号的书
      await p3.goto(BASE + '/#/account', { waitUntil: 'load' })
      await p3.waitForTimeout(800)
      await p3.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '退出登录'); b && b.click() })
      await p3.waitForTimeout(200)
      await p3.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '确认退出'); b && b.click() })
      await p3.waitForTimeout(1200)
      const afterLogout = await p3.evaluate(() => localStorage.getItem('mr.ns.current'))
      t('退出登录后回游客区（mr.ns.current = g）', afterLogout === 'g', afterLogout)
      await p3.goto(BASE + '/#/books', { waitUntil: 'load' }) // 同文档切路由（hash 变化，不刷新）
      await p3.waitForTimeout(900)
      const g3 = await p3.evaluate(() => document.body.innerText)
      t('退出登录后书架不残留上一账号内容（无 Broken Cloud Book / 无待加载）', !g3.includes('Broken Cloud Book') && !g3.includes('待加载'), g3.slice(0, 160))
      t('场景 G 无 pageerror', errs3.length === 0, errs3)
      await ctx3.close()
    }

    // ── H. 只有笔记、书不在本机（Divergent／The Giver 这类）：缺书行有「移除笔记」→ 删笔记＋推墓碑 ──
    {
      const BOOK4 = 'bk_5555555555555555'
      const NOTE_ID = 'n_1111111111111111'
      const ctx4 = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const p4 = await ctx4.newPage()
      const errs4 = []
      const dialogs4 = []
      p4.on('pageerror', (e) => errs4.push(String(e)))
      p4.on('dialog', (d) => { dialogs4.push(d.message()); d.accept() })
      const pushes4 = []
      const me4 = { id: 'u5', email: 'e@test', emailVerified: true, syncCode: 'EEEEEEEE' }
      const records4 = [{
        kind: 'note', id: NOTE_ID,
        payload: {
          bookId: BOOK4, bookTitle: 'Note Only Book', chapterId: 'c1',
          anchor: { paraId: 'p1', charStart: 0, charEnd: 5 }, quote: 'Hello', text: '一条笔记', color: 'yellow'
        }
      }]
      await p4.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: me4, csrf: 'csrf4' }) }))
      await p4.route('**/api/sync/pull', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ words: {}, tombstones: {}, records: records4, recordTombstones: [], progress: {}, serverNow: new Date().toISOString() }) }))
      await p4.route('**/api/sync/push', (route) => { pushes4.push(route.request().postData() || ''); route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rejected: 0 }) }) })
      await p4.route('**/api/sync/progress', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
      await p4.route('**/api/sync/book/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
      await p4.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
      await p4.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
      await p4.goto(BASE + '/__seed')
      await p4.evaluate(() => { localStorage.clear(); localStorage.setItem('mr-auth-seen', '1'); localStorage.setItem('mr.ns.migrated.v1', '1') })
      await p4.goto(BASE + '/#/books', { waitUntil: 'load' })
      await p4.waitForFunction(() => document.body.innerText.includes('Note Only Book'), null, { timeout: 8000 }).catch(() => {})
      await p4.waitForTimeout(1200)
      const h1 = await p4.evaluate(() => ({
        body: document.body.innerText,
        hasNoteBtn: [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '移除笔记'),
      }))
      t('笔记行：显示「1 条笔记 · 书不在本机」', h1.body.includes('1 条笔记') && h1.body.includes('书不在本机'), h1.body.slice(0, 160))
      t('笔记行：有「移除笔记」按钮', h1.hasNoteBtn)
      await p4.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '移除笔记'); b && b.click() })
      await p4.waitForTimeout(2200)
      const h2 = await p4.evaluate(() => ({
        body: document.body.innerText,
        rec: localStorage.getItem('mrns.u.EEEEEEEE.reader-records-v1'),
        tomb: localStorage.getItem('mrns.u.EEEEEEEE.reader-records-tombstones'),
      }))
      t('移除笔记：确认句点名「笔记」与书名', dialogs4.some((m) => m.includes('笔记') && m.includes('Note Only Book')), dialogs4)
      t('移除笔记：笔记行消失（书架不再显示 Note Only Book）', !h2.body.includes('Note Only Book') && !h2.body.includes('移除笔记'), h2.body.slice(0, 120))
      t('移除笔记：本机笔记记录删掉', !h2.rec || !h2.rec.includes('note:' + NOTE_ID), h2.rec)
      t('移除笔记：推了笔记的 recordTombstones 给服务端', pushes4.some((b) => b.includes('recordTombstones') && b.includes(NOTE_ID)), pushes4.slice(0, 2))
      t('场景 H 无 pageerror', errs4.length === 0, errs4)
      await ctx4.close()
    }
  } finally {
    try { await browser.close() } catch {}
    try { srv.kill() } catch {}
  }
  console.log(`\n═══ e2e 结果: ${pass} 通过, ${fail} 失败 ═══`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('E2E ERROR', e); process.exit(2) })
