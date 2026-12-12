/**
 * admin.js 的验证（W-18 / M3 运营后台只读）
 * 用法: node verify-admin.mjs
 *
 * 覆盖：
 *   ① 鉴权：无 token／错 token → 404（不暴露端点）；写方法带对 token → 405
 *   ② 注册日：Asia/Shanghai 日界、排除已删除账号、窗口外不计、缺失日补 0
 *   ③ 反馈：状态计数＋未首响最老 N 条；响应**不含** message/contact/context/user_id/anon_key
 *   ④ 用量：四项固定、缺失补 0、未知计数名忽略
 *   ⑤ 边界：days 1–90、limit 1–100、Cache-Control: no-store
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import {
  handleAdmin, clampDays, clampLimit, shanghaiDay, dayStartMs,
  ROUTE_PREFIX, DEFAULT_DAYS, MAX_DAYS, DEFAULT_LIMIT, MAX_LIMIT, USAGE_NAMES,
} from './src/admin.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const TOKEN = 'admin-read-test-token'
const db = new DatabaseSync(':memory:')
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))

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
  }
}
const env = { DB: d1(db), ADMIN_READ_TOKEN: TOKEN }
const BASE = 'https://my-reader.ferrari11.com'

function req(path, { method = 'GET', token, body } = {}) {
  const headers = {}
  if (token !== undefined) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}
const call = (path, opts) => handleAdmin(req(path, opts), env)

const now = Date.now()
const today = shanghaiDay(now)
const yesterday = shanghaiDay(dayStartMs(today) - 24 * 60 * 60 * 1000)
const old = shanghaiDay(dayStartMs(today) - 20 * 24 * 60 * 60 * 1000)
const todayStart = dayStartMs(today)

// 用户：u1 今天 00:30（上海）→ 计今天；u2 昨天；u3 今天但已删除；u4 20 天前（窗口外）
const insertUser = db.prepare('INSERT INTO users (id,email,password_hash,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?)')
insertUser.run('u1', 'u1@example.test', 'x', todayStart + 30 * 60 * 1000, now, null)
insertUser.run('u2', 'u2@example.test', 'x', todayStart - 2 * 60 * 60 * 1000, now, null)
insertUser.run('u3', 'u3@example.test', 'x', todayStart + 40 * 60 * 1000, now, now)
insertUser.run('u4', 'u4@example.test', 'x', dayStartMs(old) + 60 * 60 * 1000, now, null)

// 反馈：f1 new 未首响（待办）；f2 read 已首响；f3 closed 已首响
const insertFb = db.prepare(`INSERT INTO feedback
  (created_at,user_id,anon_key,category,message,contact,context,status,status_at,first_response_at,read_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
insertFb.run(now - 3 * 3600e3, 'u1', 'anonkey000000001', 'bug', 'SECRET_MESSAGE_1', 'secret@example.test', '{"route":"/reader"}', 'new', null, null, null)
insertFb.run(now - 5 * 3600e3, null, 'anonkey000000002', 'idea', 'SECRET_MESSAGE_2', null, '{}', 'read', now - 2 * 3600e3, now - 2 * 3600e3, now - 2 * 3600e3)
insertFb.run(now - 26 * 3600e3, null, 'anonkey000000003', 'other', 'SECRET_MESSAGE_3', null, '{}', 'closed', now - 10 * 3600e3, now - 10 * 3600e3, now - 9 * 3600e3)

// 用量：今天两项、昨天一项、一个未知名字（必须忽略）
const insertMetric = db.prepare('INSERT INTO metric_counters (day,name,n) VALUES (?,?,?)')
insertMetric.run(today, 'model_calls', 5)
insertMetric.run(today, 'abstain', 1)
insertMetric.run(yesterday, 'cache_hits', 2)
insertMetric.run(today, 'unknown_metric', 99)

console.log('\n[① 鉴权与分发]')
t('非 /api/admin/* 回 null', await call('/api/feedback', { token: TOKEN }) === null)
t('无 token → 404', (await call('/api/admin/registrations')).status === 404)
t('错 token → 404', (await call('/api/admin/registrations', { token: 'nope' })).status === 404)
t('未配 ADMIN_READ_TOKEN → 404', (await handleAdmin(req('/api/admin/registrations', { token: TOKEN }), { DB: env.DB })).status === 404)
t('POST 带对 token → 405', (await call('/api/admin/registrations', { token: TOKEN, method: 'POST', body: {} })).status === 405)
t('未知 admin 路径 → 404', (await call('/api/admin/nope', { token: TOKEN })).status === 404)

console.log('\n[② 注册日（Asia/Shanghai）]')
{
  const r = await call('/api/admin/registrations?days=14', { token: TOKEN })
  const j = await r.json()
  t('200', r.status === 200)
  t('Cache-Control: no-store', r.headers.get('cache-control') === 'no-store')
  t('默认窗口 14 天', j.days.length === 14 && j.window.tz === 'Asia/Shanghai')
  t('最后一天是今天（上海）', j.days[j.days.length - 1].day === today)
  t('今天 00:30 计入今天（不是 UTC 的昨天）', j.days.find(d => d.day === today).n === 1)
  t('昨天 1 人', j.days.find(d => d.day === yesterday).n === 1)
  t('已删除账号不计', j.total === 2)
  t('窗口外不计', !j.days.some(d => d.day === old))
  t('无数据日补 0', j.days.every(d => Number.isInteger(d.n)))
}
t('days 缺失/非法 → 14', clampDays(undefined) === DEFAULT_DAYS && clampDays('x') === DEFAULT_DAYS && clampDays(0) === DEFAULT_DAYS)
t('days 上限 90', clampDays(200) === MAX_DAYS)
{
  const j = await (await call('/api/admin/registrations?days=90', { token: TOKEN })).json()
  t('days=90 返回 90 天', j.days.length === 90)
}

console.log('\n[③ 反馈（最小字段）]')
{
  const r = await call('/api/admin/feedback?limit=20', { token: TOKEN })
  const j = await r.json()
  t('200', r.status === 200)
  t('计数：new/read/closed 各 1', j.counts.new === 1 && j.counts.read === 1 && j.counts.closed === 1)
  t('unread=1（只 f1）；awaiting_first_response=1', j.counts.unread === 1 && j.counts.awaiting_first_response === 1)
  t('待办只回未首响的最老 1 条', j.items.length === 1 && j.items[0].category === 'bug')
  t('条目字段恰好 6 个', eq(Object.keys(j.items[0]), ['id', 'category', 'status', 'created_at', 'read_at', 'first_response_at']))
  const raw = JSON.stringify(j)
  t('响应不含 message/contact/context/user_id/anon_key', !/SECRET_MESSAGE|secret@example|anonkey000|"user_id"|"anon_key"|"message"|"contact"|"context"/.test(raw))
}
t('limit 缺失/非法 → 20；上限 100', clampLimit(undefined) === DEFAULT_LIMIT && clampLimit('x') === DEFAULT_LIMIT && clampLimit(1000) === MAX_LIMIT)

console.log('\n[④ 用量]')
{
  const r = await call('/api/admin/usage?days=14', { token: TOKEN })
  const j = await r.json()
  const todayRow = j.days.find(d => d.day === today)
  const yRow = j.days.find(d => d.day === yesterday)
  t('200 + 14 天', r.status === 200 && j.days.length === 14)
  t('四项固定顺序', eq(Object.keys(todayRow), ['day', ...USAGE_NAMES]))
  t('今天 model_calls=5 / abstain=1 / rate_429=0 / cache_hits=0',
    todayRow.model_calls === 5 && todayRow.abstain === 1 && todayRow.rate_429 === 0 && todayRow.cache_hits === 0)
  t('昨天 cache_hits=2', yRow.cache_hits === 2)
  t('未知计数名被忽略（不出现在响应）', !JSON.stringify(j).includes('unknown_metric'))
  t('无数据日四项补 0', j.days.every(d => USAGE_NAMES.every(n => Number.isInteger(d[n]))))
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
