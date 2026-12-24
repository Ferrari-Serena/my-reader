#!/usr/bin/env node
/**
 * verify-visual.mjs — UI-41 M1b-2a（全部路由默认态 × 3 视口 × 明暗）
 *
 * 复用 M1b-1 的确定性管线（networkidle + fonts.ready + 冻结 animation/transition +
 * 内容稳定轮询 + 固定 Date.now + 清/播种 storage + 固定 viewport/dsr）。pngjs/pixelmatch ≤0.1%。
 *
 * 用法：
 *   node reader/verify-visual.mjs --update                 # 默认单路由 /legal
 *   node reader/verify-visual.mjs --check
 *   node reader/verify-visual.mjs --all --update           # 全路由 × {390x844,360x800,1280x800} × {light,dark}
 *   node reader/verify-visual.mjs --all --check
 *   node reader/verify-visual.mjs --compare A.png B.png
 * 基线命名：visual-baselines/<key>-<w>x<h>-<scheme>.png
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGV = process.argv.slice(2);
const COMPARE = ARGV.includes('--compare');
const ALL = ARGV.includes('--all');
const AUTH = ARGV.includes('--auth');
const MODE = COMPARE ? 'compare' : (ARGV.includes('--update') ? 'update' : 'check');
const PORT = Number(process.env.VV_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const CHANNEL = process.env.VV_CHANNEL || 'chrome';
const RATIO_MAX = 0.001;
const outDir = path.join(HERE, 'visual-baselines');
fs.mkdirSync(outDir, { recursive: true });

const ROUTES = [
  { key: 'books', path: '/books' },
  { key: 'import', path: '/import' },
  { key: 'reader', path: '/reader/bk_00000000000000a1/c1', param: true },
  { key: 'generate', path: '/generate/1', param: true },
  { key: 'vocabulary', path: '/vocabulary' },
  { key: 'flashcards', path: '/flashcards' },
  { key: 'quiz', path: '/quiz' },
  { key: 'feedback', path: '/feedback' },
  { key: 'register', path: '/register' },
  { key: 'account', path: '/account' },
  { key: 'stats', path: '/stats' },
  { key: 'legal', path: '/legal' },
];
const VIEWPORTS = ALL ? [{ width: 390, height: 844 }, { width: 360, height: 800 }, { width: 1280, height: 800 }] : [{ width: 390, height: 844 }];
const SCHEMES = ALL ? ['light', 'dark'] : ['light'];
const AUTH_GAP = new Set(); // reader 夹具已能种进 books+shelf（2026-12-12），纳入登录集
const BOOK_FIXTURE = { bookId: 'bk_00000000000000a1', title: 'Fixture Book', author: 'Dev', chapters: [{ id: 'c1', title: 'Chapter 1', paragraphs: [{ id: 'p1', text: 'The quick brown fox jumps over the lazy dog. Deterministic fixture paragraph one for the visual baseline.' }, { id: 'p2', text: 'Second paragraph of the fixture chapter, with stable text for pixel comparison.' }] }], chapterCount: 1, charCount: 220, addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const SHELF_FIXTURE = { id: BOOK_FIXTURE.bookId, title: BOOK_FIXTURE.title, author: BOOK_FIXTURE.author, coverUrl: '', chapterCount: 1, chapterIds: ['c1'], charCount: BOOK_FIXTURE.charCount, addedAt: BOOK_FIXTURE.addedAt };
const ROUTE_SET = ALL ? (AUTH ? ROUTES.filter((r) => !AUTH_GAP.has(r.key)) : ROUTES) : [{ key: 'legal', path: '/legal' }];

function pngDiff(aBuf, bBuf) {
  const a = PNG.sync.read(aBuf), b = PNG.sync.read(bBuf);
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, mismatched: a.width * a.height, total: a.width * a.height, dim: `${a.width}x${a.height} vs ${b.width}x${b.height}`, out: null, w: a.width, h: a.height };
  const w = a.width, h = a.height; const out = Buffer.alloc(w * h * 4);
  const n = pixelmatch(a.data, b.data, out, w, h, { threshold: 0.1 });
  return { ratio: n / (w * h), mismatched: n, total: w * h, out, w, h };
}
const baselinePath = (r, vp, scheme) => path.join(outDir, `${r.key}-${vp.width}x${vp.height}-${scheme}${AUTH ? '-auth' : ''}.png`);
function writeDiffPng(p, d) { if (!d.out) return null; const f = p.replace(/\.png$/, '.diff.png'); fs.writeFileSync(f, PNG.sync.write({ width: d.w, height: d.h, data: d.out })); return f; }

function waitServer(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { const req = http.get(url, (r) => { r.resume(); resolve(true); }); req.on('error', () => { if (Date.now() - t0 > timeoutMs) reject(new Error('dev server 未就绪')); else setTimeout(tick, 300); }); req.setTimeout(3000, () => { try { req.destroy(); } catch {} }); };
    tick();
  });
}
const FREEZE_CSS = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}html{scrollbar-width:none!important}::-webkit-scrollbar{display:none!important}';

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.addStyleTag({ content: FREEZE_CSS });
  await page.evaluate(async () => { try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (e) {} });
  await page.evaluate(async () => {
    const len = () => document.documentElement.outerHTML.length; let prev = -1, stable = 0;
    for (let i = 0; i < 30; i++) { await new Promise((r) => requestAnimationFrame(() => r())); const l = len(); if (l === prev) { if (++stable >= 4) break; } else stable = 0; prev = l; await new Promise((r) => setTimeout(r, 50)); }
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function capture(browser, r, vp, scheme) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, colorScheme: scheme, hasTouch: false, reducedMotion: 'reduce' });
  await ctx.addInitScript(() => { try { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('mr-auth-seen', '1'); } catch (e) {} try { const F = 1704067200000; Date.now = () => F; } catch (e) {} });
  const page = await ctx.newPage();
  if (AUTH) { await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 'u-dev', email: 'dev@example.test', emailVerified: true }, csrf: 'dev-csrf' }) })); }
  if (AUTH && r.key === 'feedback') { await page.route('**/api/feedback/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ signedIn: true, items: [] }) })); }
  try {
    if (r.key === 'reader') {
      // 登录/未登录都要种：ReaderView 只读 books；shelf 一起写，保证书架与阅读页看同一本。
      // 之前只在 AUTH 下种且只写 books，非登录基线拍到的其实是「书不在本机」错误态。
      await page.goto(BASE + '/', { waitUntil: 'load', timeout: 15000 }).catch(() => {});
      // 等首屏路由重定向结算（/ -> /books）再种，否则它可能在 hash 切到 reader 之后才落地，把页面拽回书架。
      await page.waitForFunction(() => location.hash === '#/books', { timeout: 5000 }).catch(() => {});
      await page.evaluate(({ book, shelf }) => new Promise((res, rej) => {
        const req = indexedDB.open('my-reader-books', 1);
        req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'bookId' }); if (!db.objectStoreNames.contains('shelf')) db.createObjectStore('shelf', { keyPath: 'id' }); };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['books', 'shelf'], 'readwrite');
          tx.objectStore('books').put(book);
          tx.objectStore('shelf').put(shelf);
          tx.oncomplete = () => res(true);
          tx.onerror = () => rej(tx.error);
        };
        req.onerror = () => rej(req.error);
      }), { book: BOOK_FIXTURE, shelf: SHELF_FIXTURE });
    }
    await page.goto(BASE + '/#' + r.path, { waitUntil: 'networkidle', timeout: 15000 }).catch(() => page.goto(BASE + '/#' + r.path, { waitUntil: 'load', timeout: 15000 }));
    await page.waitForFunction((h) => location.hash === h, '#' + r.path, { timeout: 5000 }).catch(() => {});
    await settle(page);
    if (r.key === 'feedback') { await page.waitForFunction(() => !/加载中/.test(document.body.innerText), { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(200); }
    const finalUrl = page.url();
    const buf = await page.screenshot({ fullPage: true, animations: 'disabled' });
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    // axe 的注入偶尔会在快速连续导航后报内部错误（v is not a function / violations undefined）；
    // 同一页面重试一次即可，不把基础设施抖动记成对比度失败。
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze(); break; }
      catch (e) { if (attempt === 1) throw e; await page.waitForTimeout(300); }
    }
    const contrast = res.violations.filter((v) => v.id === 'color-contrast');
    const axe = { violations: res.violations.length, colorContrast: contrast.length, ids: res.violations.map((v) => v.id), contrastNodes: contrast.flatMap((v) => v.nodes.map((n) => ({ target: n.target, html: (n.html || '').slice(0, 120), data: [...(n.any || []), ...(n.all || [])].map((x) => x.data) }))) };
    const touch = await page.evaluate(() => {
      const sel = 'button,[role="button"],input:not([type="hidden"]),select,textarea,[role="tab"],a'; const fails = [];
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const st = getComputedStyle(el); if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (el.tagName === 'A' && (st.display === 'inline' || el.closest('p'))) continue;
        if (el.classList && el.classList.contains('link')) continue; // 文本链接样式（.link）按 §五.3 内联文本链接豁免
        if (el.tagName === 'INPUT' && el.type === 'file') continue;
        let tgt = el;
        if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) { const lab = el.closest('label'); if (lab) tgt = lab; }
        const rr = tgt.getBoundingClientRect(); if (rr.width <= 1 || rr.height <= 1) continue;
        if (rr.width < 44 || rr.height < 44) fails.push({ tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 20), w: Math.round(rr.width), h: Math.round(rr.height), measured: tgt === el ? 'self' : 'label' });
      }
      return { count: fails.length, failures: fails.slice(0, 20) };
    });
    return { buf, finalUrl, redirected: !finalUrl.endsWith('#' + r.path) && !finalUrl.includes('#' + r.path), axe, touch };
  } finally { await ctx.close(); }
}

async function compareMode() {
  const files = ARGV.slice(ARGV.indexOf('--compare') + 1).filter((x) => !x.startsWith('--'));
  if (files.length < 2) { console.log(JSON.stringify({ ok: false, error: '需两 PNG' })); process.exit(2); }
  const d = pngDiff(fs.readFileSync(path.resolve(files[0])), fs.readFileSync(path.resolve(files[1])));
  console.log(JSON.stringify({ ok: d.ratio <= RATIO_MAX, mode: 'compare', ratio: d.ratio, mismatched: d.mismatched, total: d.total, dim: d.dim || null })); process.exit(d.ratio <= RATIO_MAX ? 0 : 1);
}

async function main() {
  // --all 单进程跑到 20+ 组合时，这台 Windows 机器上偶发 Node 段错误（与产品无关）。
  // 父进程按路由分片、每片起一个子进程（各自 6 组合）；子进程用 VV_ONLY 过滤，父进程只汇总退出码。
  if (ALL && !process.env.VV_ONLY) {
    const keys = ROUTES.map((r) => r.key);
    const flags = ['--all', ...(AUTH ? ['--auth'] : []), MODE === 'update' ? '--update' : '--check'];
    let failed = 0;
    for (const key of keys) {
      const rc = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...flags], { stdio: 'inherit', env: { ...process.env, VV_ONLY: key } });
        child.on('exit', (code) => resolve(code === null ? 1 : code));
      });
      if (rc !== 0) failed++;
    }
    console.log(JSON.stringify({ ok: failed === 0, mode: MODE, all: true, auth: AUTH, shards: keys.length, failedShards: failed }));
    process.exit(failed === 0 ? 0 : 1);
  }
  const viteBin = path.join(HERE, 'node_modules', 'vite', 'bin', 'vite.js');
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' });
  let combos = [];
  for (const r of ROUTE_SET) for (const vp of VIEWPORTS) for (const scheme of SCHEMES) combos.push({ r, vp, scheme });
  if (process.env.VV_ONLY) { const f = String(process.env.VV_ONLY); combos = combos.filter((c) => `${c.r.key}-${c.vp.width}x${c.vp.height}-${c.scheme}`.includes(f)); }
  const perCombo = [];
  let allOk = true;
  try {
    await waitServer(BASE + '/', 60000);
    const { chromium } = await import('@playwright/test');
    const launch = () => chromium.launch({ channel: CHANNEL, headless: true });
    let browser = await launch();
    for (const { r, vp, scheme } of combos) {
      const bp = baselinePath(r, vp, scheme);
      const tag = `${r.key}-${vp.width}x${vp.height}-${scheme}`;
      // Chrome 偶发 page crash（长矩阵下尤其明显）；重开 context／browser 再拍一次，不把抖动记成产品红。
      let cap = null, lastErr = null;
      for (let attempt = 0; attempt < 3 && !cap; attempt++) {
        try { cap = await capture(browser, r, vp, scheme); }
        catch (e) {
          lastErr = e;
          const msg = String((e && e.message) || e);
          if (/crash|Target closed|browser has been closed|Protocol error|disconnected/i.test(msg)) {
            try { await browser.close(); } catch {}
            try { browser = await launch(); } catch {}
          }
          if (attempt < 2) await new Promise((res) => setTimeout(res, 300));
        }
      }
      try {
        if (!cap) throw lastErr || new Error('capture failed');
        const rec = { tag, route: r.path, vp: `${vp.width}x${vp.height}`, scheme, bytes: cap.buf.length, redirected: cap.redirected, finalUrl: cap.finalUrl, axe: cap.axe, touch: cap.touch, touchPass: cap.touch.count === 0 };
        if (MODE === 'update') { fs.writeFileSync(bp, cap.buf); rec.ok = true; }
        else {
          if (!fs.existsSync(bp)) { rec.ok = false; rec.pixel = { pass: false, reason: 'no-baseline' }; }
          else { const d = pngDiff(fs.readFileSync(bp), cap.buf); const pass = d.ratio <= RATIO_MAX; if (!pass) rec.diffPng = writeDiffPng(bp, d); rec.pixel = { ratio: d.ratio, mismatched: d.mismatched, total: d.total, dim: d.dim || null, pass }; rec.ok = pass && cap.axe.colorContrast === 0; }
        }
        if (!rec.ok) allOk = false;
        perCombo.push(rec);
        process.stderr.write(`[${MODE}] ${tag} ok=${rec.ok}${rec.axe.colorContrast ? ' contrast=' + rec.axe.colorContrast : ''}${rec.touch.count ? ' touch=' + rec.touch.count : ''}\n`);
      } catch (e) { allOk = false; perCombo.push({ tag, error: String((e && e.message) || e) }); process.stderr.write(`[${MODE}] ${tag} ERROR ${String(e && e.message || e).slice(0, 120)}\n`); }
    }
    try { await browser.close(); } catch {}
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String((e && e.stack) || e), combos: combos.length })); try { srv.kill(); } catch {} process.exit(2);
  }
  try { srv.kill(); } catch {}
  // 汇总
  const touchFails = perCombo.filter((x) => x.touch && x.touch.count > 0).map((x) => ({ tag: x.tag, count: x.touch.count, failures: x.touch.failures }));
  const redirects = perCombo.filter((x) => x.redirected).map((x) => ({ tag: x.tag, finalUrl: x.finalUrl }));
  const errs = perCombo.filter((x) => x.error).map((x) => ({ tag: x.tag, error: x.error }));
  const axeBad = perCombo.filter((x) => x.axe && (x.axe.violations > 0)).map((x) => ({ tag: x.tag, ids: x.axe.ids }));
  const pixelAllOk = perCombo.every((x) => !x.error && (MODE === 'update' ? x.ok : (x.pixel && x.pixel.pass)));
  const pass = MODE === 'update' ? allOk : pixelAllOk;
  const summary = { ok: pass, mode: MODE, all: ALL, auth: AUTH, authGap: [...AUTH_GAP], combos: combos.length, baselinesWritten: MODE === 'update' ? perCombo.filter((x) => x.ok).length : undefined, axeViolationCombos: axeBad.length, colorContrastCombos: perCombo.filter((x) => x.axe && x.axe.colorContrast > 0).length, touchFailCombos: touchFails.length, redirectCombos: redirects.length, errorCombos: errs.length, axeBad, touchFails, redirects, errors: errs, perCombo };
  console.log(JSON.stringify(summary));
  process.exit(pass ? 0 : 1);
}

if (COMPARE) compareMode(); else main().catch((e) => { console.error('VERIFY_VISUAL_ERROR', (e && e.stack) || e); process.exit(2); });
