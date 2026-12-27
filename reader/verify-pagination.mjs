/**
 * 阅读器 v2 P3（方案台账 §8.5.5）—— 分页阅读验证。
 *
 * 两层：
 *   ① 纯逻辑（Node，默认跑）：src/utils/pagination.js —— 阈值定稿 40px／动画 180ms、滑动判定、
 *      拖动夹取、列号/锚点页、总页数、首可见段落下标、页码文本。
 *   ② 接线（源码级）：ReaderView.vue / composables/usePagination.js —— 模板结构、DOM 不变量
 *      （.sentence > .word 保留 data-idx）、跟读自动翻页、翻页入口、无 scrollIntoView 残留。
 *   ③ 可选真实浏览器（`node verify-pagination.mjs --e2e`，Playwright + 系统 Chrome）：
 *      dev server + 种书 → 点词不翻页 / 按钮 / 键盘 / 滑动 / 空白边距 / 跨章 / 位置保存恢复。
 *
 * 用法: node verify-pagination.mjs [--e2e]
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  PAGE_SWIPE_THRESHOLD_PX, PAGE_ANIM_MS, PAGE_DRAG_START_PX, PAGE_CLICK_SUPPRESS_MS,
  PAGE_LONG_PRESS_MS, PAGE_RESIZE_DEBOUNCE_MS, PAGE_FAST_SWIPE_PX, PAGE_FAST_SWIPE_V,
  clampPage, swipeTurnDelta, clampDragOffset, columnOfOffset, pageOfAnchorRect,
  totalPagesOf, firstVisibleParagraphIndex, pageLabelText,
} from './src/utils/pagination.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(__dirname, rel), 'utf8')

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ═══ ① 纯逻辑 ═══════════════════════════════════════════════════════════════
console.log('\n[pagination.js — 纯逻辑（阈值/滑动/列号/页数/首可见段）]')
{
  t('定稿常量：滑动阈值 40px · 动画 180ms · 拖动起点 8px · 吞 click 400ms · 长按 420ms · 重排防抖 150ms',
    PAGE_SWIPE_THRESHOLD_PX === 40 && PAGE_ANIM_MS === 180 && PAGE_DRAG_START_PX === 8 &&
    PAGE_CLICK_SUPPRESS_MS === 400 && PAGE_LONG_PRESS_MS === 420 && PAGE_RESIZE_DEBOUNCE_MS === 150 &&
    PAGE_FAST_SWIPE_PX === 16 && PAGE_FAST_SWIPE_V === 0.35)
  t('clampPage：夹在 [0, pages-1]；pages 至少 1；NaN/负数 → 0',
    clampPage(-3, 5) === 0 && clampPage(9, 5) === 4 && clampPage(2, 5) === 2 &&
    clampPage(0, 0) === 0 && clampPage(NaN, 4) === 0 && clampPage(3, 1) === 0)
  t('swipeTurnDelta：|dx|≥40 → 左滑下一页(+1) / 右滑上一页(-1)；30px 慢滑 → 0 回弹',
    swipeTurnDelta({ dx: -50, dtMs: 500 }) === 1 && swipeTurnDelta({ dx: 50, dtMs: 500 }) === -1 &&
    swipeTurnDelta({ dx: -30, dtMs: 500 }) === 0 && swipeTurnDelta({ dx: 0, dtMs: 100 }) === 0)
  t('swipeTurnDelta：快速轻扫（|dx|>16 且 |vx|>0.35px/ms）不过阈值也翻',
    swipeTurnDelta({ dx: -24, dtMs: 40 }) === 1 && swipeTurnDelta({ dx: 24, dtMs: 40 }) === -1 &&
    swipeTurnDelta({ dx: -24, dtMs: 400 }) === 0)
  t('swipeTurnDelta：阈值可调（th=80 时 60px 慢滑不翻）', swipeTurnDelta({ dx: -60, dtMs: 500, thresholdPx: 80 }) === 0)
  t('clampDragOffset：夹在 ±0.6 页', clampDragOffset(500, 300) === 180 && clampDragOffset(-500, 300) === -180 && clampDragOffset(40, 300) === 40)
  t('columnOfOffset / pageOfAnchorRect：0 页=左边界；偏移 pageW 起为第 2 页',
    columnOfOffset(0, 342) === 0 && columnOfOffset(341, 342) === 0 && columnOfOffset(342, 342) === 1 &&
    columnOfOffset(684, 342) === 2 && pageOfAnchorRect(142, 100, 342) === 0 && pageOfAnchorRect(442, 100, 342) === 1)
  t('totalPagesOf：scrollWidth 与末元素右边界取大；至少 1 页',
    totalPagesOf({ scrollWidth: 1026, lastRightOffset: 1000, pageW: 342 }) === 3 &&
    totalPagesOf({ scrollWidth: 0, lastRightOffset: 500, pageW: 342 }) === 2 &&
    totalPagesOf({ scrollWidth: 0, lastRightOffset: 0, pageW: 342 }) === 1)
  t('firstVisibleParagraphIndex：第一个与可见区（含横向）相交的段落；全不可见 → 最后一段；空 → 0',
    firstVisibleParagraphIndex([{ top: -500, bottom: -10 }, { top: -20, bottom: 300 }, { top: 320, bottom: 600 }], 0, 600) === 1 &&
    firstVisibleParagraphIndex([{ top: -500, bottom: -10 }], 0, 600) === 0 &&
    firstVisibleParagraphIndex([null, { top: 10, bottom: 100 }], 0, 600) === 1 &&
    firstVisibleParagraphIndex([], 0, 600) === 0)
  t('pageLabelText：1-based 显示 3 / 12；越界夹取', pageLabelText(2, 12) === '3 / 12' && pageLabelText(99, 12) === '12 / 12' && pageLabelText(-1, 12) === '1 / 12')
}

// ═══ ② 接线（源码级）═══════════════════════════════════════════════════════
console.log('\n[ReaderView + usePagination — 分页接线与 DOM 不变量]')
{
  const rv = read('src/views/ReaderView.vue')
  const pg = read('src/composables/usePagination.js')
  t('模板：文本模式分页结构（page-viewport / page-clip / page-flow）＋图片书独立分支',
    /class="page-stage"/.test(rv) && rv.includes('ref="pageViewportRef"') && rv.includes('ref="pageClipRef"') &&
    rv.includes('ref="pageFlowRef"') && rv.includes('class="chapter-content page-flow"') &&
    /v-if="isImageBook" class="page-stage image-stage"/.test(rv))
  t('翻页条：‹ 上一页／页码／下一页 ›（page-bar + page-label）', /class="page-bar"/.test(rv) &&
    rv.includes('pageAtStart') && rv.includes('pageAtEnd') && rv.includes('data-page-label') && rv.includes('turnPage(-1)') && rv.includes('turnPage(1)'))
  t('DOM 不变量：段落 textContent 仍 = para.text；.sentence > .word 保留 data-idx / data-para / data-word',
    /v-for="seg in paraSegments\(para\)"[\s\S]{0,400}class="sentence"[\s\S]{0,800}v-for="tok in seg\.tokens"[\s\S]{0,900}:data-word="tok\.word[\s\S]{0,200}:data-para="para\.id"[\s\S]{0,200}:data-idx="tok\.wi"/.test(rv))
  t('句级高亮保留：.sentence[data-seg] + playing-sentence + v1 playing-para 兜底',
    rv.includes(':data-seg="seg.key"') && rv.includes("'playing-sentence': isPlayingSentence(para.id, seg)") &&
    rv.includes("'playing-para': !hasSentenceTimings && para.id === playingParaId"))
  t('跟读自动翻页：followNow 按当前句起点（.sentence[data-seg]）所在页 → pagination.followToElement',
    rv.includes('function followTargetEl()') && rv.includes('querySelector(`.sentence[data-seg="${s.charStart}:${s.charEnd}"]`)') &&
    rv.includes('watch([currentSentenceKey, playingParaId], followNow)') && rv.includes('watch(following, (on) => { if (on) followNow() })'))
  t('手动翻页停跟随（onManualTurn）；起播/段落 ▶/回前台恢复跟随',
    rv.includes('onManualTurn: () => { following.value = false }') && rv.includes('following.value = true') &&
    /following\.value = true\s+audioPlayerRef\.value\?\.playFrom\(s\)/.test(rv))
  t('翻不动 → 跨章（onBoundaryTurn → nextChapter / prevChapter；章首往回翻落最后一页）',
    rv.includes('onBoundaryTurn: (delta) => {') && rv.includes('pendingLastPage = true') &&
    rv.includes('pagination.goTo(pagination.pages.value - 1, { manual: false })'))
  t('阅读位置：保存 currentPosition（段落＋paraChar）；恢复/笔记跳转走 goToParagraphIndex(paraChar) / goToElement',
    rv.includes('return pagination.currentParagraphIndex()') && rv.includes('pagination.currentPosition()') &&
    /pagination\.goToParagraphIndex\(paragraphIndex, \{ manual: false, paraChar \}\)/.test(rv) &&
    rv.includes('pagination.goToElement(el, { manual: false })'))
  t('旧滚动跟随清干净：无 scrollIntoView / beginProgScroll / onFollowScroll',
    !rv.includes('scrollIntoView') && !rv.includes('beginProgScroll') && !rv.includes('onFollowScroll'))
  t('usePagination：手势/键盘/边距点按/长按选字/重排防抖/ResizeObserver/fonts.ready/吞 click',
    pg.includes("vp.addEventListener('pointerdown'") && pg.includes('swipeTurnDelta(') && pg.includes('clampDragOffset(') &&
    pg.includes("e.key === 'ArrowRight'") && pg.includes("e.key === 'PageUp'") &&
    pg.includes('e.clientX < cr.left') && pg.includes('e.clientX > cr.right') &&
    pg.includes('PAGE_LONG_PRESS_MS') && pg.includes('PAGE_CLICK_SUPPRESS_MS') &&
    pg.includes('new ResizeObserver(') && pg.includes('document.fonts.ready') && pg.includes('PAGE_RESIZE_DEBOUNCE_MS'))
  t('CSS：multicol（column-fill:auto）＋translateX＋no-anim＋page-clip overflow hidden',
    rv.includes('column-fill: auto;') && rv.includes('.chapter-content.page-flow') &&
    rv.includes('.chapter-content.page-flow.no-anim') && /\.page-clip \{[^}]*overflow:\s*hidden;/.test(rv))
  t('图片书仍走原样（onTouchStart/onTouchEnd + chapter-switch 在图片分支）',
    rv.includes('v-if="isImageBook"') && rv.includes('@touchstart.passive="onTouchStart"') && rv.includes('class="chapter-switch"'))
}

// ═══ ③ 可选：真实浏览器 E2E（Playwright + 系统 Chrome）══════════════════════
if (process.argv.includes('--e2e')) {
  console.log('\n[E2E — 分页阅读（Playwright · Chrome · 390×844）]')
  const { spawn } = await import('node:child_process')
  const http = await import('node:http')
  const PORT = Number(process.env.VV_PORT || 5201)
  const BASE = `http://127.0.0.1:${PORT}`
  const viteBin = join(__dirname, 'node_modules', 'vite', 'bin', 'vite.js')
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: __dirname, stdio: 'ignore' })
  const waitServer = (url, timeoutMs = 60000) => new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => { const req = http.get(url, (r) => { r.resume(); resolve(true) }); req.on('error', () => { if (Date.now() - t0 > timeoutMs) reject(new Error('dev server 未就绪')); else setTimeout(tick, 300) }); req.setTimeout(3000, () => { try { req.destroy() } catch {} }) }
    tick()
  })
  const BOOK = {
    bookId: 'bk_00000000000000a1', title: 'Fixture Book', author: 'Dev', chapterCount: 2, charCount: 3000,
    addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    chapters: [
      { id: 'c1', title: 'Chapter 1', paragraphs: Array.from({ length: 12 }, (_, i) => ({
        id: 'p' + (i + 1),
        text: `Paragraph ${i + 1}. ` + 'The quick brown fox jumps over the lazy dog near the harbour wall while the morning ferry waits by the pier. '.repeat(2) + `Sentence end ${i + 1}.`,
      })) },
      { id: 'c2', title: 'Chapter 2', paragraphs: [{ id: 'q1', text: 'Second chapter text here. More words to read today. '.repeat(30) }] },
    ],
  }
  const SHELF = { id: BOOK.bookId, title: BOOK.title, author: BOOK.author, coverUrl: '', chapterCount: 2, chapterIds: ['c1', 'c2'], charCount: BOOK.charCount, addedAt: BOOK.addedAt, updatedAt: BOOK.updatedAt }
  let browser = null
  try {
    await waitServer(BASE + '/', 60000)
    const { chromium } = await import('@playwright/test')
    browser = await chromium.launch({ channel: process.env.VV_CHANNEL || 'chrome', headless: true })
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await ctx.addInitScript(() => { try { if (!localStorage.getItem('mr-auth-seen')) { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('mr-auth-seen', '1') } } catch {} })
    const page = await ctx.newPage()
    const errs = []
    page.on('pageerror', (e) => errs.push(String(e)))
    await page.goto(BASE + '/', { waitUntil: 'load' }).catch(() => {})
    await page.waitForFunction(() => location.hash === '#/books', { timeout: 8000 }).catch(() => {})
    await page.evaluate(({ book, shelf }) => new Promise((res, rej) => {
      const req = indexedDB.open('my-reader-books', 1)
      req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'bookId' }); if (!db.objectStoreNames.contains('shelf')) db.createObjectStore('shelf', { keyPath: 'id' }) }
      req.onsuccess = () => { const db = req.result; const tx = db.transaction(['books', 'shelf'], 'readwrite'); tx.objectStore('books').put(book); tx.objectStore('shelf').put(shelf); tx.oncomplete = () => res(true); tx.onerror = () => rej(tx.error) }
      req.onerror = () => rej(req.error)
    }), { book: BOOK, shelf: SHELF })
    await page.goto(BASE + '/#/reader/bk_00000000000000a1/c1', { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {})
    await page.waitForSelector('.page-flow .paragraph', { timeout: 10000 })
    await page.waitForTimeout(400)
    const snap = () => page.evaluate(() => {
      const flow = document.querySelector('.page-flow')
      return {
        label: (document.querySelector('[data-page-label]') || {}).textContent || '',
        tr: flow ? flow.style.transform : '',
        popup: !!document.querySelector('.popup-card'),
        prevDis: document.querySelector('.page-prev') ? document.querySelector('.page-prev').disabled : null,
        nextDis: document.querySelector('.page-next') ? document.querySelector('.page-next').disabled : null,
      }
    })
    const s0 = await snap()
    t('E2E：首屏分页（多页、页码 1 / N、上一页禁用）', /^1 \/ \d+$/.test(s0.label) && Number(s0.label.split('/')[1]) > 1 && s0.prevDis === true)
    // 点词查词不翻页
    await page.locator('.page-flow .word[data-word="quick"]').first().click()
    await page.waitForTimeout(250)
    const s1 = await snap()
    t('E2E：点词 → 弹词卡且不翻页', s1.popup === true && s1.label === s0.label && s1.tr === 'translateX(0px)')
    await page.click('.popup-close').catch(() => {})
    await page.waitForTimeout(200)
    // 按钮 / 键盘
    await page.click('.page-next'); await page.waitForTimeout(300)
    const s2 = await snap()
    t('E2E：底部 › 按钮 → 下一页（transform 平移一页）', s2.label === '2 / ' + s0.label.split('/')[1].trim() && /translateX\(-\d+px\)/.test(s2.tr))
    await page.keyboard.press('ArrowRight'); await page.waitForTimeout(300)
    const s3 = await snap()
    t('E2E：键盘 ArrowRight → 下一页', s3.label === '3 / ' + s0.label.split('/')[1].trim())
    await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(300)
    t('E2E：键盘 ArrowLeft → 上一页', (await snap()).label === '2 / ' + s0.label.split('/')[1].trim())
    // 滑动（鼠标指针同一套 pointer 事件）
    const box = await page.locator('.page-clip').boundingBox()
    const y = box.y + 150
    await page.mouse.move(box.x + box.width - 40, y); await page.mouse.down(); await page.mouse.move(box.x + 90, y, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(450)
    const s4 = await snap()
    t('E2E：左滑 → 下一页（dx < -40px）', s4.label === '3 / ' + s0.label.split('/')[1].trim())
    // 滑动后立刻点词：click 被吞（不弹词卡）
    await page.mouse.move(box.x + box.width - 40, y); await page.mouse.down(); await page.mouse.move(box.x + box.width - 150, y, { steps: 4 }); await page.mouse.up()
    await page.mouse.click(box.x + 120, y)
    await page.waitForTimeout(250)
    t('E2E：滑动后 400ms 内的 click 被吞（不误触查词）', (await snap()).popup === false)
    await page.waitForTimeout(300) // 等 400ms 吞 click 窗口过
    // 空白边距点按（左右 padding）
    const before = await snap()
    await page.mouse.click(box.x - 6, y); await page.waitForTimeout(300)
    const after = await snap()
    t('E2E：左空白边距点按 → 上一页', after.label !== before.label)
    // 章末翻到下一章（一直点 › 直到 hash 换到 c2）
    for (let i = 0; i < 8; i++) {
      if ((await page.evaluate(() => location.hash)).includes('/c2')) break
      const dis = (await snap()).nextDis
      if (dis) break
      await page.click('.page-next'); await page.waitForTimeout(250)
    }
    t('E2E：章末点下一页 → 跨到下一章（hash 换章、页码回 1 / N）',
      (await page.evaluate(() => location.hash)).includes('/c2') && /^1 \/ \d+$/.test((await snap()).label))
    // 阅读位置保存/恢复
    await page.goto(BASE + '/#/reader/bk_00000000000000a1/c1', { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {})
    await page.waitForSelector('.page-flow .paragraph', { timeout: 10000 }); await page.waitForTimeout(400)
    await page.click('.page-next'); await page.waitForTimeout(300)
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    const saved = await page.evaluate(() => localStorage.getItem('reader-reading-pos:bk_00000000000000a1'))
    t('E2E：pagehide 保存阅读位置（chapterId + paragraphIndex + paraChar）', !!saved && JSON.parse(saved).chapterId === 'c1' && typeof JSON.parse(saved).paragraphIndex === 'number' && typeof JSON.parse(saved).paraChar === 'number')
    // 真正「重开」：先离开站点再进无章节参数入口（挂载新 ReaderView → 读存档恢复）
    await page.goto('about:blank')
    await page.goto(BASE + '/#/reader/bk_00000000000000a1', { waitUntil: 'networkidle', timeout: 20000 }).catch(() => {})
    await page.waitForSelector('.page-flow .paragraph', { timeout: 10000 }); await page.waitForTimeout(900)
    t('E2E：重开（无章节参数）→ 恢复到保存位置所在页（不是第 1 页）',
      (await snap()).label.startsWith('2 /') && (await page.evaluate(() => location.hash)).includes('/c1'))
    // 无横向溢出、无 pageerror
    t('E2E：无横向溢出、无 pageerror', (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)) && errs.length === 0)
  } catch (e) {
    console.log('  E2E ERROR:', String((e && e.stack) || e))
    fail++
  } finally {
    try { if (browser) await browser.close() } catch {}
    try { srv.kill() } catch {}
  }
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
