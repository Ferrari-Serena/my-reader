/**
 * audiogen.js 的验证（第 17 步 · 块 C「任务表与合成端点」，设计定案 D24）
 * 用法: node verify-audiogen.mjs
 *
 * 六层：
 *   ① 形状与常量 —— 路由前缀 / 两条 cron 不同 / 各阈值 / 切块必落段落上 / 索引合并 / UTC 日
 *   ② MPEG 帧扫描 —— 合成 V2L3 帧序列（含 ID3v2 ＋ Xing 帧），验剥头、帧数、时长（576 样本 = 24 ms）
 *   ③ 会话闸 —— 无会话 401 / 账号未认领 403 / **URL 带 code 400**（顺序：未登录带码仍 401）
 *   ④ 提交端点 —— 404 无书体 / 400 形态 / skip（未知章·超章长）/ 幂等 / 配额双闸 403 / 失败重提
 *   ⑤ cron 巡检端到端 —— 假 DeepInfra ＋ 假 R2 ＋ 真 SQLite：跑完 → mp3/timings/index 落 R2、
 *      任务 done、索引翻转、GET 状态复读得到进度与剩余额度（关页再回来进度仍在，D21-g）
 *   ⑥ 失败 / 重试 / 僵尸回收 —— DeepInfra 5xx → 回 pending；第 3 次 → failed；
 *      心跳超 5 分钟 → 回 pending（额度未尽）／→ failed（额度用尽）
 *   ⑦ 清空后重提（D25-f）—— `purgeBookTasks` 把 done／failed 作废成 purged（行不删）；
 *      重提走 SQL_TASK_REPURGE（created_at 重置到今天 ⇒ 配额照记）；有在跑 → 拒绝（含竞态）
 *
 * ⚠️ 手工注入故障自检（照 §12.4 / 本块 §7）：把 audiogen.js 的 `sessionTenant` 闸拆掉
 *   （直接放行）→ 本文件必须变红 → 还原 → 记 SHA256 逐字节一致 → 再全绿。那一步不在文件里
 *   （改的是源码），跑法与结果记在项目日志。
 */

import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  handleAudioGen, handleAudioPromote, handleAudioCampaignAdmin, handleAudioQuota, campaignQuotaState, runAudioGenTick, synthesizeChapter, chunkBlocks, chapterOfBook, chapterCharCount,
  mapParagraphStarts, mapSentenceTimings,
  frameSize, locateFrames, scanFrames, stripBlock, mergeAudioIndex, dayStart,
  ROUTE_PREFIX, TICK_CRON, PURGE_CRON, BLOCK_CHARS, MAX_CHAPTER_CHARS, MAX_CHAPTER_BYTES,
  DAILY_CHAPTERS, DAILY_CHARS, MAX_ATTEMPTS, STALE_MS, K_PER_TICK, CHAPTER_ID_RE,
  purgeBookTasks, isPendingStatus, TASK_PURGED, SQL_PURGE_BOOK_TASKS, SQL_TASK_REPURGE, SQL_TASK_HEAL_DONE, quotaLeft,
  campaignMonth, campaignQuotaLeft, campaignQuotaUsed, SQL_CAMPAIGN_FOR_BOOK, SQL_CAMPAIGN_INSERT, SQL_CAMPAIGN_CANCEL,
  SQL_CAMPAIGN_BLOCK, SQL_TASK_PROMOTE, SQL_CAMPAIGN_PROMOTE_SET, SQL_CAMPAIGN_SET_CHAPTERS,
} from './src/audiogen.js'
import {
  audioObjectKey, INDEX_FILE, handleBookAudio,
  PROMOTE_ROUTE, PROMOTE_MAX_CHAPTERS, PROMOTE_MAX_FILE_BYTES,
  stagingPrefixFor, promoteFileFor, resolvePromotePath, checksumHex,
} from './src/bookaudio.js'
import { bookObjectKey } from './src/booksync.js'
import { tokenHash } from './src/auth.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** 取一行；行不存在回 {} —— 状态不对要报 FAIL，不能让断言把测试崩掉 */
const one = (db, sql, ...args) => db.prepare(sql).get(...args) || {}

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
const CAMPAIGN_SCHEMA = readFileSync(new URL('./migrations/0012_audio_campaigns.sql', import.meta.url), 'utf8')
  + '\n' + readFileSync(new URL('./migrations/0013_audio_campaign_chapters.sql', import.meta.url), 'utf8')
const BASE = 'https://my-reader.ferrari11.com'
const NOW = Date.now()

const CODE_A = 'ABCD2345', CODE_B = 'WXYZ6789'
const USER_A = 'u_audiogen_a', USER_B = 'u_audiogen_b'
const TOKEN_A = 'tok-audiogen-a', TOKEN_B = 'tok-audiogen-b'
const BID = 'bk_a1b2c3d4e5f60718'

// ── 适配器：真 SQLite 冒充 D1、Map 冒充 R2 ───────────────────────────────────

function d1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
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

function r2(pageLimit = 1000) {
  const store = new Map()
  const toBytes = (value) => {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
    return new TextEncoder().encode(String(value))
  }
  const sha256buf = (u8) => {
    const h = createHash('sha256').update(u8).digest()
    return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength)
  }
  return {
    keys() { return [...store.keys()] },
    raw(key) { return store.get(key) },
    async put(key, value, opts = {}) {
      const bytes = toBytes(value)
      const httpMetadata = opts && opts.httpMetadata ? { ...opts.httpMetadata } : undefined
      store.set(key, { bytes, checksums: { sha256: sha256buf(bytes) }, httpMetadata })
      return { key, size: bytes.length }
    },
    async get(key) {
      const e = store.get(key)
      if (!e) return null
      return {
        key, size: e.bytes.length,
        httpMetadata: e.httpMetadata,
        checksums: e.checksums ? { sha256: e.checksums.sha256.slice(0) } : undefined,
        text: async () => new TextDecoder().decode(e.bytes),
        arrayBuffer: async () => e.bytes.slice().buffer,
        body: new Response(e.bytes).body,
      }
    },
    async head(key) {
      const e = store.get(key)
      return e ? {
        key, size: e.bytes.length,
        httpMetadata: e.httpMetadata,
        checksums: e.checksums ? { sha256: e.checksums.sha256.slice(0) } : undefined,
      } : null
    },
    async delete(keyOrKeys) { for (const k of (Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys])) store.delete(k) },
    async list(opts = {}) {
      const prefix = opts.prefix || ''
      const all = [...store.keys()].filter(k => k.startsWith(prefix)).sort()
      const start = opts.cursor ? Number(opts.cursor) : 0
      const end = Math.min(start + pageLimit, all.length)
      const objects = all.slice(start, end).map(k => ({ key: k, size: store.get(k).bytes.length }))
      const truncated = end < all.length
      return { objects, truncated, ...(truncated ? { cursor: String(end) } : {}) }
    },
  }
}

/**
 * 模拟「另一个 invocation 抢在我们前面认领」：第一次 `status='running'` 的 UPDATE 先被别人跑掉，
 * 我们的那次必然 changes=0。用来咬住「认领看 changes」这条 —— 不看它就会双跑同一章。
 */
function racingD1(db) {
  let raced = false
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
      let args = []
      const api = {
        bind(...a) { args = a; return api },
        async run() {
          // 只咬「认领」那条 —— `SQL_RECYCLE_RETRY` 的 WHERE 里也有 status='running'，别误伤
          if (!raced && sql.indexOf('attempts = attempts + 1') >= 0) {
            raced = true
            stmt.run(...args)                      // 竞争者的认领：真领到了
            const mine = stmt.run(...args)         // 我们的认领：守卫不中 → changes=0
            return { meta: { changes: mine.changes } }
          }
          const r = stmt.run(...args)
          return { meta: { changes: r.changes } }
        },
        async first() { const row = stmt.get(...args); return row === undefined ? null : row },
        async all() { return { results: stmt.all(...args) } },
      }
      return api
    },
  }
}

/** 一章两段的小书体（BYO 形状：chapters[].paragraphs[].{id,text}） */
function sampleBook(paras) {
  const list = Array.isArray(paras) ? paras : ['Hello there', 'Second one']
  return {
    bookId: BID, title: 'T', author: 'A', chapterCount: 1,
    charCount: list.reduce((a, t) => a + t.length, 0),
    chapters: [{
      id: 'ch-01', title: 'Chapter 1',
      paragraphs: list.map((text, i) => ({ id: 'p-01-00' + (i + 1), text })),
    }],
  }
}

/** 一个装好账号 / 会话 / 书体的环境 */
async function newEnv({ withBook = true, ...overrides } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  const insU = `INSERT INTO users (id, email, password_hash, created_at, updated_at, email_verified_at, sync_code, deleted_at)
      VALUES (?, ?, 'x', ?, ?, ?, ?, NULL)`
  db.prepare(insU).run(USER_A, 'a@audiogen.test', NOW, NOW, NOW, CODE_A)
  db.prepare(insU).run(USER_B, 'b@audiogen.test', NOW, NOW, NOW, CODE_B)
  db.prepare(insU).run('u_nocode', 'c@audiogen.test', NOW, NOW, NOW, null)
  const insS = `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)`
  db.prepare(insS).run(await tokenHash(TOKEN_A), USER_A, NOW, NOW, NOW + 86400000)
  db.prepare(insS).run(await tokenHash(TOKEN_B), USER_B, NOW, NOW, NOW + 86400000)
  db.prepare(insS).run(await tokenHash('tok-nocode'), 'u_nocode', NOW, NOW, NOW + 86400000)

  const bucket = r2()
  if (withBook) await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(sampleBook()))
  const env = { DB: d1(db), AUDIO: bucket, DEEPINFRA_API_KEY: 'test-key' }
  Object.assign(env, overrides)
  return { db, env, bucket }
}

function req(method, path, opts = {}) {
  const headers = { ...(opts.headers || {}) }
  if (opts.cookie) headers.Cookie = `mr_session=${opts.cookie}`
  if (opts.body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json'
  return new Request(BASE + path, {
    method, headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  })
}
const genPath = (id) => `${ROUTE_PREFIX}book/${id}`

// ── 合成一个合法 MPEG2 LSF Layer III 帧序列（64 kbps @ 24 kHz ⇒ 每帧 192 B）──

const FRAME = 192
const P1 = 'Hello there'
const P2 = 'Second one'
const WORDS = [
  { start: 0, end: 0.5, text: 'Hello' },
  { start: 0.5, end: 0.8, text: 'there' },
  { start: 0.8, end: 1.0, text: 'Second' },
  { start: 1.0, end: 1.2, text: 'one' },
]

function makeMp3(nFrames, { id3 = true, xing = false } = {}) {
  const out = []
  if (id3) out.push(0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0) // 'ID3' + ver + flags + size 0
  for (let f = 0; f < nFrames; f++) {
    const fr = new Uint8Array(FRAME)
    fr[0] = 0xff; fr[1] = 0xf2; fr[2] = 0x84; fr[3] = 0x00
    if (xing && f === 0) { fr[4] = 0x58; fr[5] = 0x69; fr[6] = 0x6e; fr[7] = 0x67 } // 'Xing'
    out.push(...fr)
  }
  return new Uint8Array(out)
}

/** 假 DeepInfra：可注入 5xx / 网络异常；记下每次调用的字符数与参数 */
function fakeDI(opts = {}) {
  const calls = []
  const frames = opts.frames === undefined ? 5 : opts.frames
  const bytes = makeMp3(frames)
  const b64 = Buffer.from(bytes).toString('base64')
  const words = opts.words === undefined ? WORDS : opts.words
  return {
    calls, bytes,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, chars: body.text.length, voice: body.preset_voice[0], format: body.output_format, ts: body.return_timestamps })
      if (opts.throw) throw new Error('network down')
      if (opts.failStatus) return { ok: false, status: opts.failStatus, json: async () => ({ detail: 'boom' }) }
      if (opts.noAudio) return { ok: true, status: 200, json: async () => ({ words }) }
      return {
        ok: true, status: 200,
        json: async () => ({ audio: 'data:audio/mpeg;base64,' + b64, words, inference_status: { cost: 1e-6, runtime_ms: 10 } }),
      }
    },
  }
}

// ═══ ① 形状与常量 ════════════════════════════════════════════════════════════

console.log('\n[audiogen — 形状与常量]')
t('路由前缀 /api/gen/，不含 code', ROUTE_PREFIX === '/api/gen/' && !ROUTE_PREFIX.includes('code'))
t('两条 cron 各就各位（合成 ≠ 注销真删）', TICK_CRON === '* * * * *' && PURGE_CRON === '17 3 * * *')
t('前缀不吃别的路由', !'/api/book/x'.startsWith(ROUTE_PREFIX) && !'/api/audio/x/y'.startsWith(ROUTE_PREFIX))
t('阈值常量：9,000 块 / 40,000 章长 / 32 MiB 产物 / 5 章 ＋ 80,000 字符 / 3 次重试 / 5 分钟判死 / K=3',
  BLOCK_CHARS === 9000 && MAX_CHAPTER_CHARS === 40000 && MAX_CHAPTER_BYTES === 32 * 1024 * 1024
  && DAILY_CHAPTERS === 5 && DAILY_CHARS === 80000 && MAX_ATTEMPTS === 3
  && STALE_MS === 5 * 60 * 1000 && K_PER_TICK === 3)
t('dayStart 归到 UTC 0 点', dayStart(Date.UTC(2026, 9, 8, 23, 59, 59)) === Date.UTC(2026, 9, 8))

t('切块：块边界只落段落上、块文本 = 段落按 \\n\\n 拼、每块 ≤9,000',
  (() => {
    const paras = ['x'.repeat(5000), 'y'.repeat(5000), 'z'.repeat(10)]
    const bl = chunkBlocks(paras)
    return bl.length === 2 && bl[0].from === 0 && bl[0].to === 1
      && bl[1].from === 1 && bl[1].to === 3 && bl[1].text === paras[1] + '\n\n' + paras[2]
      && bl.every(b => b.chars <= BLOCK_CHARS)
  })())
t('切块：单段自己超 9,000 也单独成块（仍不在段内切）',
  (() => { const bl = chunkBlocks(['q'.repeat(9500)]); return bl.length === 1 && bl[0].to === 1 && bl[0].chars === 9500 })())
t('切块：空数组 → 0 块', chunkBlocks([]).length === 0)

t('chapterOfBook 取到正文 / 段落 id / 标题', (() => {
  const ch = chapterOfBook({ chapters: [{ id: 'ch-01', title: 'Chapter 1', paragraphs: [{ id: 'p-01-001', text: P1 }, { id: 'p-01-002', text: P2 }] }] }, 'ch-01')
  return ch && ch.paras.length === 2 && ch.paras[0] === P1 && ch.paraIds[1] === 'p-01-002' && ch.title === 'Chapter 1'
})())
t('chapterOfBook 找不到 → null', chapterOfBook({ chapters: [] }, 'ch-99') === null)
t('chapterCharCount = 段落长度和（不含段间换行）', chapterCharCount({ paras: ['abc', 'de'] }) === 5)
t('mergeAudioIndex：追加去重 ＋ 从 missing 摘掉', eq(
  mergeAudioIndex({ book: BID, withAudio: ['ch-01'], missing: { 'ch-02': 'unrecorded' } }, 'ch-02', BID),
  { book: BID, withAudio: ['ch-01', 'ch-02'], missing: {} }))

// ═══ ①b 句级时标（timings v2 · 词级时标对齐；§8.4.2）═══════════════════════════

console.log('\n[audiogen — 句级时标（timings v2：词级时标 → sentences）]')
{
  const { splitSentenceSpans: readerSplit } = await import('../reader/src/utils/sentences.js')
  const { splitSentenceSpans: workerSplit } = await import('./src/sentences.js')
  const parity = [
    'Hello there. How are you?',
    'Mr. Smith went home. He slept.',
    'It costs 3.14 dollars! Really?',
    'The U.S. economy grew. Then it fell.',
    'She said "Stop." Then she left.',
    '第一句。第二句！',
    'No ending punctuation',
    '',
  ]
  t('worker/reader splitSentenceSpans 同源对照（缩写／小数／点分／引号／中文／无标点／空）',
    parity.every(s => eq(workerSplit(s), readerSplit(s))))

  // 2 段 3 句：段 1 两句、段 2 一句；词表故意带纯标点 token 与跨句
  const paras = ['Hello there. How are you?', 'Second one!']
  const words = [
    { start: 0, end: 0.5, text: 'Hello' },
    { start: 0.5, end: 0.8, text: 'there' },
    { start: 0.8, end: 0.85, text: '.' },
    { start: 0.9, end: 1.0, text: 'How' },
    { start: 1.0, end: 1.2, text: 'are' },
    { start: 1.2, end: 1.4, text: 'you' },
    { start: 1.5, end: 1.8, text: 'Second' },
    { start: 1.8, end: 2.0, text: 'one' },
  ]
  const { sentences, report } = mapSentenceTimings(paras, words, 'ch-01', ['p-01-001', 'p-01-002'])
  t('mapSentenceTimings：2 段 → 3 句（段 1 两句 + 段 2 一句）', sentences.length === 3)
  t('每句带 paraId + charStart/charEnd（原文偏移，段落内）',
    sentences.every(s => typeof s.paraId === 'string' && s.charEnd > s.charStart) &&
    sentences[0].paraId === 'p-01-001' && sentences[2].paraId === 'p-01-002')
  t('charStart/charEnd = splitSentenceSpans 的原文偏移（首句 0–12，次句 13–25，段 2 句 0–11）',
    sentences[0].charStart === 0 && sentences[0].charEnd === 12 &&
    sentences[1].charStart === 13 && sentences[1].charEnd === 25 &&
    sentences[2].charStart === 0 && sentences[2].charEnd === 11)
  t('句 start/end = 首/末被消耗模型词的 start/end（句 1: 0–0.8；句 2: 0.9–1.4；句 3: 1.5–2.0）',
    sentences[0].start === 0 && sentences[0].end === 0.8 &&
    sentences[1].start === 0.9 && sentences[1].end === 1.4 &&
    sentences[2].start === 1.5 && sentences[2].end === 2.0)
  t('句区间单调不重叠（start/end 升序；prev.end ≤ next.start）',
    sentences.every((s, i) => i === 0 || (s.start >= sentences[i - 1].end && s.end >= s.start)))
  t('段落起点不受影响（mapParagraphStarts 与旧口径一致：p1=0、p2=1.5）',
    eq(mapParagraphStarts(paras, words, 'ch-01', ['p-01-001', 'p-01-002']).paragraphs,
      { 'p-01-001': 0, 'p-01-002': 1.5 }))
  t('对齐报告保留（contentWords 7、无 miss）', report.contentWords === 7 && report.misses === 0)
  t('空段/纯空白 → 无句级时标、不崩',
    eq(mapSentenceTimings(['   '], words, 'ch-01', ['p-01-001']).sentences, []) &&
    eq(mapParagraphStarts([], [], 'ch-01', []).paragraphs, {}))
}

// ═══ ② MPEG 帧扫描 ═══════════════════════════════════════════════════════════

console.log('\n[audiogen — MPEG 帧扫描与剥头]')
{
  const bytes = makeMp3(5)
  t('帧长 = 192 B（72 × 64 kbps ÷ 24 kHz，无 padding）', frameSize(bytes, 10) === FRAME)
  t('ID3v2 之后的第一个帧头被认出来（start=10）', (() => { const l = locateFrames(bytes); return l && l.start === 10 && l.headBytes === 10 })())
  t('扫出 5 帧、无 resync、尾部无剩余字节', (() => { const s = scanFrames(bytes, 10); return s.frames === 5 && s.resync === 0 && s.end === bytes.length && s.sr === 24000 })())
  t('剥头后时长按帧数算：5 × 576 ÷ 24,000 = 120 ms', (() => { const st = stripBlock(bytes); return !st.error && st.frames === 5 && st.ms === 120 && st.headBytes === 10 && st.restBytes === 0 })())
  t('Xing 信息帧也被跳过（6 帧里 5 帧是音频，headBytes = 10 + 192）',
    (() => { const st = stripBlock(makeMp3(6, { xing: true })); return st.frames === 5 && st.ms === 120 && st.headBytes === 202 })())
  t('没有帧头的垃圾字节 → no mp3 frames',
    (() => { const st = stripBlock(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])) ; return st.error === 'no mp3 frames' })())
}

// ═══ ③ 会话闸 ════════════════════════════════════════════════════════════════

console.log('\n[audiogen — 会话闸（边界＝账号）]')
{
  const { env } = await newEnv()
  t('GET 状态 无会话 → 401', (await handleAudioGen(req('GET', genPath(BID)), env)).status === 401)
  t('POST 提交 无会话 → 401', (await handleAudioGen(req('POST', genPath(BID), { body: '{"chapters":["ch-01"]}' }), env)).status === 401)
  t('伪造 cookie → 401', (await handleAudioGen(req('GET', genPath(BID), { cookie: 'nope' }), env)).status === 401)
  t('账号还没认领主码 → 403', (await handleAudioGen(req('GET', genPath(BID), { cookie: 'tok-nocode' }), env)).status === 403)
  t('URL 带 ?code= → 400（租户只由会话反推）',
    (await handleAudioGen(req('GET', `${genPath(BID)}?code=${CODE_A}`, { cookie: TOKEN_A }), env)).status === 400)
  t('闸先于形状判定：未登录带码仍 401（不泄路径形状）',
    (await handleAudioGen(req('GET', `${genPath(BID)}?code=${CODE_A}`), env)).status === 401)
  t('有会话但 bookId 形状不对 → 400',
    (await handleAudioGen(req('GET', `${ROUTE_PREFIX}book/not-an-id`, { cookie: TOKEN_A }), env)).status === 400)
  t('路径不是 book/<id> → 400',
    (await handleAudioGen(req('GET', `${ROUTE_PREFIX}nope/x`, { cookie: TOKEN_A }), env)).status === 400)
  t('别的路由一律 null（继续 fallthrough）', (await handleAudioGen(req('GET', '/api/book/x/audio-index.json'), env)) === null)
  t('非 GET/POST 一律 null', (await handleAudioGen(req('DELETE', genPath(BID)), env)) === null)
}

// ═══ ④ 提交端点 ══════════════════════════════════════════════════════════════

/** 多章书体：nChapters 章、每章 charsEach 个字符 */
function bookWithChars(nChapters, charsEach, bookId = BID) {
  const chapters = []
  for (let i = 1; i <= nChapters; i++) {
    const nn = String(i).padStart(2, '0')
    chapters.push({ id: 'ch-' + nn, title: 'C' + i, paragraphs: [{ id: 'p-' + nn + '-001', text: 'w'.repeat(charsEach) }] })
  }
  return { bookId, title: 'T', author: 'A', chapterCount: nChapters, chapters }
}
const CHAR_ONE = P1.length + P2.length // sampleBook 一章的字数

console.log('\n[audiogen — 提交端点]')
{
  const { env, db, bucket } = await newEnv()
  const post = (chapters, cookie = TOKEN_A, id = genPath(BID)) =>
    handleAudioGen(req('POST', id, { cookie, body: JSON.stringify({ chapters }) }), env)

  t('别的账号没有这本（键按会话反推）→ 404', (await post(['ch-01'], TOKEN_B)).status === 404)
  t('坏 JSON → 400',
    (await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: '{oops' }), env)).status === 400)
  t('chapters 缺失 / 空 / 非数组 → 400',
    (await post(undefined)).status === 400 && (await post([])).status === 400 && (await post('ch-01')).status === 400)
  t('章 id 形状不对 → 400', (await post(['p-01-001'])).status === 400)
  t('一次提交超过 5 章 → 400（配额是 5 章/天，别一次就撞满）', (await post(['ch-01', 'ch-02', 'ch-03', 'ch-04', 'ch-05', 'ch-06'])).status === 400)

  const r1 = await post(['ch-01']); const b1 = await r1.json()
  t('提交成功：queued 1 章 ＋ 回报剩余额度（5-1 章 / 80,000-21 字符）',
    r1.status === 200 && b1.queued.length === 1 && b1.queued[0].chapterId === 'ch-01'
    && b1.quota.chaptersLeft === 4 && b1.quota.charsLeft === DAILY_CHARS - CHAR_ONE)
  t('任务表落了 1 行：pending、attemps=0、char_count 记下字数、标题来自书体',
    (() => {
      const row = one(db, 'SELECT status, attempts, char_count, title FROM audio_tasks WHERE code=? AND chapter_id=?', CODE_A, 'ch-01')
      return row.status === 'pending' && row.attempts === 0 && row.char_count === CHAR_ONE && row.title === 'Chapter 1'
    })())

  const r2 = await post(['ch-01']); const b2 = await r2.json()
  t('重复提交同一章 → already-queued（幂等、不重复计费）',
    r2.status === 200 && b2.queued.length === 0 && eq(b2.skipped.map(s => s.reason), ['already-queued']))
  t('表里仍然只有 1 行 —— 幂等的地基是主键，不是应用层判断',
    db.prepare('SELECT COUNT(*) AS n FROM audio_tasks').get().n === 1)

  const r3 = await post(['ch-99']); const b3 = await r3.json()
  t('书里没有这一章 → skipped unknown-chapter（不是错误）',
    r3.status === 200 && eq(b3.skipped, [{ chapterId: 'ch-99', reason: 'unknown-chapter' }]))

  const BID2 = 'bk_0011223344556677'
  await bucket.put(bookObjectKey(CODE_A, BID2), JSON.stringify(bookWithChars(1, 45000, BID2)))
  const r4 = await post(['ch-01'], TOKEN_A, genPath(BID2)); const b4 = await r4.json()
  t('单章超 40,000 字符 → skipped chapter-too-long（明确停 ＋ 可读原因，不排队）',
    r4.status === 200 && b4.skipped[0].reason === 'chapter-too-long' && b4.skipped[0].chars === 45000)
}

console.log('\n[audiogen — 配额双闸（5 章/天 ＋ ≤80,000 字符/天）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(6, 100)))
  const post = (chapters) => handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters }) }), env)

  const r5 = await post(['ch-01', 'ch-02', 'ch-03', 'ch-04', 'ch-05']); const b5 = await r5.json()
  t('满额提交 5 章：全收、剩 0 章', r5.status === 200 && b5.queued.length === 5 && b5.quota.chaptersLeft === 0)
  const r6 = await post(['ch-06']); const b6 = await r6.json()
  t('第 6 章 → 403，且点出剩余额度（拦住并提示「今天只剩 0 章」）',
    r6.status === 403 && b6.error === 'daily quota exceeded' && b6.chaptersLeft === 0 && b6.requested.chapters === 1)
  t('403 不落行（拒了就是真没写）',
    db.prepare("SELECT COUNT(*) AS n FROM audio_tasks WHERE chapter_id='ch-06'").get().n === 0)

  // 换账号（各账号各算）：3 章 × 30,000 字符 ＝ 90,000 > 80,000 ⇒ 字符闸拦
  await bucket.put(bookObjectKey(CODE_B, BID), JSON.stringify(bookWithChars(3, 30000)))
  const postB = (chapters) => handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_B, body: JSON.stringify({ chapters }) }), env)
  const r7 = await postB(['ch-01', 'ch-02', 'ch-03']); const b7 = await r7.json()
  t('章数没超（3 ≤ 5）但字符 90,000 > 80,000 → 403（字符闸才是成本闸）',
    r7.status === 403 && b7.requested.chars === 90000 && b7.requested.chapters === 3)
  const r8 = await postB(['ch-01', 'ch-02']); const b8 = await r8.json()
  t('减到 2 章（60,000 字符）→ 放行、剩 20,000 字符', r8.status === 200 && b8.queued.length === 2 && b8.quota.charsLeft === 20000)
  t('另一账号的 5 章额度不受影响（配额的边界是账号）', b8.quota.chaptersLeft === 3)
  t('A 账号那 5 章也没被 B 账号的提交动过',
    db.prepare('SELECT COUNT(*) AS n FROM audio_tasks WHERE code=?').get(CODE_A).n === 5)
}

console.log('\n[audiogen — 失败可重提（D21-h：不给「重新生成」，但永久失败的章能重来）]')
{
  const { env, db } = await newEnv()
  // 用**真实时钟**当锚点：日配额按「今天」求和，写死 NOW 的那一行一旦跨天就被算成「昨天」，
  // `chaptersUsed` 从 1 掉成 0 → 假红（2026-10-09 实测复现）。
  const R = Date.now()
  db.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at, error)
      VALUES (?, ?, 'ch-01', 'Chapter 1', ?, 'failed', 3, ?, ?, 'boom')`).run(CODE_A, BID, CHAR_ONE, R, R)
  const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
  const b = await r.json()
  t('失败章重提 → requeued（同一行重置为 pending，不新增行）',
    r.status === 200 && eq(b.requeued, [{ chapterId: 'ch-01', chars: CHAR_ONE }]) && b.queued.length === 0)
  const row = one(db, "SELECT status, attempts, error FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A)
  t('重提后 attempts 归零、error 清空', row.status === 'pending' && row.attempts === 0 && row.error === null)
  const q = await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)
  const qb = await q.json()
  t('重提不吃配额（同一行 ⇒ 当日仍是 1 章）', qb.quota.chaptersUsed === 1)
  t('GET 状态：这一章 pending、排队位次第 1', qb.chapters['ch-01'].status === 'pending' && qb.queue.position === 1)
}

// ═══ ⑤ cron 巡检端到端 ═══════════════════════════════════════════════════════

console.log('\n[audiogen — cron 巡检端到端（假 DeepInfra ＋ 真 SQLite ＋ 假 R2）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  // 第一章两段：单段的章「按块缩放」是对是错都看不出来（首段起点恒为词表首词）
  const e2eBook = {
    bookId: BID, title: 'T', author: 'A', chapterCount: 2,
    chapters: [
      { id: 'ch-01', title: 'C1', paragraphs: [{ id: 'p-01-001', text: P1 }, { id: 'p-01-002', text: P2 }] },
      { id: 'ch-02', title: 'C2', paragraphs: [{ id: 'p-02-001', text: P1 }] },
    ],
  }
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(e2eBook))
  const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01', 'ch-02'] }) }), env)
  t('提交 2 章', r.status === 200 && (await r.json()).queued.length === 2)

  const di = fakeDI({ frames: 5 })
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: di.fetchImpl })
  t('一个 tick 跑完 2 章（同一账号、串行）', tick.claimed === 2 && tick.done === 2 && tick.failed === 0)
  t('每章一次 DeepInfra 调用（1 段 = 1 块 ⇒ 2 次；mp3 ＋ 词级时标都要）',
    di.calls.length === 2 && di.calls.every(c => c.format === 'mp3' && c.ts === true && c.url.includes('Kokoro-82M')))

  const mp3Key = audioObjectKey(CODE_A, BID, 'ch-01.mp3')
  const tmKey = audioObjectKey(CODE_A, BID, 'ch-01.timings.json')
  const ixKey = audioObjectKey(CODE_A, BID, INDEX_FILE)
  t('mp3 ＋ timings 落 R2（键 = user/<code>/<bookId>/<ch>.*）', !!bucket.raw(mp3Key) && !!bucket.raw(tmKey))
  t('mp3 是剥头后的纯帧区（5 帧 × 192 B，无 ID3）',
    (() => { const b = bucket.raw(mp3Key).bytes; return b.length === 960 && b[0] === 0xff && b[1] === 0xf2 })())
  t('timings：duration = 帧算时长（120 ms）；段起点是**按块缩放后**的值',
    (() => {
      const tm = JSON.parse(new TextDecoder().decode(bucket.raw(tmKey).bytes))
      // kw = 本块音频时长 ÷ 本块词表跨度 = 0.120 ÷ 1.2 = 0.1 ⇒ 段2 起点 = 0.8 × 0.1 = 0.08。
      // 不做缩放时这里是 0.5（> duration 0.12）—— 这条断言才是「缩放真做了」的证据。
      const a = tm.paragraphs['p-01-001'], b = tm.paragraphs['p-01-002']
      const st = Object.values(tm.paragraphs)
      return tm.duration === 0.12 && Math.abs(a - 0) < 1e-6 && Math.abs(b - 0.08) < 1e-6
        && st.every(v => v >= 0 && v <= tm.duration) && Object.keys(tm.paragraphs).length === 2
    })())
  t('timings v2：写入 sentences（2 段 2 句；start/end = 缩放后词级时标；charStart/End 吸附原文）',
    (() => {
      const tm = JSON.parse(new TextDecoder().decode(bucket.raw(tmKey).bytes))
      return tm.version === 2 && Array.isArray(tm.sentences) && tm.sentences.length === 2 &&
        tm.sentences[0].paraId === 'p-01-001' && tm.sentences[0].charStart === 0 && tm.sentences[0].charEnd === P1.length &&
        Math.abs(tm.sentences[0].start - 0) < 1e-6 && Math.abs(tm.sentences[0].end - 0.08) < 1e-6 &&
        tm.sentences[1].paraId === 'p-01-002' && tm.sentences[1].charStart === 0 && tm.sentences[1].charEnd === P2.length &&
        Math.abs(tm.sentences[1].start - 0.08) < 1e-6 && Math.abs(tm.sentences[1].end - 0.12) < 1e-6
    })())
  t('audio-index 翻转：withAudio 含两章、book 是这本书（前端轮询靠它把 pending 翻成 ready）',
    (() => {
      const ix = JSON.parse(new TextDecoder().decode(bucket.raw(ixKey).bytes))
      return ix.book === BID && eq(ix.withAudio, ['ch-01', 'ch-02']) && eq(ix.missing, {})
    })())
  t('任务表：两章都 done、记下 bytes 与 audio_ms、error 清空',
    (() => {
      const rows = db.prepare("SELECT status, bytes, audio_ms, error FROM audio_tasks ORDER BY chapter_id").all()
      return rows.length === 2 && rows.every(x => x.status === 'done' && x.bytes === 960 && x.audio_ms === 120 && x.error === null)
    })())

  const g = await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)
  const gb = await g.json()
  t('GET 状态：汇总 2 完成、每章状态可读、已无排队',
    gb.summary.total === 2 && gb.summary.done === 2 && gb.summary.pending === 0 && gb.chapters['ch-01'].status === 'done'
    && gb.chapters['ch-01'].finishedAt !== null && gb.queue.position === 1)
  t('GET 状态回报剩余额度：5-2 章、按已生成的字数扣', gb.quota.chaptersUsed === 2 && gb.quota.chaptersLeft === 3 && gb.quota.charsUsed === CHAR_ONE + P1.length)

  const tick2 = await runAudioGenTick(env, NOW, { fetchImpl: di.fetchImpl })
  t('已完成的章不会被重跑（第二个 tick 无事可做）', tick2.claimed === 0 && di.calls.length === 2)
}

console.log('\n[audiogen — 串行：一个 tick 只跑一个账号]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(1, 100)))
  await bucket.put(bookObjectKey(CODE_B, BID), JSON.stringify(bookWithChars(1, 100)))
  await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
  await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_B, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: fakeDI().fetchImpl, limitK: 10 })
  t('只跑了先到的那一个账号（另一个留 pending 给下一 tick）',
    tick.claimed === 1 && tick.done === 1 && db.prepare("SELECT COUNT(*) AS n FROM audio_tasks WHERE status='pending'").get().n === 1)
  t('跑掉的正是先提交的那个账号', one(db, 'SELECT code FROM audio_tasks WHERE status=?', 'done').code === CODE_A)
}

console.log('\n[audiogen — 认领是原子的（cron invocation 可重叠，防双启）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(1, 100)))
  await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
  // 另一个 invocation 抢先认领了（心跳新鲜 ⇒ 不是僵尸、不该被回收）
  db.prepare("UPDATE audio_tasks SET status='running', attempts=1, heartbeat=?, started_at=? WHERE chapter_id='ch-01'").run(NOW - 1000, NOW - 1000)
  const di = fakeDI()
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: di.fetchImpl })
  t('已被别人领走（running + 心跳新鲜）→ 本 tick 不跑、一次 DeepInfra 都不发、不写对象',
    tick.claimed === 0 && tick.recycled === 0 && tick.done === 0 && di.calls.length === 0
    && bucket.keys().filter(k => !k.startsWith('books/')).length === 0)
  t('状态仍是别人的 running（租约没被抢）', one(db, 'SELECT status FROM audio_tasks').status === 'running')

  // 更硬的一向：清单读完、我们认领**之前**别人抢先 —— CLAIM 的 changes=0 必须让本章一次都不跑。
  // （上面那条只证明「running 不进候选清单」；这条才咬住「查 changes」本身。）
  const { env: env2, db: db2, bucket: bucket2 } = await newEnv({ withBook: false })
  await bucket2.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(1, 100)))
  await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env2)
  env2.DB = racingD1(db2)
  const di2 = fakeDI()
  const tick2 = await runAudioGenTick(env2, NOW, { fetchImpl: di2.fetchImpl })
  t('认领守卫咬住：抢输了（changes=0）→ 不发 DeepInfra、不写任何对象',
    tick2.claimed === 0 && tick2.done === 0 && di2.calls.length === 0
    && bucket2.keys().filter(k => !k.startsWith('books/')).length === 0)
  t('那一章仍被别人的租约持有（running、attempts=1）',
    one(db2, 'SELECT status, attempts FROM audio_tasks').status === 'running')
}

console.log('\n[audiogen — 子请求预算护栏（Free 50/invocation）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  const ins = db.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, 40000, 'pending', 0, ?, ?)`)
  for (let i = 1; i <= 8; i++) {
    const nn = String(i).padStart(2, '0')
    ins.run(CODE_A, BID, 'ch-' + nn, 'C' + i, NOW + i, NOW + i)
  }
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(8, 40000)))
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: fakeDI().fetchImpl, limitK: 10 })
  // 边界＝6 章（不是 7）：tick 起跑前多了一次「存储列举」（1–2 页，`spent` 从 3 抬到 5）——
  // 这条断言量的是**子请求预算的边界**，加了账就要跟着挪，不是把测试凑绿。
  t('逼近 50 子请求就先停（余下留 pending，不是丢任务）',
    tick.stopped === 'subreq-budget' && tick.claimed === 6 && tick.done === 6)
  t('剩下的仍是 pending', db.prepare("SELECT COUNT(*) AS n FROM audio_tasks WHERE status='pending'").get().n === 2)
}

// ═══ ⑥ 失败 / 重试 / 僵尸回收 ════════════════════════════════════════════════

console.log('\n[audiogen — 失败与重试（≤3 次，不计用户额度）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(1, 100)))
  await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)

  const diFail = fakeDI({ failStatus: 500 })
  const t1 = await runAudioGenTick(env, NOW, { fetchImpl: diFail.fetchImpl })
  const row1 = one(db, 'SELECT status, attempts, error FROM audio_tasks')
  t('DeepInfra 500 → 这一章没成，任务回 pending（还有重试额度）',
    t1.failed === 1 && t1.done === 0 && row1.status === 'pending' && row1.attempts === 1 && /HTTP 500/.test(row1.error))
  t('失败不写任何对象（不留半成品）', bucket.keys().filter(k => !k.startsWith('books/')).length === 0)

  await runAudioGenTick(env, NOW, { fetchImpl: diFail.fetchImpl })
  t('再失败一次 → attempts=2、仍 pending', (() => { const r = one(db, 'SELECT status, attempts FROM audio_tasks'); return r.status === 'pending' && r.attempts === 2 })())

  const t3 = await runAudioGenTick(env, NOW, { fetchImpl: diFail.fetchImpl })
  const row3 = one(db, 'SELECT status, attempts FROM audio_tasks')
  t('第 3 次失败 → 转 failed（不再重试）', t3.failed === 1 && row3.status === 'failed' && row3.attempts === 3)
  const t4 = await runAudioGenTick(env, NOW, { fetchImpl: diFail.fetchImpl })
  t('failed 的章不再被领（要重来走提交端点的「重提」）', t4.claimed === 0)
  t('重试不扣配额：表里始终只有 1 行 ⇒ 当日仍是 1 章', db.prepare('SELECT COUNT(*) AS n FROM audio_tasks').get().n === 1)
  t('网络异常也不抛（回 failed 计数，不炸 cron）', (await runAudioGenTick(env, NOW, { fetchImpl: fakeDI({ throw: true }).fetchImpl })).claimed === 0)
}

console.log('\n[audiogen — D25-f 清空该书音频：行作废成 purged，重提照记配额]')
{
  // 用**真实时钟的今天／昨天**当锚点：配额按「今天」求和，写死日期一旦跨天就假红
  const R = Date.now()
  const TODAY = dayStart(R)
  const YDAY = TODAY - 86400000
  const INS = `INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts,
      created_at, updated_at, purged_at, error, bytes)
      VALUES (?, ?, ?, 'C', 100, ?, ?, ?, ?, ?, ?, ?)`
  const ins = (db, ch, status, attempts, createdAt, purgedAt = null, error = null, bytes = null) =>
    db.prepare(INS).run(CODE_A, BID, ch, status, attempts, createdAt, createdAt, purgedAt, error, bytes)

  // ── 正控：昨天生成好的两章（done）＋ 一章跑挂的（failed）→ 全作废 ──
  {
    const { env, db, bucket } = await newEnv({ withBook: false })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', 'done', 1, YDAY, null, null, 12345)
    ins(db, 'ch-02', 'done', 1, YDAY, null, null, 12345)
    ins(db, 'ch-03', 'failed', 3, YDAY, null, 'boom')

    const purge = await purgeBookTasks(env, CODE_A, BID, R)
    t('清空前作废：没有在跑的 → ok、3 行作废（done 2 ＋ failed 1）',
      purge.ok === true && purge.refused === false && purge.open === 0 && purge.purged === 3)
    t('行**还在**（3 行：删了行就等于「清空即免额度」）＋ 状态 purged、purged_at 落值',
      (() => {
        const rows = db.prepare('SELECT status, purged_at FROM audio_tasks WHERE code=? AND book_id=? ORDER BY chapter_id').all(CODE_A, BID)
        return rows.length === 3 && rows.every((r) => r.status === TASK_PURGED && r.purged_at === R)
      })())
    t('重复清空是收敛的：再作废一次 → purged 0（幂等，不报错）',
      (await purgeBookTasks(env, CODE_A, BID, R + 1)).purged === 0)
    t('isPendingStatus 口径：只有 pending／running 算「没跑完」',
      isPendingStatus('pending') && isPendingStatus('running')
      && !isPendingStatus('done') && !isPendingStatus(TASK_PURGED) && !isPendingStatus('failed') && !isPendingStatus(''))

    const st = await (await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)).json()
    t('GET 状态：summary.purged 如实计、章级状态回 purged（不是 done ⇒ 不会被判 already-done）',
      st.summary.purged === 3 && st.chapters['ch-01'].status === 'purged' && st.chapters['ch-03'].status === 'purged')
    t('purged 不算「没跑完」：排队位次是 0（否则清空后重提会自带一个假的位次）',
      st.queue.ahead === 0 && st.queue.position === 1)

    const t0 = Date.now()
    const r1 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b1 = await r1.json()
    const t1 = Date.now()
    t('清空后重提 → 回执是「重新排队」（requeued），不是 already-done',
      r1.status === 200 && b1.queued.length === 0 && eq(b1.requeued, [{ chapterId: 'ch-01', chars: 100 }]))
    t('重提后那一行：pending、attempts 归零、purged_at 清空、error/bytes 清空、created_at 重置到本次',
      (() => {
        const row = one(db, "SELECT status, attempts, purged_at, error, bytes, created_at FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A)
        return row.status === 'pending' && row.attempts === 0 && row.purged_at === null
          && row.error === null && row.bytes === null && row.created_at >= t0 && row.created_at <= t1
      })())
    t('没勾的那两章仍是 purged（重提是逐章的，不是整本一起动）',
      (() => {
        const r = db.prepare("SELECT COUNT(*) AS n FROM audio_tasks WHERE code=? AND status='purged'").get(CODE_A)
        return r.n === 2
      })())
  }

  // ── 配额①：昨天作废的行，今天重提要**占今天一格**（created_at 重置 ⇒ 不许白拿额度）──
  {
    const { env, db, bucket } = await newEnv({ withBook: false, AUDIO_GEN_MAX_CHAPTERS_PER_DAY: '1' })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', TASK_PURGED, 1, YDAY)

    const r1 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b1 = await r1.json()
    t('上限 1 章：昨天作废的章今天重提 → 放行（占掉今天那唯一一格）',
      r1.status === 200 && b1.requeued.length === 1 && b1.quota.chaptersUsed === 1 && b1.quota.chaptersLeft === 0)

    const r2 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-02'] }) }), env)
    const b2 = await r2.json()
    t('再提一章新章 → 403（重提真的把今天的额度记账了，不是绕过）',
      r2.status === 403 && b2.error === 'daily quota exceeded' && b2.requested.chapters === 1)
  }

  // ── 配额②：**今天**才作废的行，重提不重复扣（今天的格子已经算过它）──
  {
    const { env, db, bucket } = await newEnv({ withBook: false, AUDIO_GEN_MAX_CHAPTERS_PER_DAY: '1' })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', TASK_PURGED, 1, R)

    const r1 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b1 = await r1.json()
    t('上限 1 章、行本来就是今天的：重提放行，且**仍是 1 章**（不重复扣成 2）',
      r1.status === 200 && b1.requeued.length === 1 && b1.quota.chaptersUsed === 1)

    const r2 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-02'] }) }), env)
    t('今天这一格已被占 → 新章仍是 403', r2.status === 403)
  }

  // ── 配额③：同一批里「昨天作废的重提 ＋ 一章新章」要一起算（两笔账各占一格）──
  {
    const { env, db, bucket } = await newEnv({ withBook: false, AUDIO_GEN_MAX_CHAPTERS_PER_DAY: '1' })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', TASK_PURGED, 1, YDAY)

    const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01', 'ch-02'] }) }), env)
    const b = await r.json()
    t('上限 1 章：一批里塞「昨天作废的重提 ＋ 一章新章」→ 403（重提那一格也算进 requested）',
      r.status === 403 && b.requested.chapters === 2 && b.chaptersLeft === 1)
    t('403 是全有或全无：那一批**一章都没落**（ch-01 仍是 purged、ch-02 根本没行）', (() => {
      const a = db.prepare("SELECT status FROM audio_tasks WHERE code=? AND chapter_id='ch-01'").get(CODE_A)
      const n = db.prepare("SELECT COUNT(*) AS n FROM audio_tasks WHERE code=? AND chapter_id='ch-02'").get(CODE_A)
      return a.status === TASK_PURGED && n.n === 0
    })())
  }

  // ── 反控：有章在跑／排队 → 拒绝清空，且**一行都不许动**（全有或全无）──
  {
    const { env, db, bucket } = await newEnv({ withBook: false })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', 'done', 1, YDAY, null, null, 12345)
    ins(db, 'ch-02', 'running', 1, YDAY)
    ins(db, 'ch-03', 'pending', 0, YDAY)

    const purge = await purgeBookTasks(env, CODE_A, BID, R)
    t('有 running／pending → refused、open=2、purged=0',
      purge.ok === false && purge.refused === true && purge.open === 2 && purge.purged === 0)
    t('拒绝时**连已经跑完的那一行也不许动**（done 不能先被作废）',
      one(db, "SELECT status FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A).status === 'done')
  }

  // ── 竞态：读表之后、写表之前被 cron 认领 —— NOT EXISTS 守卫必须挡住，且要**认出来**回绝 ──
  {
    const { db, bucket } = await newEnv({ withBook: false })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(5, 100)))
    ins(db, 'ch-01', 'done', 1, YDAY, null, null, 12345)
    // 适配器：第一次「列该书任务」返回**认领前**的样子，然后偷偷插一行 running（＝别人抢先认领）
    let sneaked = false
    const env = {
      DB: {
        prepare(sql) {
          const stmt = db.prepare(sql)
          let args = []
          const api = {
            bind(...a) { args = a; return api },
            async run() { const r = stmt.run(...args); return { success: true, meta: { changes: r.changes } } },
            async first() { const row = stmt.get(...args); return row === undefined ? null : row },
            async all() {
              const results = stmt.all(...args)
              if (!sneaked && sql.includes('ORDER BY chapter_id') && sql.includes('FROM audio_tasks')) {
                sneaked = true
                ins(db, 'ch-05', 'running', 1, YDAY)
              }
              return { results }
            },
          }
          return api
        },
      },
      AUDIO: bucket,
    }
    const purge = await purgeBookTasks(env, CODE_A, BID, R)
    t('读表后被抢先认领：NOT EXISTS 守卫没让它被作废，且复读认出在跑 → refused',
      sneaked === true && purge.refused === true && purge.open === 1 && purge.purged === 0)
    t('那一行仍是 done（守卫挡住 = 没写进去）',
      one(db, "SELECT status FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A).status === 'done')
    t('两条 SQL 常量形状对得上（自检不是靠正则猜的）',
      SQL_PURGE_BOOK_TASKS.includes("status IN ('done', 'failed')") && SQL_PURGE_BOOK_TASKS.includes('NOT EXISTS')
      && SQL_TASK_REPURGE.includes("status = 'purged'") && SQL_TASK_REPURGE.includes('created_at = ?'))
  }
}

console.log('\n[audiogen — done 无音频自愈（2026-12-29：done 行 + 索引里没有 → 允许重新入队）]')
{
  const R = Date.now()
  const TODAY = dayStart(R)
  const YDAY = TODAY - 86400000
  const INS = `INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts,
      created_at, updated_at, error, bytes, audio_ms)
      VALUES (?, ?, ?, 'C', 100, 'done', 1, ?, ?, NULL, 12345, 456)`

  // ── 正控：done 行但索引里没有这一章（索引为空/不存在）→ 重新排队，不判 already-done ──
  {
    const { env, db, bucket } = await newEnv({ withBook: false })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
    db.prepare(INS).run(CODE_A, BID, 'ch-01', YDAY, YDAY) // 昨天 done、无 mp3/索引
    // 索引里只有 ch-02（换句话说 ch-01 的 done 是坏账）
    await bucket.put(audioObjectKey(CODE_A, BID, INDEX_FILE), JSON.stringify({ book: BID, withAudio: ['ch-02'], missing: {} }))

    const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b = await r.json()
    t('done 但索引无此章 → requeued（不是 already-done 死胡同）',
      r.status === 200 && eq(b.requeued, [{ chapterId: 'ch-01', chars: 100 }]) && b.skipped.length === 0)
    const row = one(db, "SELECT status, attempts, bytes, audio_ms, created_at FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A)
    t('那一行：回到 pending、attempts 归零、bytes/audio_ms 清空、created_at 重置到今天',
      row.status === 'pending' && row.attempts === 0 && row.bytes === null && row.audio_ms === null && row.created_at >= R)
    t('自愈重提占今天一天配额（昨日 done 的假账不能让今天白拿一格）', b.quota.chaptersUsed === 1)

    const r2 = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b2 = await r2.json()
    t('再提交同一章 → already-queued（幂等，不会重复排队）', eq(b2.skipped, [{ chapterId: 'ch-01', reason: 'already-queued' }]))
  }

  // ── 反控：done 行 + 索引里确实有这一章 → 仍然 already-done（正常幂等）──
  {
    const { env, db, bucket } = await newEnv({ withBook: false })
    await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
    db.prepare(INS).run(CODE_A, BID, 'ch-01', YDAY, YDAY)
    await bucket.put(audioObjectKey(CODE_A, BID, INDEX_FILE), JSON.stringify({ book: BID, withAudio: ['ch-01'], missing: {} }))
    const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
    const b = await r.json()
    t('done 且索引有 → 仍旧 already-done（不重复生成）',
      b.requeued.length === 0 && eq(b.skipped, [{ chapterId: 'ch-01', reason: 'already-done' }]))
  }

  // ── 索引读不到 → 保守回退旧行为 already-done（宁可不错杀，不凭空重生成）──
  {
    const { env, db } = await newEnv({ withBook: false })
    await env.AUDIO.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
    db.prepare(INS).run(CODE_A, BID, 'ch-01', YDAY, YDAY)
    const envBrokenIdx = {
      ...env,
      AUDIO: {
        ...env.AUDIO,
        async get(key) {
          if (String(key).includes(INDEX_FILE)) throw new Error('r2 busted')
          return env.AUDIO.get(key)
        },
      },
    }
    const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), envBrokenIdx)
    const b = await r.json()
    t('索引读失败 → 保守回 already-done（不把 done 当坏账重跑）',
      b.requeued.length === 0 && eq(b.skipped, [{ chapterId: 'ch-01', reason: 'already-done' }]))
  }

  t('SQL_TASK_HEAL_DONE 形状对得上（只认 done、created_at 重置、status 回 pending）',
    SQL_TASK_HEAL_DONE.includes("status = 'done'") && SQL_TASK_HEAL_DONE.includes("status = 'pending'")
    && SQL_TASK_HEAL_DONE.includes('created_at = ?'))
}

console.log('\n[audiogen — 僵尸回收（心跳超 5 分钟判死）]')
{
  const { env, db, bucket } = await newEnv()
  const insRun = db.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at, started_at, heartbeat)
      VALUES (?, ?, ?, 'C', 21, 'running', ?, ?, ?, ?, ?)`)
  // ① 额度未尽 → 回 pending 重跑
  insRun.run(CODE_A, BID, 'ch-01', 1, NOW - 600000, NOW - 600000, NOW - 600000, NOW - 600000 - STALE_MS)
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: fakeDI().fetchImpl })
  t('心跳超 5 分钟的 running → 回收（额度未尽 → 回 pending 并当场重跑）',
    tick.recycled === 1 && tick.done === 1)
  t('重跑成功后是 done、attempts=2', (() => { const r = one(db, "SELECT status, attempts FROM audio_tasks WHERE chapter_id='ch-01'"); return r.status === 'done' && r.attempts === 2 })())

  // ② 额度用尽 → failed
  const { env: env2, db: db2 } = await newEnv()
  db2.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at, started_at, heartbeat)
      VALUES (?, ?, 'ch-01', 'C', 21, 'running', 3, ?, ?, ?, ?)`).run(CODE_A, BID, NOW - 600000, NOW - 600000, NOW - 600000, NOW - 600000 - STALE_MS)
  const tick2 = await runAudioGenTick(env2, NOW, { fetchImpl: fakeDI().fetchImpl })
  t('心跳超时且额度用尽 → 判死转 failed（不再无限重跑）',
    tick2.dead === 1 && tick2.claimed === 0 && one(db2, 'SELECT status FROM audio_tasks').status === 'failed')

  // ③ 心跳是新的 → 不回收（正在跑的别抢）
  const { env: env3, db: db3 } = await newEnv()
  db3.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at, started_at, heartbeat)
      VALUES (?, ?, 'ch-01', 'C', 21, 'running', 1, ?, ?, ?, ?)`).run(CODE_A, BID, NOW - 6000, NOW - 6000, NOW - 6000, NOW - 1000)
  const tick3 = await runAudioGenTick(env3, NOW, { fetchImpl: fakeDI().fetchImpl })
  t('心跳还新鲜 → 不回收、不抢（cron 重叠也不会双跑同一章）',
    tick3.recycled === 0 && tick3.dead === 0 && tick3.claimed === 0)
}

// ═══ ⑧ 账号存储闸（1 GiB）：提交 403 ＋ 状态报数字 ＋ 起跑跳闸 ═════════════════
// 上限一律用 env 覆盖压成**百字节级**（真上限 1 GiB 造不出来，也没必要造：
// 判定读的就是 `AUDIO_MAX_ACCOUNT_BYTES`，与上传端点同一份口径）。

console.log('\n[audiogen — 存储闸：满 → 提交 403（与上传端点同一个字符串）]')
{
  const { env, db, bucket } = await newEnv({ AUDIO_MAX_ACCOUNT_BYTES: '100' })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
  const post = (chapters, e = env) =>
    handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters }) }), e)
  // 预置 100 字节 ＝ 恰好到上限（一章 mp3 的形状，只是把字节数压小）
  await bucket.put(audioObjectKey(CODE_A, BID, 'ch-01.mp3'), new Uint8Array(100))

  const r = await post(['ch-02'])
  const b = await r.json()
  t('已满 → 403 且 error=audio storage limit reached（与上传端点**同一个字符串**）',
    r.status === 403 && b.error === 'audio storage limit reached')
  t('回执带上 used / limit 两个真数字（生成页要报「已用 X ／ 上限 Y」）', b.used === 100 && b.limit === 100)
  t('**什么都没收**：任务表照旧 0 行（收了也是白排队，一分钟后再被起跑闸跳掉）',
    db.prepare('SELECT COUNT(*) AS n FROM audio_tasks').get().n === 0)

  // 反向对照：上限抬到 200 → 同一次提交 200（证明不是恒 403）
  t('反向对照：上限抬到 200 → 同一章提交 200',
    (await post(['ch-02'], { ...env, AUDIO_MAX_ACCOUNT_BYTES: '200' })).status === 200)
}

console.log('\n[audiogen — 存储闸：状态端点报数字]')
{
  const { env, bucket } = await newEnv({ AUDIO_MAX_ACCOUNT_BYTES: '1000' })
  await bucket.put(audioObjectKey(CODE_A, BID, 'ch-01.mp3'), new Uint8Array(300))
  const s = await (await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)).json()
  t('GET 状态回 storage{usedBytes,limitBytes,full}（未满也报，好让用户提前看见）',
    s.storage && s.storage.usedBytes === 300 && s.storage.limitBytes === 1000 && s.storage.full === false)
}

console.log('\n[audiogen — 存储闸：清空某本书 → 空间放回、提交又能过（用户那一趟）]')
{
  const { env, bucket } = await newEnv({ AUDIO_MAX_ACCOUNT_BYTES: '100' })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
  await bucket.put(audioObjectKey(CODE_A, BID, 'ch-01.mp3'), new Uint8Array(100))
  const post = (chapters) =>
    handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters }) }), env)

  t('先确认满了 → 403', (await post(['ch-02'])).status === 403)
  const del = await handleBookAudio(req('DELETE', `/api/book/${BID}/audio`, { cookie: TOKEN_A }), env)
  t('书架「清空该书音频」→ 200', del.status === 200)
  t('清空后**空间**放回 → 同一章提交 200（额度不放回，空间放回，两条账互不相干）',
    (await post(['ch-02'])).status === 200)
}

console.log('\n[audiogen — 存储闸：读不到用量 → fail-open，不挡正常提交]')
{
  const { env, bucket } = await newEnv({ AUDIO_MAX_ACCOUNT_BYTES: '1' })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(1, 100)))
  env.AUDIO.list = async () => { throw new Error('r2 list boom') }
  const r = await handleAudioGen(req('POST', genPath(BID), { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env)
  t('列举失败：阈值**故意压到 1 字节**也照样 200（fail-open，与上传路径同姿态）', r.status === 200)
  const s = await (await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)).json()
  t('状态里的 storage 退成 usedBytes=-1 ／ full=false（照实说「不知道」，不编 0）',
    s.storage.usedBytes === -1 && s.storage.full === false && s.storage.limitBytes === 1)
}

console.log('\n[audiogen — 存储闸：起跑前跳闸（任务留 pending，不烧钱）]')
{
  const { env, db, bucket } = await newEnv({ withBook: false, AUDIO_MAX_ACCOUNT_BYTES: '100' })
  await bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
  await bucket.put(audioObjectKey(CODE_A, BID, 'ch-01.mp3'), new Uint8Array(100))
  db.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at)
      VALUES (?, ?, 'ch-02', 'C2', 100, 'pending', 0, ?, ?)`).run(CODE_A, BID, NOW, NOW)

  const di = fakeDI()
  const tick = await runAudioGenTick(env, NOW, { fetchImpl: di.fetchImpl })
  t('已满 → 这一 tick 整个不跑（stopped=storage-full、一章也没领）',
    tick.stopped === 'storage-full' && tick.claimed === 0)
  t('DeepInfra 一帧都没打（跑完才发现写不进去＝白烧字符钱，这条闸就是为它守的）', di.calls.length === 0)
  t('任务留 pending、attempts 不涨（清空后下一 tick 自动续上，不是判死）',
    (() => { const r = one(db, "SELECT status, attempts FROM audio_tasks WHERE chapter_id='ch-02'"); return r.status === 'pending' && r.attempts === 0 })())
  t('跳闸时也回带 storage（调用方不必再列举一次）', !!tick.storage && tick.storage.full === true)

console.log('\n[audiogen — 整本 campaign 表与配额（W11-1a）]')
{
  const { env, db } = await newEnv()
  db.exec(CAMPAIGN_SCHEMA)
  const month = campaignMonth(NOW)
  t('campaignMonth 是 Asia/Shanghai YYYY-MM', /^\d{4}-\d{2}$/.test(month))
  const ins = db.prepare(SQL_CAMPAIGN_INSERT)
  const add = (id, book) => ins.run(id, CODE_A, book, month, 'am_michael', 10, NOW, NOW)
  add('c1', 'b1'); add('c2', 'b2'); add('c3', 'b3')
  t('3 本后 booksUsed=3、booksLeft=0', eq(await campaignQuotaLeft(env, CODE_A, month), { booksUsed: 3, booksLeft: 0, month }))
  let dup = false
  try { add('c4', 'b1') } catch { dup = true }
  t('同书同月 UNIQUE 拒绝（不新增计数）', dup && (await campaignQuotaUsed(env, CODE_A, month)) === 3)
  await env.DB.prepare(SQL_CAMPAIGN_CANCEL).bind(NOW, 'c1', CODE_A, 'b1').run()
  let cancelOk = true
  try { await env.DB.prepare(SQL_CAMPAIGN_CANCEL).bind(NOW, 'c1', CODE_A, 'b1').run() } catch { cancelOk = false }
  t('cancel 幂等（重复 cancel 不抛）', cancelOk)

console.log('\n[audiogen — 整本 campaign 端点（W11-1b）]')
{
  const { env, db } = await newEnv()
  db.exec(CAMPAIGN_SCHEMA)
  const post = (chapters, voice = 'am_michael', book = BID) =>
    handleAudioGen(req('POST', genPath(book) + '/campaign', { cookie: TOKEN_A, body: JSON.stringify({ chapters, voice }) }), env)
  let r = await post(['ch-01'])
  const b = await r.json()
  t('建 campaign 200 + campaignId', r.status === 200 && !!b.campaignId && b.status === 'queued')
  const id = b.campaignId
  r = await handleAudioGen(req('GET', genPath(BID), { cookie: TOKEN_A }), env)
  const s = await r.json()
  t('GET 带 campaign', r.status === 200 && s.campaign && s.campaign.id === id)
  r = await handleAudioGen(req('POST', genPath(BID) + '/campaign/' + id + '/cancel', { cookie: TOKEN_A }), env)
  t('cancel 200', r.status === 200)
  r = await handleAudioGen(req('POST', genPath(BID) + '/campaign/' + id + '/cancel', { cookie: TOKEN_A }), env)
  t('cancel 幂等', r.status === 200)
  r = await post(Array.from({ length: 61 }, (_, i) => 'ch-' + String(i + 1).padStart(2, '0')))
  t('61 章 400 TOO_MANY_CHAPTERS', r.status === 400 && (await r.json()).error === 'TOO_MANY_CHAPTERS')
  r = await post(['ch-01'], 'nope')
  t('坏 voice 400 BAD_VOICE', r.status === 400 && (await r.json()).error === 'BAD_VOICE')
  const { env: env2, db: db2 } = await newEnv()
  db2.exec(CAMPAIGN_SCHEMA)
  const month = campaignMonth(NOW)
  const ins = db2.prepare(SQL_CAMPAIGN_INSERT)
  ins.run('q1', CODE_A, 'b1', month, 'am_michael', 10, NOW, NOW)
  ins.run('q2', CODE_A, 'b2', month, 'am_michael', 10, NOW, NOW)
  ins.run('q3', CODE_A, 'b3', month, 'am_michael', 10, NOW, NOW)
  r = await handleAudioGen(req('POST', genPath(BID) + '/campaign', { cookie: TOKEN_A, body: JSON.stringify({ chapters: ['ch-01'] }) }), env2)
  t('3 本后第 4 本 403 CAMPAIGN_QUOTA_EXCEEDED', r.status === 403 && (await r.json()).error === 'CAMPAIGN_QUOTA_EXCEEDED')
  r = await post(['ch-01'])
  t('同书同月重复 409', r.status === 409)
}
}
}

// ═══ ⑨ W11-4 Worker 转正（§12.5）════════════════════════════════════════════
// staging 桶 → 正式 R2＋audio_tasks＋audio-index；R2 原生 SHA-256／allowed_paths／
// chapter id／book 归属；负测各自断言「不写索引 ＋ campaign blocked」。

console.log('\n[audiogen — W11-4 转正：staging → 正式 R2／D1／索引]')
{
  const CID = 'cmp_promote_001'
  const BID2 = 'bk_0011223344556677'
  const TOKEN_INTERNAL = 'tok-internal-promote'
  const TM = { duration: 0.12, paragraphs: { 'p-01-001': 0, 'p-01-002': 0.08 } }
  const shaOf = (u8) => createHash('sha256').update(u8).digest('hex')
  const ixKey = audioObjectKey(CODE_A, BID, INDEX_FILE)
  const ixOf = (bucket) => {
    const e = bucket.raw(ixKey)
    return e ? JSON.parse(new TextDecoder().decode(e.bytes)) : null
  }
  const campaignOf = (db) => one(db, 'SELECT status, chapters_done FROM audio_campaigns WHERE id=?', CID)
  const FORMAL = (file) => audioObjectKey(CODE_A, BID, file)

  /** 一套转正环境：真 SQLite（含 0012）＋ 正式桶 AUDIO ＋ 独立 staging 桶 */
  async function promoFixture() {
    const ctx = await newEnv({ withBook: false })
    ctx.db.exec(CAMPAIGN_SCHEMA)
    ctx.env.INTERNAL_TOKEN = TOKEN_INTERNAL
    ctx.env.STAGING = r2()
    await ctx.bucket.put(bookObjectKey(CODE_A, BID), JSON.stringify(bookWithChars(2, 100)))
    ctx.db.prepare(SQL_CAMPAIGN_INSERT)
      .run(CID, CODE_A, BID, campaignMonth(NOW), 'am_michael', 2, NOW, NOW)
    return { ...ctx, staging: ctx.env.STAGING }
  }

  /** 把一章的 mp3/timings 放进 staging，返回 manifest 章条目 */
  async function seed(staging, chapterId, opts = {}) {
    const mp3 = opts.garbage ? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) : makeMp3(opts.frames === undefined ? 5 : opts.frames)
    const prefix = stagingPrefixFor(CID, BID)
    await staging.put(prefix + chapterId + '.mp3', mp3)
    await staging.put(prefix + chapterId + '.timings.json', JSON.stringify(opts.timings || TM))
    const entry = staging.raw(prefix + chapterId + '.mp3')
    if (opts.noChecksums) delete entry.checksums
    if (opts.corruptChecksum) entry.checksums = { sha256: new Uint8Array(32).buffer }
    return {
      chapterId, mp3: chapterId + '.mp3', timings: chapterId + '.timings.json',
      sha256: shaOf(mp3), bytes: mp3.length, status: 'done',
    }
  }

  const promoteReq = (env, o = {}) => {
    const campaignId = o.campaignId === undefined ? CID : o.campaignId
    const bookId = o.bookId === undefined ? BID : o.bookId
    const stagingPrefix = o.stagingPrefix === undefined ? stagingPrefixFor(campaignId, bookId) : o.stagingPrefix
    const body = { campaignId, bookId, stagingPrefix, chapters: o.chapters === undefined ? [] : o.chapters }
    const headers = o.noAuth ? {} : { Authorization: 'Bearer ' + TOKEN_INTERNAL }
    return handleAudioPromote(
      req('POST', o.path || PROMOTE_ROUTE, { headers, body: JSON.stringify(o.body === undefined ? body : o.body) }),
      env,
    )
  }

  // ── 正控：两章 → 正式 R2／D1／索引；计数与状态 ──
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c1 = await seed(staging, 'ch-01')
    let r = await promoteReq(env, { chapters: [c1] })
    let b = await r.json()
    t('转正 1/2 章：200、promoted、checksum 来源＝R2 原生',
      r.status === 200 && b.ok === true && b.promoted.length === 1 && b.promoted[0].checksumSource === 'r2')
    t('正式 R2：mp3 与 timings 落到 user/<code>/<bookId>/（键由代码算出，不是 manifest 路径）',
      (() => {
        const mp3 = bucket.raw(FORMAL('ch-01.mp3'))
        const tm = bucket.raw(FORMAL('ch-01.timings.json'))
        return !!mp3 && !!tm && mp3.bytes.length === makeMp3(5).length
          && JSON.parse(new TextDecoder().decode(tm.bytes)).duration === 0.12
      })())
    t('audio_tasks：done、bytes/audio_ms 落值；created_at=0（local 路径不吃云端日配额）',
      (() => {
        const row = one(db, "SELECT status, bytes, audio_ms, created_at, attempts FROM audio_tasks WHERE code=? AND chapter_id='ch-01'", CODE_A)
        return row.status === 'done' && row.bytes === makeMp3(5).length && row.audio_ms === 120 && row.created_at === 0 && row.attempts === 0
      })())
    t('索引已写：withAudio=["ch-01"]、book 对、missing 空', (() => {
      const ix = ixOf(bucket)
      return ix && ix.book === BID && eq(ix.withAudio, ['ch-01']) && eq(ix.missing, {})
    })())
    t('campaign 1/2：chapters_done=1、status=running', (() => {
      const c = campaignOf(db)
      return c.chapters_done === 1 && c.status === 'running'
    })())

    const c2 = await seed(staging, 'ch-02')
    r = await promoteReq(env, { chapters: [c2] })
    b = await r.json()
    t('转正 2/2 章：campaign done、索引两章', r.status === 200
      && (() => {
        const c = campaignOf(db)
        const ix = ixOf(bucket)
        return c.chapters_done === 2 && c.status === 'done'
          && eq(ix.withAudio, ['ch-01', 'ch-02']) && eq(b.promoted.map((p) => p.chapterId), ['ch-02'])
      })())

    r = await promoteReq(env, { chapters: [c1] })
    t('重复转正同一章（幂等）：200、campaign 仍 2 章、index 不重复',
      r.status === 200 && (() => {
        const c = campaignOf(db)
        const ix = ixOf(bucket)
        return c.chapters_done === 2 && c.status === 'done' && eq(ix.withAudio, ['ch-01', 'ch-02'])
      })())
  }

  // ── checksum：manifest 不符 / R2 原生不符 / 无原生时兜底 ──
  {
    const { env, db, bucket, staging } = await promoFixture()
    const bad = await seed(staging, 'ch-01')
    bad.sha256 = '0'.repeat(64)
    const r = await promoteReq(env, { chapters: [bad] })
    const b = await r.json()
    t('checksum 不符 → 422 CHECKSUM_MISMATCH、不写索引、campaign blocked',
      r.status === 422 && b.error === 'CHECKSUM_MISMATCH' && b.indexWritten === false
      && bucket.raw(ixKey) === undefined && campaignOf(db).status === 'blocked')
    t('checksum 不过时正式对象一个都没写（先验后写）', bucket.raw(FORMAL('ch-01.mp3')) === undefined)
  }
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01', { corruptChecksum: true }) // 字节对、R2 原生 checksum 错
    const r = await promoteReq(env, { chapters: [c] })
    const b = await r.json()
    t('R2 原生 checksum 错（manifest sha 对）→ 422，且 detail.source=r2（证明用的是原生，不是重算兜底）',
      r.status === 422 && b.error === 'CHECKSUM_MISMATCH' && b.detail && b.detail.source === 'r2'
      && bucket.raw(ixKey) === undefined && campaignOf(db).status === 'blocked')
  }
  {
    const { env, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01', { noChecksums: true }) // 对象没带原生 checksum
    const r = await promoteReq(env, { chapters: [c] })
    const b = await r.json()
    t('对象无原生 checksum → 对字节算一次兜底，checksumSource=computed（不伪装成原生）',
      r.status === 200 && b.promoted[0].checksumSource === 'computed'
      && !!bucket.raw(FORMAL('ch-01.mp3')))
  }

  // ── allowed_paths：穿越／绝对路径／跨 book／错前缀 ──
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    c.mp3 = '../evil.mp3'
    const r = await promoteReq(env, { chapters: [c] })
    const b = await r.json()
    t('路径穿越（../）→ 422 PATH_TRAVERSAL、不写索引、campaign blocked',
      r.status === 422 && b.error === 'PATH_TRAVERSAL' && bucket.raw(ixKey) === undefined
      && campaignOf(db).status === 'blocked')
    t('路径穿越时连前几章的正式对象都没写（章条目在搬之前就过闸）',
      bucket.raw(FORMAL('ch-01.mp3')) === undefined)
  }
  {
    const { env, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    c.timings = '/tmp/ch-01.timings.json'
    const r = await promoteReq(env, { chapters: [c] })
    t('绝对路径 → 422 PATH_NOT_ALLOWED', r.status === 422 && (await r.json()).error === 'PATH_NOT_ALLOWED')
  }
  {
    const { env, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    c.mp3 = `staging/${CID}/${BID2}/ch-01.mp3`
    const r = await promoteReq(env, { chapters: [c] })
    t('只换 book 段的 staging 键 → 422 PATH_NOT_ALLOWED（跨 book 写不进来）',
      r.status === 422 && (await r.json()).error === 'PATH_NOT_ALLOWED' && bucket.raw(ixKey) === undefined)
  }
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    const r = await promoteReq(env, { chapters: [c], stagingPrefix: `staging/${CID}/${BID2}/` })
    t('stagingPrefix 与 campaign/book 不符 → 422 PATH_NOT_ALLOWED、campaign blocked',
      r.status === 422 && (await r.json()).error === 'PATH_NOT_ALLOWED' && campaignOf(db).status === 'blocked')
  }
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    const r = await promoteReq(env, { chapters: [c], bookId: BID2 })
    const b = await r.json()
    t('body bookId ≠ campaign.book_id → 409 CROSS_BOOK、不写索引、campaign blocked',
      r.status === 409 && b.error === 'CROSS_BOOK' && bucket.raw(ixKey) === undefined
      && campaignOf(db).status === 'blocked')
  }

  // ── id／size／content-type／book 归属／任务让路 ──
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    const r = await promoteReq(env, { chapters: [{ ...c, chapterId: 'p-01-001' }] })
    t('chapter id 不合正则 → 422 BAD_CHAPTER_ID、campaign blocked',
      r.status === 422 && (await r.json()).error === 'BAD_CHAPTER_ID' && campaignOf(db).status === 'blocked')
    const r2 = await promoteReq(env, { chapters: [{ chapterId: 'ch-01' }] })
    t('manifest 缺 sha256 → 422 CHECKSUM_MISSING', r2.status === 422 && (await r2.json()).error === 'CHECKSUM_MISSING')
  }
  {
    const { env, db, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    const r = await promoteReq(env, { chapters: [{ ...c, bytes: c.bytes - 1 }] })
    t('manifest bytes 与对象 size 不符 → 422 SIZE_MISMATCH、campaign blocked',
      r.status === 422 && (await r.json()).error === 'SIZE_MISMATCH' && campaignOf(db).status === 'blocked')
  }
  {
    const { env, db, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01', { garbage: true }) // sha 对得上，但不是 mp3
    const r = await promoteReq(env, { chapters: [c] })
    t('字节不是 MP3（ID3／帧同步都没有）→ 422 INVALID_MP3（content-type 按实质验）',
      r.status === 422 && (await r.json()).error === 'INVALID_MP3' && campaignOf(db).status === 'blocked')
  }
  {
    const { env, db, staging } = await promoFixture()
    const c = await seed(staging, 'ch-99') // staging 里真有这一章，只是不在书体里
    const r = await promoteReq(env, { chapters: [c] })
    t('章不在该书书体里 → 422 CHAPTER_NOT_IN_BOOK、campaign blocked',
      r.status === 422 && (await r.json()).error === 'CHAPTER_NOT_IN_BOOK' && campaignOf(db).status === 'blocked')
  }
  {
    const { env, db, bucket, staging } = await promoFixture()
    const c = await seed(staging, 'ch-01')
    db.prepare(`INSERT INTO audio_tasks (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at)
        VALUES (?, ?, 'ch-01', 'C', 100, 'running', 1, ?, ?)`).run(CODE_A, BID, NOW, NOW)
    const r = await promoteReq(env, { chapters: [c] })
    t('云路径还在跑（running）的章不许被转正抢走 → 409 TASK_RUNNING、blocked、不写索引',
      r.status === 409 && (await r.json()).error === 'TASK_RUNNING' && bucket.raw(ixKey) === undefined
      && campaignOf(db).status === 'blocked')
  }

  // ── 鉴权／方法／形状 ──
  {
    const { env } = await promoFixture()
    const noAuth = await promoteReq(env, { chapters: [{ chapterId: 'ch-01', sha256: '0'.repeat(64) }], noAuth: true })
    t('无 Bearer → 401', noAuth.status === 401)
    const get = await handleAudioPromote(req('GET', PROMOTE_ROUTE), env)
    t('非 POST → 405', get.status === 405)
    t('别的路径 → null（继续 fallthrough）', (await handleAudioPromote(req('POST', '/api/internal/audio/other'), env)) === null)
    const empty = await promoteReq(env, { chapters: [] })
    t('chapters 空 → 400 EMPTY_CHAPTERS', empty.status === 400 && (await empty.json()).error === 'EMPTY_CHAPTERS')
    const many = await promoteReq(env, { chapters: Array.from({ length: PROMOTE_MAX_CHAPTERS + 1 }, (_, i) => 'ch-' + (i + 1)) })
    t('超过 60 章 → 400 TOO_MANY_CHAPTERS', many.status === 400 && (await many.json()).error === 'TOO_MANY_CHAPTERS')
  }
  {
    // 路由确实接在 index.js 上（不是只导出 handler）
    const worker = (await import('./src/index.js')).default
    const r = await worker.fetch(new Request(BASE + PROMOTE_ROUTE, { method: 'POST' }), { INTERNAL_TOKEN: TOKEN_INTERNAL })
    t('index.js 已接线：promote 无 Bearer → 401（路由不是孤儿）', r.status === 401)
  }

  // ── 纯函数形状（allowed_paths 白名单与 SQL）──
  t('allowed_paths：裸文件名／完整 staging 键放行；../、绝对、跨 book、%2e 编码、错后缀拒',
    resolvePromotePath('ch-01.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).ok
    && resolvePromotePath(stagingPrefixFor(CID, BID) + 'ch-01.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).ok
    && resolvePromotePath('../ch-01.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_TRAVERSAL'
    && resolvePromotePath('/ch-01.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_NOT_ALLOWED'
    && resolvePromotePath(`staging/${CID}/${BID2}/ch-01.mp3`, 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_NOT_ALLOWED'
    && resolvePromotePath('%2e%2e/ch-01.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_NOT_ALLOWED'
    && resolvePromotePath('ch-02.mp3', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_NOT_ALLOWED'
    && resolvePromotePath('ch-01.timings.json', 'ch-01', 'mp3', stagingPrefixFor(CID, BID)).error === 'PATH_NOT_ALLOWED')
  t('转正常量与 SQL 形状：≤60 章、章 id 正则、upsert 保留 created_at、block 只从 queued/running 落',
    PROMOTE_MAX_CHAPTERS === 60 && CHAPTER_ID_RE.test('ch-01') && !CHAPTER_ID_RE.test('p-01-001')
    && SQL_TASK_PROMOTE.includes('ON CONFLICT') && SQL_TASK_PROMOTE.includes('created_at')
    && SQL_CAMPAIGN_BLOCK.includes("status IN ('queued','running')")
    && SQL_CAMPAIGN_PROMOTE_SET.includes('chapters_done'))
  t('checksumHex：ArrayBuffer / Uint8Array 都能转小写 hex',
    checksumHex(new Uint8Array([0, 15, 255]).buffer) === '000fff'
    && checksumHex(new Uint8Array([0, 15, 255])) === '000fff')
  t('转正单文件上限 32 MB（用户上传仍 8 MB）', PROMOTE_MAX_FILE_BYTES === 32 * 1024 * 1024)
}

console.log('\n[audiogen — W11-7 campaign runner 管理面]')
{
  const { env, db } = await newEnv()
  db.exec(CAMPAIGN_SCHEMA)
  env.INTERNAL_TOKEN = 'tok-admin'
  const month = campaignMonth(NOW)
  db.prepare(SQL_CAMPAIGN_INSERT).run('cmp_admin_1', CODE_A, 'b1', month, 'am_michael', 1, NOW, NOW)
  db.prepare(SQL_CAMPAIGN_SET_CHAPTERS).run('["ch-01"]', 'cmp_admin_1')
  const adminReq = (path, opts = {}) => new Request(BASE + path, {
    method: opts.method || 'GET',
    headers: {
      ...(opts.auth === false ? {} : { authorization: 'Bearer tok-admin' }),
      'content-type': 'application/json',
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  let r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns', { auth: false }), env)
  t('admin 无 auth → 401', r.status === 401)
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=queued'), env)
  const list = await r.json()
  t('admin 列 queued：1 条且带 chapters', r.status === 200 && list.campaigns.length === 1 && eq(list.campaigns[0].chapters, ['ch-01']))
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaign/cmp_admin_1/claim', { method: 'POST' }), env)
  const claim = await r.json()
  t('claim → running', r.status === 200 && claim.campaign && claim.campaign.status === 'running')
  // T-20261119-041：列表口扩到 done/blocked（控制台只读视图）；queued/running 保留，其它仍 400。
  db.prepare(SQL_CAMPAIGN_INSERT).run('cmp_admin_done', CODE_A, 'b2', month, 'am_michael', 1, NOW, NOW)
  db.prepare(`UPDATE audio_campaigns SET status='done' WHERE id=?`).run('cmp_admin_done')
  db.prepare(SQL_CAMPAIGN_INSERT).run('cmp_admin_blocked', CODE_A, 'b3', month, 'am_michael', 1, NOW, NOW)
  db.prepare(`UPDATE audio_campaigns SET status='blocked' WHERE id=?`).run('cmp_admin_blocked')
  for (const s of ['queued', 'running', 'done', 'blocked']) {
    const rr = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=' + s), env)
    const jj = await rr.json()
    t(`admin 列 ${s} → 200`, rr.status === 200 && jj.ok === true && Array.isArray(jj.campaigns))
  }
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=running'), env)
  t('admin running 只含已认领行', (await r.json()).campaigns.map((c) => c.id).join(',') === 'cmp_admin_1')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=done'), env)
  t('admin done 只含 done 行', (await r.json()).campaigns.map((c) => c.id).join(',') === 'cmp_admin_done')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=blocked'), env)
  t('admin blocked 只含 blocked 行', (await r.json()).campaigns.map((c) => c.id).join(',') === 'cmp_admin_blocked')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns?status=failed'), env)
  t('admin 非法 status（failed）→ 400', r.status === 400 && (await r.json()).error === 'invalid status')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaigns', { method: 'POST', body: {} }), env)
  t('admin 非 GET → 405', r.status === 405)
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaign/cmp_admin_1/claim', { method: 'POST' }), env)
  t('重复 claim → 409', r.status === 409 && (await r.json()).error === 'CAMPAIGN_NOT_QUEUED')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaign/cmp_admin_1/status', { method: 'POST', body: { status: 'failed' } }), env)
  t('runner 收尾 failed', r.status === 200 && one(db, 'SELECT status FROM audio_campaigns WHERE id=?', 'cmp_admin_1').status === 'failed')
  r = await handleAudioCampaignAdmin(adminReq('/api/internal/audio/campaign/cmp_admin_1/status', { method: 'POST', body: { status: 'nope' } }), env)
  t('非法收尾状态 → 400', r.status === 400)
  {
    const worker = (await import('./src/index.js')).default
    const r2 = await worker.fetch(new Request(BASE + '/api/internal/audio/campaigns'), { INTERNAL_TOKEN: 'tok-admin' })
    t('index.js 已接线：admin 无 Bearer → 401（路由不是孤儿）', r2.status === 401)
  }
}

console.log('\n[audiogen — T-20261119-037 控制台只读配额口]')
{
  const TOK = 'tok-quota'
  const now = Date.now()
  const ctx = await newEnv({ withBook: false })
  ctx.db.exec(CAMPAIGN_SCHEMA)
  ctx.env.INTERNAL_TOKEN = TOK
  const insTask = `INSERT INTO audio_tasks
    (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at)
    VALUES (?, ?, ?, '', ?, 'done', 0, ?, ?)`
  ctx.db.prepare(insTask).run(CODE_A, 'b1', 'ch-01', 1000, now, now)
  ctx.db.prepare(insTask).run(CODE_A, 'b1', 'ch-02', 2000, now, now)
  ctx.db.prepare(insTask).run(CODE_A, 'b1', 'ch-03', 3000, now - 2 * 86400000, now) // 前天，不算今天
  ctx.db.prepare(insTask).run(CODE_B, 'b1', 'ch-01', 500, now, now)
  const month = campaignMonth(now)
  const insC = ctx.db.prepare(SQL_CAMPAIGN_INSERT)
  insC.run('cq1', CODE_A, 'b1', month, 'am_michael', 1, now, now)
  insC.run('cq2', CODE_A, 'b2', month, 'am_michael', 1, now, now)
  insC.run('cq3', CODE_B, 'b3', month, 'am_michael', 1, now, now)
  insC.run('cq0', CODE_A, 'b9', campaignMonth(now - 40 * 86400000), 'am_michael', 1, now, now) // 上月不计

  const qreq = (o = {}) => new Request(BASE + (o.path || '/api/internal/quota') + (o.qs || ''), {
    method: o.method || 'GET',
    headers: o.auth === false ? {} : { authorization: 'Bearer ' + (o.token || TOK) },
  })
  const countOf = () => ({
    tasks: one(ctx.db, 'SELECT COUNT(*) AS n FROM audio_tasks').n,
    campaigns: one(ctx.db, 'SELECT COUNT(*) AS n FROM audio_campaigns').n,
  })
  const before = countOf()

  let r = await handleAudioQuota(qreq({ auth: false }), ctx.env)
  t('quota 无 auth → 401', r.status === 401)
  r = await handleAudioQuota(qreq({ token: 'wrong' }), ctx.env)
  t('quota 错 token → 401', r.status === 401)
  r = await handleAudioQuota(qreq({ method: 'POST' }), ctx.env)
  t('quota POST → 405', r.status === 405)
  r = await handleAudioQuota(qreq({ qs: '?code=bad' }), ctx.env)
  t('quota 坏 code → 400', r.status === 400)
  r = await handleAudioQuota(qreq({ qs: '?code=AAAAAAAA' }), ctx.env)
  t('quota 显式账号无记录 → 200 且 0 用量', r.status === 200 && (await r.json()).accounts[0].daily.chaptersUsed === 0)

  r = await handleAudioQuota(qreq(), ctx.env)
  const all = await r.json()
  t('quota 列账号 → 200 且含 A/B', r.status === 200 && eq(all.accounts.map((a) => a.code), [CODE_A, CODE_B]))
  t('quota 带限值字段', all.limits && all.limits.chaptersPerDay === DAILY_CHAPTERS && all.limits.campaignBooksPerMonth === 3)
  const qa = all.accounts.find((a) => a.code === CODE_A)
  const qb = all.accounts.find((a) => a.code === CODE_B)
  t('daily 只算今天（A: 2 章 3000 字）', qa.daily.chaptersUsed === 2 && qa.daily.charsUsed === 3000)
  t('daily 与 quotaLeft 同源', eq(qa.daily, await quotaLeft(ctx.env, CODE_A, now)))
  t('campaign 只算本月（A: 2/3 本）', qa.campaign.booksUsed === 2 && qa.campaign.booksLeft === 1)
  t('campaign 与 campaignQuotaLeft 同源', eq(qa.campaign, await campaignQuotaLeft(ctx.env, CODE_A, month)))
  t('B 账号独立（1 章 / 1 本）', qb.daily.chaptersUsed === 1 && qb.campaign.booksUsed === 1 && qb.campaign.booksLeft === 2)

  r = await handleAudioQuota(qreq({ qs: '?code=' + CODE_A }), ctx.env)
  const filtered = await r.json()
  t('quota ?code= 只回一个账号', r.status === 200 && filtered.accounts.length === 1 && filtered.accounts[0].code === CODE_A)
  r = await handleAudioQuota(qreq({ path: '/api/internal/audio/quota', qs: '?code=' + CODE_B }), ctx.env)
  t('quota 别名 /api/internal/audio/quota 可用', r.status === 200 && (await r.json()).accounts[0].code === CODE_B)
  t('quota 只读（前后行数不变）', eq(countOf(), before))

  const broken = { ...ctx.env, DB: { prepare() { throw new Error('boom') } } }
  r = await handleAudioQuota(qreq(), broken)
  t('quota D1 读失败（账号发现）→ 500', r.status === 500 && (await r.json()).error === 'db read failed')
  r = await handleAudioQuota(qreq({ qs: '?code=' + CODE_A }), broken)
  const unk = await r.json()
  t('quota D1 读失败（单账号）→ 200 unknown，不假装 0',
    r.status === 200 && unk.accounts[0].daily.unknown === true && unk.accounts[0].campaign.unknown === true)

  {
    const worker = (await import('./src/index.js')).default
    const r2 = await worker.fetch(new Request(BASE + '/api/internal/quota'), { INTERNAL_TOKEN: TOK })
    t('index.js 已接线：quota 无 Bearer → 401（路由不是孤儿）', r2.status === 401)
  }
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
