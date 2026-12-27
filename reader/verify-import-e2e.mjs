/**
 * verify-import-e2e.mjs · 导入页端到端（Playwright + 系统 Chrome + vite dev）
 *   A. 选文件用**原生覆盖 input**（点虚线框/选择文件即开系统选择器，不靠 JS .click()）：
 *      guest 与登录账号各导两本 + 同一文件再选一次（value 重置后 change 仍触发）
 *   B. 「再导一本」回到选文件页后还能继续选（file input 重建后 ref/点击正常）
 *   C. 失败卡「换个文件试试」真的清掉旧文件、回到选文件页（之前只 resetOutcome，旧文件卡在页上）
 *   D. 已选文件时出现「换一本」原生重选入口
 * 用法：node verify-import-e2e.mjs（不挂 npm test 链：需要本机 Chrome）
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.VI_PORT || 5196)
const BASE = `http://127.0.0.1:${PORT}`
const FIX = (f) => join(HERE, 'test-fixtures', f)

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

async function pickFile(page, file, label = '选择文件') {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }).catch((e) => { throw new Error('filechooser not opened: ' + e.message) }),
    page.getByRole('button', { name: label, exact: true }).first().click(),
  ])
  await chooser.setFiles(file)
  await page.waitForTimeout(400)
}

async function checkAllBoxes(page) {
  const boxes = await page.locator('input[type=checkbox]').all()
  for (const b of boxes) { try { if (!(await b.isChecked())) await b.check({ force: true }) } catch { /* ignore */ } }
}

async function runImport(page, file) {
  await pickFile(page, file)
  const afterPick = await page.evaluate(() => document.body.innerText)
  await checkAllBoxes(page)
  const startBtn = page.getByRole('button', { name: '开始导入' })
  if (await startBtn.isVisible().catch(() => false)) await startBtn.click()
  await page.waitForFunction(() => {
    const t = document.body.innerText
    return t.includes('已加入书架') || t.includes('已在书架里') || t.includes('这个文件没能导入') || t.includes('这些页是扫描图')
  }, null, { timeout: 15000 }).catch(() => {})
  return { afterPick, done: await page.evaluate(() => document.body.innerText) }
}

async function main() {
  const viteBin = join(HERE, 'node_modules', 'vite', 'bin', 'vite.js')
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' })
  await waitServer(BASE + '/', 60000)
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    for (const mode of ['guest', 'account']) {
      console.log(`\n[${mode}]`)
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
      const page = await ctx.newPage()
      const errs = []
      page.on('pageerror', (e) => errs.push(String(e)))
      await page.route('**/api/auth/me', (route) => route.fulfill({
        status: mode === 'account' ? 200 : 401, contentType: 'application/json',
        body: JSON.stringify(mode === 'account' ? { user: { id: 'u9', email: 'i@test', emailVerified: true, syncCode: 'IIIIIIII' }, csrf: 'c' } : { error: 'unauthenticated' }),
      }))
      await page.route('**/api/auth/claim', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }))
      await page.route('**/api/sync/pull', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ words: {}, tombstones: {}, records: [], recordTombstones: [], progress: {}, serverNow: new Date().toISOString() }) }))
      await page.route('**/api/sync/push', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rejected: 0 }) }))
      await page.route('**/api/sync/progress', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
      await page.route('**/api/sync/book/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }))
      await page.route('**/api/gen/**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }))
      await page.route(BASE + '/__seed', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' }))
      await page.goto(BASE + '/__seed')
      await page.evaluate(() => { localStorage.clear(); localStorage.setItem('mr-auth-seen', '1'); localStorage.setItem('mr.ns.migrated.v1', '1') })
      await page.goto(BASE + '/#/import', { waitUntil: 'load' })
      await page.waitForTimeout(800)

      // 选文件控件 = 透明原生 input 铺满虚线框（不靠 JS .click()）
      const cover = await page.evaluate(() => {
        const i = document.querySelector('input.file-cover')
        if (!i) return null
        const r = i.getBoundingClientRect()
        const d = document.querySelector('.drop').getBoundingClientRect()
        return { w: Math.round(r.width), h: Math.round(r.height), covers: r.width >= d.width - 4 && r.height >= d.height - 4, label: i.getAttribute('aria-label') }
      })
      t(`[${mode}] 选文件＝原生 input 铺满虚线框（≥44px 触达）`, !!cover && cover.covers && cover.w >= 44 && cover.h >= 44 && cover.label === '选择文件', cover)

      // Android 选择器不弹（2026-12-27 真机）：input 不绑 accept（扩展名/MIME 组合在安卓系统选择器上会不弹）
      const acceptAttr = await page.evaluate(() => {
        const i = document.querySelector('input.file-cover')
        return i ? { has: i.hasAttribute('accept'), attr: i.getAttribute('accept') } : null
      })
      t(`[${mode}] 选文件 input 不绑 accept（Android 选择器兼容）`, !!acceptAttr && acceptAttr.has === false, acceptAttr)

      // 选择器开了又关掉（cancel 事件）→ 给一句反馈（用来区分「选择器没起来」和「起来了没选文件」）
      await page.evaluate(() => { document.querySelector('input.file-cover').dispatchEvent(new Event('cancel')) })
      await page.waitForTimeout(150)
      const cancelBody = await page.evaluate(() => document.body.innerText)
      t(`[${mode}] 取消选择（cancel）→ 显示「没有选到文件」反馈`, cancelBody.includes('没有选到文件'), cancelBody.slice(0, 160))

      // A. 第一本 sample.txt
      const r1 = await runImport(page, FIX('sample.txt'))
      t(`[${mode}] 第一本 sample.txt 导入完成`, r1.done.includes('已加入书架') || r1.done.includes('已在书架里'), r1.done.slice(0, 120))
      // B. 再导一本
      const again = page.getByRole('button', { name: '再导一本' })
      t(`[${mode}] 完成页有「再导一本」`, await again.isVisible().catch(() => false))
      if (await again.isVisible().catch(() => false)) await again.click()
      await page.waitForTimeout(400)
      t(`[${mode}] 再导一本回到选文件页（有「选择文件」）`, await page.getByRole('button', { name: '选择文件', exact: true }).first().isVisible().catch(() => false), await page.evaluate(() => document.body.innerText.slice(0, 80)))
      // A2. 第二本 sample.epub（再导一本之后还选得了文件）
      const r2 = await runImport(page, FIX('sample.epub'))
      t(`[${mode}] 第二本 sample.epub 导入完成（「再导一本」后还选得了文件）`, r2.done.includes('已加入书架') || r2.done.includes('已在书架里'), { afterPick: r2.afterPick.slice(0, 80), done: r2.done.slice(0, 120) })
      const again2 = page.getByRole('button', { name: '再导一本' })
      if (await again2.isVisible().catch(() => false)) await again2.click()
      await page.waitForTimeout(400)
      // A3. 同一文件再选一次：value 重置后 change 仍触发；同时已选文件时出现「换一本」
      const r3 = await runImport(page, FIX('sample.epub'))
      t(`[${mode}] 同一文件再选一次：change 仍触发（重复书判定）`, r3.afterPick.includes('sample.epub') && r3.afterPick.includes('换一本'), r3.afterPick.slice(0, 120))
      t(`[${mode}] 已选文件时有「换一本」原生重选入口`, await page.getByLabel('换一本文件').count() > 0 || r3.afterPick.includes('换一本'))

      // C. 失败卡「换个文件试试」→ 真清掉旧文件回选文件页
      const again3 = page.getByRole('button', { name: '再导一本' })
      if (await again3.isVisible().catch(() => false)) await again3.click()
      await page.waitForTimeout(400)
      await pickFile(page, FIX('encrypted.epub'))
      await checkAllBoxes(page)
      const sb = page.getByRole('button', { name: '开始导入' })
      if (await sb.isVisible().catch(() => false)) await sb.click()
      await page.waitForFunction(() => document.body.innerText.includes('这个文件没能导入'), null, { timeout: 15000 }).catch(() => {})
      const errCard = await page.evaluate(() => document.body.innerText)
      t(`[${mode}] 加密 epub → 失败卡`, errCard.includes('这个文件没能导入'), errCard.slice(0, 120))
      const retryOther = page.getByRole('button', { name: '换个文件试试' })
      if (await retryOther.isVisible().catch(() => false)) await retryOther.click()
      await page.waitForTimeout(400)
      const afterErrReset = await page.evaluate(() => ({
        body: document.body.innerText,
        cover: !!document.querySelector('input.file-cover'),
      }))
      t(`[${mode}] 「换个文件试试」回选文件页且旧文件已清（file-cover 回来）`, afterErrReset.cover && afterErrReset.body.includes('EPUB、PDF、TXT') && !afterErrReset.body.includes('encrypted.epub'), afterErrReset.body.slice(0, 140))

      t(`[${mode}] 无 pageerror`, errs.length === 0, errs)
      await ctx.close()
    }
  } finally {
    try { await browser.close() } catch {}
    try { srv.kill() } catch {}
  }
  console.log(`\n═══ import e2e 结果: ${pass} 通过, ${fail} 失败 ═══`)
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error('E2E ERROR', e); process.exit(2) })
