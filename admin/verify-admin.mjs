/**
 * 运营后台静态件验证（W-18 / M3）
 * 用法: node admin/verify-admin.mjs
 *
 * 判据（与规格 §六 #3 对齐）：
 *   - 静态件（html/js/css）不得出现 token / Bearer / Authorization；
 *   - 代理只允许三条 GET，白名单之外 404，非 GET 405；
 *   - 代理不把上游响应头（尤其 Set-Cookie）回传浏览器；
 *   - wrangler.toml 不放 token；
 *   - 前端不请求/渲染 message／contact／context。
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')
let pass = 0, fail = 0
const t = (name, cond) => { if (cond) { pass++; console.log('  ok ' + name) } else { fail++; console.log('  FAIL ' + name) } }

const files = ['index.html', 'app.js', 'style.css', 'functions/api/[[path]].js', 'wrangler.toml']
for (const f of files) t('存在 ' + f, existsSync(join(HERE, f)))

const html = read('index.html')
const app = read('app.js')
const css = read('style.css')
const fn = read('functions/api/[[path]].js')
const toml = read('wrangler.toml')
const ignore = read('.assetsignore')

console.log('\n[静态件不得含令牌]')
for (const [name, src] of [['index.html', html], ['app.js', app], ['style.css', css]]) {
  t(name + ' 不含 ADMIN_READ_TOKEN／METRICS_TOKEN／Bearer／Authorization',
    !/ADMIN_READ_TOKEN|METRICS_TOKEN|Bearer\s|Authorization/i.test(src))
}

console.log('\n[代理：白名单 + 只读 + 不回传响应头]')
t('白名单恰好三条', /'admin\/registrations'/.test(fn) && /'admin\/feedback'/.test(fn) && /'admin\/usage'/.test(fn) &&
  (fn.match(/'admin\//g) || []).length === 3)
t('只定义了 onRequestGet（GET）', /export async function onRequestGet/.test(fn))
t('非 GET → 405', /export function onRequest\(\)/.test(fn) && /405/.test(fn) && /Allow: 'GET'/.test(fn))
t('没有 onRequestPost/Put/Patch/Delete', !/onRequest(Post|Put|Patch|Delete)/.test(fn))
t('查询串只透传 days / limit', /QUERY_ALLOW/.test(fn) && /'days', 'limit'/.test(fn))
t('令牌只在服务端注入', /ADMIN_READ_TOKEN/.test(fn) && /Authorization: `Bearer \$\{env\.ADMIN_READ_TOKEN\}`/.test(fn))
t('响应头只重建 Content-Type + no-store（不回传 Set-Cookie）',
  /new Headers\(\)/.test(fn) && !/Set-Cookie/.test(fn) && /Cache-Control', 'no-store'/.test(fn))

console.log('\n[配置与页面]')
t('wrangler.toml 不出现令牌', !/ADMIN_READ_TOKEN|METRICS_TOKEN|Bearer/i.test(toml))
t('wrangler.toml 有 WORKER_ORIGIN', /WORKER_ORIGIN\s*=/.test(toml))
t('assetsignore 排除 functions 与 wrangler.toml', /functions\//.test(ignore) && /wrangler\.toml/.test(ignore))
t('页面引用 app.js 与 style.css', /app\.js/.test(html) && /style\.css/.test(html))
t('前端不请求/渲染 message/contact/context',
  !/"message"|'message'|"contact"|'contact'|"context"|'context'/.test(app))

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
