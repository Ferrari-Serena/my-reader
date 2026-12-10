#!/usr/bin/env node
/**
 * verify-visual.mjs — UI-41 M1a spike
 *
 * 单路由 / 单视口 / light 的视觉回归基线首片：
 *   - 起 vite dev（hash 路由，SPA）；
 *   - playwright 用系统 Chrome（channel:'chrome'，免下浏览器）以 390x844 / light 截图；
 *   - axe 跑 WCAG A/AA，单列 color-contrast；
 *   - 量 button/input/tabbar 的 44x44 触控，内联文本链接豁免。
 *
 * 用法：
 *   node reader/verify-visual.mjs --update   # 写基线 PNG
 *   node reader/verify-visual.mjs --check    # 重新截图 + axe + 44px，ok 且 exit 0
 * 环境：VV_ROUTE（默认 /legal）、VV_PORT（默认 5199）、VV_CHANNEL（默认 chrome）
 *
 * 全量（三档五态明暗）在 M1b 扩；本片只证明 infra 跑通。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODE = process.argv.includes('--update') ? 'update' : 'check';
const ROUTE = process.env.VV_ROUTE || '/legal';
const VIEWPORT = { width: 390, height: 844 };
const PORT = Number(process.env.VV_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const CHANNEL = process.env.VV_CHANNEL || 'chrome';
const outDir = path.join(HERE, 'visual-baselines');
fs.mkdirSync(outDir, { recursive: true });
const slug = (ROUTE.replace(/^\/+/, '').replace(/[^a-z0-9]+/gi, '_') || 'root');
const shotName = `${slug}-${VIEWPORT.width}x${VIEWPORT.height}-light.png`;
const shotPath = path.join(outDir, shotName);

function waitServer(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const req = http.get(url, (r) => { r.resume(); resolve(true); });
      req.on('error', () => {
        if (Date.now() - t0 > timeoutMs) reject(new Error('dev server 未在 ' + timeoutMs + 'ms 内就绪'));
        else setTimeout(tick, 300);
      });
      req.setTimeout(3000, () => { try { req.destroy(); } catch {} });
    };
    tick();
  });
}

async function main() {
  const viteBin = path.join(HERE, 'node_modules', 'vite', 'bin', 'vite.js');
  const srv = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: HERE, stdio: 'ignore' });
  let srvErr = '';
  srv.on('error', (e) => { srvErr += String(e); });

  let ok = false, axeSummary = null, touch = null, pixel = null, screenshot = null, browserUsed = null;
  try {
    await waitServer(BASE + '/', 60000);
    const { chromium } = await import('@playwright/test');
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    const browser = await chromium.launch({ channel: CHANNEL, headless: true });
    browserUsed = CHANNEL + ' (system)';
    const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#' + ROUTE, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(800);
    const buf = await page.screenshot({ fullPage: true, animations: 'disabled' });

    if (MODE === 'update') {
      fs.writeFileSync(shotPath, buf);
      screenshot = shotPath;
    } else {
      screenshot = shotPath;
      if (fs.existsSync(shotPath)) {
        const base = fs.readFileSync(shotPath);
        pixel = Buffer.compare(base, buf) === 0 ? 'identical' : `byte-mismatch(base=${base.length}B,new=${buf.length}B)`;
      } else pixel = 'no-baseline';
      fs.writeFileSync(shotPath.replace(/\.png$/, '.check.png'), buf); // diagnostic
    }

    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
    const contrast = results.violations.filter((v) => v.id === 'color-contrast');
    axeSummary = { violations: results.violations.length, colorContrast: contrast.length, ids: results.violations.map((v) => v.id) };

    touch = await page.evaluate(() => {
      const sel = 'button,[role="button"],input:not([type="hidden"]),select,textarea,[role="tab"],a';
      const fails = [];
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (el.tagName === 'A' && (st.display === 'inline' || el.closest('p'))) continue; // 内联文本链接豁免
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.width < 44 || r.height < 44) fails.push({ tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) });
      }
      return { count: fails.length, failures: fails.slice(0, 50) };
    });

    await browser.close();
    // M1a spike 判据：axe 对比度 = 0 为硬门；44px 触控作为「列明」项（不硬门，交 M1b 收口）。
    ok = MODE === 'update' ? true : (axeSummary.colorContrast === 0);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, mode: MODE, route: ROUTE, error: String((e && e.stack) || e), srvErr }));
    try { srv.kill(); } catch {}
    process.exit(2);
  }
  try { srv.kill(); } catch {}

  const json = { ok, mode: MODE, route: ROUTE, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`, scheme: 'light', browser: browserUsed, screenshot, pixel, axe: axeSummary, touch, touchPass: touch ? touch.count === 0 : null };
  console.log(JSON.stringify(json));
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('VERIFY_VISUAL_ERROR', (e && e.stack) || e); process.exit(2); });
