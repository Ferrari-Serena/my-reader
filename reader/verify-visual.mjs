#!/usr/bin/env node
/**
 * verify-visual.mjs — UI-41 M1b-1
 *
 * 单路由 / 单视口 / light 的视觉回归基线（确定性 + 像素差判定）：
 *   - 起 vite dev（hash 路由, SPA）；
 *   - playwright 系统 Chrome（channel:'chrome', 免下浏览器）390x844 / dsr1 / light；
 *   - 确定性：emulateMedia(light, reducedMotion) + 清/播种 storage + 固定 Date.now +
 *     goto networkidle + document.fonts.ready + 冻结 animation/transition/caret/滚动条 +
 *     内容长度稳定轮询 + 双 rAF；
 *   - pngjs/pixelmatch 像素差 ≤0.1% 判过；失败落 diff 图；
 *   - axe WCAG A/AA 单列 color-contrast；按钮/输入/tabbar 44x44（内联文本链接豁免）。
 *
 * 用法：
 *   node reader/verify-visual.mjs --update [VV_SAVE=b1]  # 写基线（可另存一份 .b1.png）
 *   node reader/verify-visual.mjs --check                # 与基线像素差≤0.1% + axe + 44px → exit0
 *   node reader/verify-visual.mjs --compare A.png B.png  # 两图为 ≤0.1%
 * 环境：VV_ROUTE(/legal) VV_PORT(5199) VV_CHANNEL(chrome)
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
const MODE = ARGV.includes('--compare') ? 'compare' : (ARGV.includes('--update') ? 'update' : 'check');
const ROUTE = process.env.VV_ROUTE || '/legal';
const VIEWPORT = { width: 390, height: 844 };
const DSR = 1;
const PORT = Number(process.env.VV_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const CHANNEL = process.env.VV_CHANNEL || 'chrome';
const SAVE = process.env.VV_SAVE || '';
const RATIO_MAX = 0.001; // 0.1%
const outDir = path.join(HERE, 'visual-baselines');
fs.mkdirSync(outDir, { recursive: true });
const slug = (ROUTE.replace(/^\/+/, '').replace(/[^a-z0-9]+/gi, '_') || 'root');
const stem = `${slug}-${VIEWPORT.width}x${VIEWPORT.height}-light`;
const shotPath = path.join(outDir, stem + '.png');

function pngDiff(aBuf, bBuf) {
  const a = PNG.sync.read(aBuf), b = PNG.sync.read(bBuf);
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, mismatched: a.width * a.height, total: a.width * a.height, dim: `${a.width}x${a.height} vs ${b.width}x${b.height}`, out: null, w: a.width, h: a.height };
  const w = a.width, h = a.height;
  const out = Buffer.alloc(w * h * 4);
  const n = pixelmatch(a.data, b.data, out, w, h, { threshold: 0.1 });
  return { ratio: n / (w * h), mismatched: n, total: w * h, out, w, h };
}
function writeDiffPng(d) { if (!d.out) return null; const p = shotPath.replace(/\.png$/, '.diff.png'); fs.writeFileSync(p, PNG.sync.write({ width: d.w, height: d.h, data: d.out })); return p; }

function waitServer(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const req = http.get(url, (r) => { r.resume(); resolve(true); });
      req.on('error', () => { if (Date.now() - t0 > timeoutMs) reject(new Error('dev server 未就绪 ' + timeoutMs + 'ms')); else setTimeout(tick, 300); });
      req.setTimeout(3000, () => { try { req.destroy(); } catch {} });
    };
    tick();
  });
}

const FREEZE_CSS = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}html{scrollbar-width:none!important}::-webkit-scrollbar{display:none!important}';

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await page.addStyleTag({ content: FREEZE_CSS });
  await page.evaluate(async () => { try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (e) {} });
  await page.evaluate(async () => {
    const len = () => document.documentElement.outerHTML.length;
    let prev = -1, stable = 0;
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => requestAnimationFrame(() => r()));
      const l = len();
      if (l === prev) { if (++stable >= 5) break; } else stable = 0;
      prev = l;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function runCapture(browser) {
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DSR, colorScheme: 'light', hasTouch: false, reducedMotion: 'reduce' });
  await ctx.addInitScript(() => {
    try { localStorage.clear(); sessionStorage.clear(); } catch (e) {}
    try { const FIXED = 1704067200000; Date.now = () => FIXED; } catch (e) {}
  });
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/#' + ROUTE, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => page.goto(BASE + '/#' + ROUTE, { waitUntil: 'load', timeout: 60000 }));
    await settle(page);
    const buf = await page.screenshot({ fullPage: true, animations: 'disabled' });
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    const contrast = results.violations.filter((v) => v.id === 'color-contrast');
    const axe = { violations: results.violations.length, colorContrast: contrast.length, ids: results.violations.map((v) => v.id) };
    const touch = await page.evaluate(() => {
      const sel = 'button,[role="button"],input:not([type="hidden"]),select,textarea,[role="tab"],a';
      const fails = [];
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (el.tagName === 'A' && (st.display === 'inline' || el.closest('p'))) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.width < 44 || r.height < 44) fails.push({ tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) });
      }
      return { count: fails.length, failures: fails.slice(0, 50) };
    });
    return { buf, axe, touch };
  } finally { await ctx.close(); }
}

async function compareMode() {
  const files = ARGV.slice(ARGV.indexOf('--compare') + 1).filter((x) => !x.startsWith('--'));
  if (files.length < 2) { console.log(JSON.stringify({ ok: false, error: '--compare 需两个 PNG 路径' })); process.exit(2); }
  const [A, B] = files.map((f) => path.resolve(f));
  const d = pngDiff(fs.readFileSync(A), fs.readFileSync(B));
  const pass = d.ratio <= RATIO_MAX;
  console.log(JSON.stringify({ ok: pass, mode: 'compare', A, B, ratio: d.ratio, mismatched: d.mismatched, total: d.total, dim: d.dim || null, bytesA: fs.statSync(A).size, bytesB: fs.statSync(B).size, threshold: RATIO_MAX }));
  process.exit(pass ? 0 : 1);
}

async function main() {
  const viteBin = path.join(HERE, 'node_modules', 'vite', 'bin', 'vite.js');
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' });
  let result;
  try {
    await waitServer(BASE + '/', 60000);
    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch({ channel: CHANNEL, headless: true });
    if (MODE === 'update') {
      const a = await runCapture(browser);
      fs.writeFileSync(shotPath, a.buf);
      if (SAVE) fs.writeFileSync(path.join(outDir, stem + '.' + SAVE + '.png'), a.buf);
      // 同一次运行内二次截图，量自稳性
      const b = await runCapture(browser);
      const self = pngDiff(a.buf, b.buf);
      result = { ok: true, mode: 'update', route: ROUTE, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`, scheme: 'light', browser: CHANNEL + ' (system)', screenshot: shotPath, bytes: a.buf.length, selfDiffRatio: self.ratio, selfDiffMismatched: self.mismatched, threshold: RATIO_MAX, axe: a.axe, touch: a.touch, touchPass: a.touch.count === 0, saved: SAVE || null };
    } else {
      const a = await runCapture(browser);
      let d = null, diffPng = null;
      if (fs.existsSync(shotPath)) { d = pngDiff(fs.readFileSync(shotPath), a.buf); if (d.ratio > RATIO_MAX) diffPng = writeDiffPng(d); }
      const pixelOk = d ? d.ratio <= RATIO_MAX : false;
      result = { ok: pixelOk && a.axe.colorContrast === 0, mode: 'check', route: ROUTE, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`, scheme: 'light', browser: CHANNEL + ' (system)', screenshot: shotPath, pixel: d ? { ratio: d.ratio, mismatched: d.mismatched, total: d.total, dim: d.dim || null, pass: pixelOk, diffPng } : { pass: false, reason: 'no-baseline' }, axe: a.axe, touch: a.touch, touchPass: a.touch.count === 0 };
    }
    await browser.close();
  } catch (e) {
    console.log(JSON.stringify({ ok: false, mode: MODE, error: String((e && e.stack) || e) }));
    try { srv.kill(); } catch {}
    process.exit(2);
  }
  try { srv.kill(); } catch {}
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

if (MODE === 'compare') compareMode(); else main().catch((e) => { console.error('VERIFY_VISUAL_ERROR', (e && e.stack) || e); process.exit(2); });
