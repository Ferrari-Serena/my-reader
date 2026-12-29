/**
 * my-reader 第 17 步 · 块 C —— 服务端合成（DeepInfra Kokoro-82M）＋ D1 任务表 ＋ cron 巡检
 *
 * 设计定案见 Phase1 §13.9（**D24**）与开工实测 §13.10。一句话：
 *   **一章一任务**（键 =（账号, bookId, 章号））＋ **只靠 cron 每分钟轮询**（不做「提交即触发」：
 *   `waitUntil` 只续 30 s，短于一章 1–2 分钟）＋ **串行**（章内串行、章间串行、不同账号不并跑）。
 *
 * 路由（会话闸与 `/api/book/*` 同一份判定 = syncgate.js 的 sessionTenant）：
 *   POST /api/gen/book/<bookId>   提交章节（JSON `{ chapters: ["ch-01", …] }`）→ 写任务表、立即返回
 *   GET  /api/gen/book/<bookId>   状态（章级 + 排队位次 + 剩余额度）—— 服务端复读，关页再回来仍在
 * 两条都**不含 code**（租户由会话反推 `users.sync_code`）；带 `?code=` → 400。
 * 另有 W11-4 内部转正（service token，不在这里的 /api/gen 前缀下）：
 *   POST /api/internal/audio/promote  staging → 正式 R2／audio_tasks／audio-index；见 handleAudioPromote。
 * 另有控制台只读配额口（service token；T-20261119-037）：
 *   GET /api/internal/quota（别名 /api/internal/audio/quota）—— D1 现算的日章／字符＋月书数，
 *   数字与 quotaLeft／campaignQuotaLeft 同源；见 handleAudioQuota。
 *
 * 合成管线（主路 B · 并块、不插静音）：
 *   取章正文（R2 `books/<code>/<bookId>.json` 的 chapters[].paragraphs[].text）
 *     → 按段落累计切块（每块 ≤9,000 字符；块边界必落段落上）
 *     → 每块 1 次 DeepInfra 调用（mp3 ＋ return_timestamps）
 *     → 逐块剥 ID3v2／Xing／LAME 头（时长按帧数算：MPEG2 LSF，576 样本 ＝ 24 ms）
 *     → 按帧数拼接（块产物留内存，≤5 块 ≈ 19.6 MB ≪ isolate 128 MB），终产物一次 put
 *     → 词级时标**先按块缩放**（k = 本块音频时长 ÷ 本块词表跨度）**再按已拼帧偏移合并**
 *     → 段落起点按**贪心文本对齐**（跳纯标点 token）
 *     → 句级时标（timings v2 · 阅读器 v2 P2 §8.4.2）：同一次词表对齐按 `splitSentenceSpans` 切句，
 *       每句 start/end = 首/末被消耗模型词的 start/end（真实词级时标，不额外多调用、
 *       也不插句间静音——服务端主路仍是并块 B）；无句级时标时退回 v1 `{duration, paragraphs}`
 *     → 写 user/<code>/<bookId>/<ch>.mp3 ＋ <ch>.timings.json → 翻 audio-index.json（no-store）
 *   两条时标修正是 2026-10-08 实测结论（§13.10 e），**不照做 timings 就是错的**。
 *
 * 平台口径（2026-10-08 实测，§13.10）：整章 cron invocation `cpuTime` 73–76 ms、`outcome=ok`
 *   ⇒ Free 的 10 ms 没咬（实测硬上限 ~2 s，≈26× 余量）。**Free 的子请求 50／invocation 是硬闸**：
 *   本文件按「≤5 块/章 ⇒ 一章一次 invocation 装得下」设计，并另有动态预算兜底（见 SUBREQ_BUDGET）。
 *
 * 配额双闸（D21-d，按账号、按 UTC 日）：5 章/天 ＋ ≤80,000 字符/天。**不排队、不次日自动续**；
 *   超限直接 403 并给出剩余额度。**内部失败重试不扣用户额度**（同一章同一行，配额只算一次）。
 *   「重新生成」不提供（D21-h）：已完成的章重复提交只回报 `already-done`；永久失败的章可重提
 *   （同一行重置为 pending，不新增配额）；要换成别的章内容就删音频再来（D25 的「清空该书音频」）。
 *   **2026-10-08 裁 A（D25-f）**给「删音频再来」补上了落点：书级清空把该书的 `done`／`failed`
 *   行改成 `purged`（**不删行**），重提走 `SQL_TASK_REPURGE`（`purged` → `pending`、attempts 归零、
 *   **`created_at` 重置到本次**）⇒ 配额照记在当天。作废与清空由 `bookaudio.js` 的
 *   `clearBookAudio` 调用本文件的 `purgeBookTasks` 同趟做（有章在跑就回 409、谁也不许清）。
 *
 * 不配 Queue、不用 env.AI 绑定：DeepInfra key 走 Worker secret `DEEPINFRA_API_KEY`。
 */

import { corsFor } from './cors.js'
import { sessionTenant } from './syncgate.js'
import { isBookId } from './sync.js'
import { bookObjectKey } from './booksync.js'
import { splitSentenceSpans } from './sentences.js'
import {
  audioObjectKey, INDEX_FILE, storageState,
  PROMOTE_ROUTE, PROMOTE_MAX_CHAPTERS, isCampaignId, stagingPrefixFor,
  resolvePromotePath, promoteStagedChapter,
} from './bookaudio.js'

export const ROUTE_PREFIX = '/api/gen/'

/** 每分钟一 tick（D24-b）—— 必须挂在**本就存在**的 Worker 上（新 worker 的 cron 冷启动实测 ≈80 min） */
export const TICK_CRON = '* * * * *'
/** 注销冷静期真删的既有触发器（wrangler.toml 里那条）；scheduled() 按 event.cron 分派，别合流 */
export const PURGE_CRON = '17 3 * * *'

/** 单块字符上限：DeepInfra 单请求 text 硬限 10,000，留余量 */
export const BLOCK_CHARS = 9000
/** 单块绝对上限（切块时的兜底；单段超限就单独成块、由 DeepInfra 挡下并上报） */
export const MAX_BLOCK_CHARS = 10000
/** 单章正文字符上限（D23：超过就明确停 ＋ 给可读原因，不排队、不切分） */
export const MAX_CHAPTER_CHARS = 40000
/** 单章产物守卫值（D23：32 MiB；正常永不触发，不是硬切分线） */
export const MAX_CHAPTER_BYTES = 32 * 1024 * 1024
/** 日配额双闸（D21-d，按账号、按 UTC 日） */
export const DAILY_CHAPTERS = 5
export const DAILY_CHARS = 80000
/** 月配额：每账号每月最多建 3 本整本 campaign（W11-1a） */
export const CAMPAIGN_BOOKS_PER_MONTH = 3
/** 单任务最多起跑次数：≥3 不再重试（转 failed） */
export const MAX_ATTEMPTS = 3
/** `running` 心跳超此值判死（5 分钟）—— cron invocation 可重叠，靠它回收僵尸任务 */
export const STALE_MS = 5 * 60 * 1000
/** 一个 tick 最多处理几章（同一账号）—— D24-c 的 K = 3 */
export const K_PER_TICK = 3
/** 一个 tick 的墙钟预算（cron duration 上限 15 min，留余量） */
export const TICK_WALL_BUDGET_MS = 10 * 60 * 1000
/** 一个 invocation 的子请求预算（Free = 50/invocation；45 留余量给兜底路径） */
export const SUBREQ_BUDGET = 45
/** 默认音色／语速（D21-c 的口径：Phase 1 不开放选择） */
export const DEFAULT_VOICE = 'am_michael'
export const DEFAULT_SPEED = 1
export const DI_URL = 'https://api.deepinfra.com/v1/inference/hexgrad/Kokoro-82M'

const NO_STORE = 'no-store'
/** 章 id 形状（提交／转正共用；转正另按 `PROMOTE_MAX_CHAPTERS` 限本数） */
export const CHAPTER_ID_RE = /^ch-[0-9]+$/

// ── 任务状态（行落在 audio_tasks；表与两列的头注见 migrations/0005、0006）────────

/** 行还在、音频已经被「清空该书音频」清掉（D25-f）：可重提，且配额照记在当天 */
export const TASK_PURGED = 'purged'
/** 「还没跑完」（在排队 ／ 正在跑）—— 清空音频拿它当闸；其余状态都不算 */
export function isPendingStatus(st) {
  const v = String(st || '')
  return v === 'pending' || v === 'running'
}

// ── D1 语句（导出供自检直接跑；语义断言见 verify-audiogen.mjs）────────────────

/** 提交一行（幂等：同章重复提交撞主键 → changes=0；不重复计费、不重复写） */
export const SQL_TASK_INSERT = `INSERT OR IGNORE INTO audio_tasks
  (code, book_id, chapter_id, title, char_count, status, attempts, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
/** 某书现有任务（提交时判「已排队／已完成」，状态查询也用它） */
export const SQL_TASKS_FOR_BOOK = `SELECT chapter_id, title, char_count, status, attempts,
    created_at, updated_at, started_at, finished_at, error, bytes, audio_ms
  FROM audio_tasks WHERE code = ? AND book_id = ? ORDER BY chapter_id`
/** 日配额求和（章数 = 行数；字符 = SUM(char_count)）；[dayStart, dayStart+1d) */
export const SQL_QUOTA_SUM = `SELECT COUNT(*) AS chapters, COALESCE(SUM(char_count), 0) AS chars
  FROM audio_tasks WHERE code = ? AND created_at >= ? AND created_at < ?`
/** 控制台只读配额口的账号发现（不带 code 时用）：今天有任务的账号 */
export const SQL_QUOTA_CODES_TODAY = `SELECT DISTINCT code FROM audio_tasks
  WHERE created_at >= ? AND created_at < ?`
/** 控制台只读配额口的账号发现：本月建过 campaign 的账号 */
export const SQL_QUOTA_CODES_MONTH = `SELECT DISTINCT code FROM audio_campaigns WHERE month = ?`
/** 永久失败的章可重提：同一行重置为 pending（不新增配额，见文件头） */
export const SQL_TASK_REQUEUE = `UPDATE audio_tasks SET status = 'pending', attempts = 0,
    error = NULL, started_at = NULL, heartbeat = NULL, updated_at = ?
  WHERE code = ? AND book_id = ? AND chapter_id = ? AND status = 'failed'`
/** 清空后重提（D25-f）：`purged` → `pending`，attempts 归零，**`created_at` 重置到本次**
 *  —— 配额按 `created_at` 的归属日求和，不重置就等于把这次重提的额度挂到过去某一天。
 *  只认 `purged`（`failed` 走 SQL_TASK_REQUEUE、`done` 是 already-done），故重提是幂等的。 */
export const SQL_TASK_REPURGE = `UPDATE audio_tasks
  SET status = 'pending', attempts = 0, error = NULL, started_at = NULL, heartbeat = NULL,
    finished_at = NULL, bytes = NULL, audio_ms = NULL, purged_at = NULL,
    title = ?, char_count = ?, created_at = ?, updated_at = ?
  WHERE code = ? AND book_id = ? AND chapter_id = ? AND status = 'purged'`
/** done 但索引里没有音频的自愈重提（2026-12-29）：`done` → `pending`，attempts 归零，
 *  `created_at` 重置到本次（与 REPURGE 同一本配额账）。
 *  为什么有这个状态：D1 行 `done` 但音频索引 `withAudio` 里没有该章（删书没作废台账、
 *  或音频对象丢了）—— 生成页判 stale 允许勾，提交却按 done 回 already-done，成了死胡同。
 *  判据在 genSubmit：行 done 且索引里确实没有这一章才走本语句（索引读不到时仍回 already-done）。 */
export const SQL_TASK_HEAL_DONE = `UPDATE audio_tasks
  SET status = 'pending', attempts = 0, error = NULL, started_at = NULL, heartbeat = NULL,
    finished_at = NULL, bytes = NULL, audio_ms = NULL, purged_at = NULL,
    title = ?, char_count = ?, created_at = ?, updated_at = ?
  WHERE code = ? AND book_id = ? AND chapter_id = ? AND status = 'done'`
/** 清空该书音频：`done`／`failed` 的行作废成 `purged` ＋ 落 `purged_at`（**不删行**，配额靠行记）。
 *  `NOT EXISTS` 守卫让「读到没有在跑的、写之前被 cron 抢先认领」这种时序也伤不到在跑的任务。 */
export const SQL_PURGE_BOOK_TASKS = `UPDATE audio_tasks
  SET status = 'purged', purged_at = ?, updated_at = ?
  WHERE code = ? AND book_id = ? AND status IN ('done', 'failed')
    AND NOT EXISTS (SELECT 1 FROM audio_tasks
      WHERE code = ? AND book_id = ? AND status IN ('pending', 'running'))`
/** 领任务①：全局最老的 pending（它定义了本 tick 的账号） */
export const SQL_NEXT_PENDING = `SELECT code, book_id, chapter_id, char_count
  FROM audio_tasks WHERE status = 'pending'
  ORDER BY created_at, code, book_id, chapter_id LIMIT 1`
/** 领任务②：**某个账号**待跑清单（本 tick 只跑一个账号 → 串行；按先来先服务）
 *  ⚠️ 一次读一小把、而不是「跑完一枚再查下一枚」：失败会把任务打回 pending，
 *  若每轮重新查最老的 pending，同一枚会在**同一个 tick 内被连着重试 3 次** ——
 *  一次瞬时抖动就把重试额度烧光、任务直接判死。故本 tick 试过的章记进 `tried` 跳过。 */
export const SQL_PENDING_FOR_LIST = `SELECT book_id, chapter_id, char_count
  FROM audio_tasks WHERE code = ? AND status = 'pending'
  ORDER BY created_at, book_id, chapter_id LIMIT ?`
/** 原子认领（租约）：只有 `pending` 能被领；**查 changes 判有没有领到**（防 cron 重叠双启） */
export const SQL_CLAIM = `UPDATE audio_tasks
  SET status = 'running', attempts = attempts + 1, started_at = ?, heartbeat = ?, updated_at = ?, error = NULL
  WHERE code = ? AND book_id = ? AND chapter_id = ? AND status = 'pending'`
/** 跑章期间每完成一块写一次；守卫 `status='running'`（被判死回收后就不再写） */
export const SQL_HEARTBEAT = `UPDATE audio_tasks SET heartbeat = ?, updated_at = ?
  WHERE code = ? AND book_id = ? AND chapter_id = ? AND status = 'running'`
/** 成功 */
export const SQL_TASK_DONE = `UPDATE audio_tasks SET status = 'done', finished_at = ?, updated_at = ?,
    heartbeat = ?, bytes = ?, audio_ms = ?, error = NULL
  WHERE code = ? AND book_id = ? AND chapter_id = ?`
/** 失败：还有重试额度就回 pending，否则转 failed（**不计用户额度**：还是那一行） */
export const SQL_TASK_FAIL = `UPDATE audio_tasks
  SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END, error = ?, updated_at = ?
  WHERE code = ? AND book_id = ? AND chapter_id = ?`
/** 回收僵尸（心跳超时）：还有额度 → 回 pending */
export const SQL_RECYCLE_RETRY = `UPDATE audio_tasks SET status = 'pending', error = ?, updated_at = ?
  WHERE status = 'running' AND heartbeat < ? AND attempts < ?`
/** 回收僵尸：额度用尽 → failed */
export const SQL_RECYCLE_DEAD = `UPDATE audio_tasks SET status = 'failed', error = ?, updated_at = ?
  WHERE status = 'running' AND heartbeat < ? AND attempts >= ?`
/** 排队位次：比我这条更早、且还没跑完的任务数 */
export const SQL_QUEUE_AHEAD = `SELECT COUNT(*) AS n FROM audio_tasks
  WHERE status IN ('pending', 'running') AND created_at < ?`

// ── MPEG 帧扫描（DeepInfra 固定出 MPEG2 LSF Layer III / 24 kHz / 单声道）──────

const BITRATE_V2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const SAMPLE_RATE_V2 = [22050, 24000, 16000, 0]

/** 读位置 i 处的 MPEG 帧长（字节）；不是合法 V2L3 帧头 → 0 */
export function frameSize(b, i) {
  if (i + 4 > b.length) return 0
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return 0
  const ver = (b[i + 1] >> 3) & 0x03
  const layer = (b[i + 1] >> 1) & 0x03
  if (ver !== 2 || layer !== 1) return 0
  const br = BITRATE_V2L3[(b[i + 2] >> 4) & 0x0f]
  const sr = SAMPLE_RATE_V2[(b[i + 2] >> 2) & 0x03]
  if (!br || !sr) return 0
  const pad = (b[i + 2] >> 1) & 0x01
  return Math.floor((72 * br * 1000) / sr) + pad
}

export function frameSampleRate(b, i) {
  return SAMPLE_RATE_V2[(b[i + 2] >> 2) & 0x03] || 0
}

/**
 * 跳过 ID3v2、找到第一个音频帧头；Xing／Info／LAME 那种「信息帧」也要跳过。
 * 返回 { start, headBytes }（headBytes = 被剥掉多少字节）；找不到回 null。
 */
export function locateFrames(b) {
  let i = 0
  if (b.length > 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    const sz = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)
    i = Math.min(10 + sz, b.length)
  }
  let start = -1
  const stop = Math.min(b.length - 4, i + 8192)
  for (let k = i; k < stop; k++) {
    if (b[k] === 0xff && (b[k + 1] & 0xe0) === 0xe0 && frameSize(b, k)) { start = k; break }
  }
  if (start < 0) return null
  const fs = frameSize(b, start)
  let tag = ''
  const end = Math.min(start + 40, b.length)
  for (let k = start + 4; k < end; k++) tag += String.fromCharCode(b[k])
  if (tag.indexOf('Xing') >= 0 || tag.indexOf('Info') >= 0 || tag.indexOf('LAME') >= 0) start += fs
  return { start, headBytes: start }
}

/** 从 start 起逐帧扫；返回 { frames, end, resync, sr }，end = 最后一个完整帧之后的位置 */
export function scanFrames(b, start) {
  let i = start
  let frames = 0
  let resync = 0
  const sr = frameSampleRate(b, start)
  while (i + 4 <= b.length) {
    const fs = frameSize(b, i)
    if (!fs || i + fs > b.length) {
      resync++
      if (resync > 16) break
      i++
      continue
    }
    frames++
    i += fs
  }
  return { frames, end: i, resync, sr }
}

/** 剥一块：头 → 帧区 ＋ 时长（按帧数算：MPEG2 LSF 每帧 576 样本） */
export function stripBlock(bytes) {
  const loc = locateFrames(bytes)
  if (!loc) return { error: 'no mp3 frames' }
  const cnt = scanFrames(bytes, loc.start)
  return {
    audio: bytes.subarray(loc.start, cnt.end),
    frames: cnt.frames,
    ms: cnt.sr ? (cnt.frames * 576 * 1000) / cnt.sr : cnt.frames * 24,
    sr: cnt.sr,
    headBytes: loc.headBytes,
    resync: cnt.resync,
    restBytes: bytes.length - cnt.end,
  }
}

/** base64 → 字节（新引擎有 fromBase64 就走它，否则 atob 兜底） */
export function decodeB64(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k)
  return out
}

/**
 * 分块：按段落累计，单块 ≤ limit 字符，**块边界必落段落上**（绝不切在句子中间）。
 * 单段自己就超 MAX_BLOCK_CHARS 时单独成块 —— 由 DeepInfra 422 挡下、当章失败上报。
 */
export function chunkBlocks(paras, limit = BLOCK_CHARS) {
  const blocks = []
  let from = 0
  while (from < paras.length) {
    let to = from
    let chars = 0
    while (to < paras.length) {
      const add = paras[to].length + (to > from ? 2 : 0) // 段间 '\n\n'
      if (chars + add > limit && to > from) break
      if (chars + add > MAX_BLOCK_CHARS) break
      chars += add
      to++
    }
    if (to === from) to = from + 1
    blocks.push({ from, to, chars, text: paras.slice(from, to).join('\n\n') })
    from = to
  }
  return blocks
}

// ── 段落起点 ─────────────────────────────────────────────────────────────────

/** 纯标点 token（模型会把 , ; . “ ” : 也单独吐成词） */
const PUNCT_ONLY = /^[^A-Za-z0-9]+$/
// 归一化：去掉所有非字母数字（含引号/撇号）——模型对白词常去掉开头引号，
// 旧写法保留撇号会把 `'Well,` 归成 `'well`、与 `well` 失配，逐词错位累积到整章。
const normTok = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * 段落起点 + 句级时标（秒）—— 同一次词表对齐走两遍产物（阅读器 v2 P2 · 方案台账 §8.4.2／§8.5.4）：
 *   · 段落起点：**跳纯标点 token、按归一化文本贪心对齐**（最多 4 词前瞻，
 *     容忍模型把 `asleep—street` 这类合成词切成两词）。
 *   · 句级时标（v2 `sentences`）：段内按 `splitSentenceSpans` 切句（与 reader 同一实现），
 *     每句 start = 该句第一个被消耗的模型词 start，end = 该句最后一个被消耗的模型词 end。
 *     DeepInfra 已返回**词级时标**（真实时标，非字符比例估算），所以服务端不必改成逐句合成
 *     （不用多花调用；方案 A 的逐句合成仍在 reader 本机生成链与 hub campaign）。
 *
 * ⚠️ 不能按「空白分词数累加」：模型把标点也单吐成词（dr-jekyll ch-01：模型 2,834 词 vs
 * 空白分词 2,391 词），按分词数累加实测**末段偏 +130.76 s**（Phase1 §13.10 e②）。
 *
 * @param {string[]} paras  段落正文（按序）
 * @param {{start:number,end:number,text:string}[]} words  词级时标（已按块缩放、已合并偏移）
 * @param {string} chapterId  章 id（用于默认段落 id 的编号段）
 * @param {string[]} [paraIds]  段落 id（给就用它；不给按 chId 推 `p-<nn>-<iii>`）
 * @returns {{paragraphs:Record<string,number|null>, sentences:Array<{paraId:string,charStart:number,charEnd:number,start:number,end:number}>, report:object}}
 */
function alignChapterWords(paras, words, chapterId, paraIds) {
  const tag = String(chapterId).replace(/^ch-/, '')
  const out = {}
  const sentences = []
  const rep = { modelWords: words.length, tokens: 0, contentWords: 0, splits: 0, misses: 0, samples: [] }
  let wi = 0
  const skipPunct = () => { while (wi < words.length && PUNCT_ONLY.test(words[wi].text)) wi++ }
  const pidOf = (i) => (Array.isArray(paraIds) && paraIds[i]) ? String(paraIds[i]) : 'p-' + tag + '-' + String(i + 1).padStart(3, '0')
  for (let i = 0; i < paras.length; i++) {
    const text = String(paras[i] ?? '')
    const toks = []
    const tokRe = /\S+/g
    let tm
    while ((tm = tokRe.exec(text)) !== null) toks.push({ text: tm[0], start: tm.index, end: tm.index + tm[0].length })
    const spans = splitSentenceSpans(text)
    rep.tokens += toks.length
    skipPunct()
    const pid = pidOf(i)
    out[pid] = wi < words.length ? +words[wi].start.toFixed(2) : null
    // used[k] = 第 k 个 token 消耗到的模型词下标（-1 = 纯标点 / 超出词表）
    const used = new Array(toks.length).fill(-1)
    for (let ti = 0; ti < toks.length; ti++) {
      const t = toks[ti].text
      const nt = normTok(t)
      if (!nt) continue // 文本里的纯标点/连字符不算词，不能吃掉模型词
      skipPunct()
      if (wi >= words.length) { rep.misses++; break }
      if (normTok(words[wi].text) === nt) { used[ti] = wi; wi++; rep.contentWords++; continue }
      let hit = -1
      for (let k = wi + 1; k < Math.min(words.length, wi + 4); k++) {
        if (!PUNCT_ONLY.test(words[k].text) && normTok(words[k].text) === nt) { hit = k; break }
      }
      if (hit >= 0) {
        rep.splits++
        if (rep.samples.length < 5) rep.samples.push({ kind: 'split', token: t, at: wi })
        used[ti] = hit
        wi = hit + 1
      } else {
        rep.misses++
        if (rep.samples.length < 5) rep.samples.push({ kind: 'miss', token: t, got: String(words[wi].text) })
        used[ti] = wi
        wi++
      }
      rep.contentWords++
    }
    if (!spans.length) continue
    let prevEnd = 0
    for (const sp of spans) {
      let first = -1
      let last = -1
      for (let k = 0; k < toks.length; k++) {
        if (used[k] < 0) continue
        if (toks[k].start >= sp.charStart && toks[k].end <= sp.charEnd) {
          if (first < 0) first = k
          last = k
        }
      }
      if (first < 0 || last < 0) continue // 该句没有任何模型词 → 不写（reader 会按本地切分兜底）
      const w0 = words[used[first]]
      const w1 = words[used[last]]
      let start = Number(w0.start)
      let end = Number(w1.end)
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue
      // 单调不重叠：句界夹在 [上一句 end, ...] 与「end ≥ start」内
      start = Math.max(start, prevEnd)
      end = Math.max(end, start)
      sentences.push({
        paraId: pid, charStart: sp.charStart, charEnd: sp.charEnd,
        start: +start.toFixed(3), end: +end.toFixed(3),
      })
      prevEnd = end
    }
  }
  return { paragraphs: out, sentences, report: rep }
}

/**
 * 段落起点（秒）—— 保留旧签名（stats.align 与测试用）；新代码用 alignChapterWords 一次拿两样。
 * @returns {{paragraphs:Record<string,number|null>, report:object}}
 */
export function mapParagraphStarts(paras, words, chapterId, paraIds) {
  const { paragraphs, report } = alignChapterWords(paras, words, chapterId, paraIds)
  return { paragraphs, report }
}

/**
 * 句级时标（v2 `sentences`）——同一次词表对齐的句级产物（纯函数，可直接单测）。
 * @returns {{sentences:Array<{paraId:string,charStart:number,charEnd:number,start:number,end:number}>, report:object}}
 */
export function mapSentenceTimings(paras, words, chapterId, paraIds) {
  const { sentences, report } = alignChapterWords(paras, words, chapterId, paraIds)
  return { sentences, report }
}

// ── 合成内核 ─────────────────────────────────────────────────────────────────

/** 一次 DeepInfra 调用。恒不抛由调用方兜；返回 { status, ok, body } */
export async function diCall(env, text, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const res = await fetchImpl(DI_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.DEEPINFRA_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      preset_voice: [opts.voice || DEFAULT_VOICE],
      output_format: 'mp3',
      return_timestamps: true,
      speed: Number.isFinite(opts.speed) ? opts.speed : DEFAULT_SPEED,
    }),
  })
  let body = null
  try { body = await res.json() } catch (e) { body = { error: String((e && e.message) || e) } }
  return { status: res.status, ok: res.ok, body }
}

/**
 * 一章 → { mp3, timings, stats }（并块主路 B；不插静音）。
 * 恒不抛：失败回 `{ ok: false, error, rows }`（调用方按章记失败、可重试）。
 *
 * @param {{env:object, paras:string[], paraIds?:string[], chapterId:string,
 *          voice?:string, speed?:number, fetchImpl?:Function,
 *          onBlock?:Function}} o  onBlock(i, n) 每完成一块回调一次（任务表心跳挂这里）
 */
export async function synthesizeChapter(o) {
  const env = o.env
  const paras = o.paras
  const chapterId = o.chapterId
  const fetchImpl = o.fetchImpl || globalThis.fetch
  const wall0 = Date.now()
  const blocks = chunkBlocks(paras)
  const rows = []
  const pieces = []
  const words = []
  let offsetMs = 0
  let totalFrames = 0

  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi]
    let res
    try {
      res = await diCall(env, blk.text, { voice: o.voice, speed: o.speed, fetchImpl })
    } catch (e) {
      rows.push({ i: bi, chars: blk.chars, error: 'fetch failed: ' + String((e && e.message) || e) })
      return { ok: false, error: 'deepinfra unreachable', rows }
    }
    if (!res.ok) {
      rows.push({ i: bi, chars: blk.chars, status: res.status, error: String((res.body && res.body.detail) || '') })
      return { ok: false, error: 'deepinfra failed (HTTP ' + res.status + ')', rows }
    }
    const dataUrl = String(res.body.audio || '')
    const cut = dataUrl.indexOf(',')
    if (cut < 0) {
      rows.push({ i: bi, chars: blk.chars, error: 'no audio in response' })
      return { ok: false, error: 'deepinfra returned no audio', rows }
    }
    let st
    try {
      st = stripBlock(decodeB64(dataUrl.slice(cut + 1)))
    } catch (e) {
      rows.push({ i: bi, chars: blk.chars, error: 'decode failed: ' + String((e && e.message) || e) })
      return { ok: false, error: 'audio decode failed', rows }
    }
    if (st.error) {
      rows.push({ i: bi, chars: blk.chars, error: st.error })
      return { ok: false, error: st.error, rows }
    }

    // 词级时标：先按「本块音频时长 ÷ 本块词表跨度」线性缩放，再累加已拼音频偏移。
    // 模型时标实测偏快 2.1–2.7%（每块速率还不一样），不缩放时块末词 end 之后还留着实音频。
    const bw = Array.isArray(res.body.words) ? res.body.words : []
    const shift = offsetMs / 1000
    const audioSec = st.ms / 1000
    const lastEnd = bw.length ? Number(bw[bw.length - 1].end) || 0 : 0
    const kw = lastEnd > 0.05 ? audioSec / lastEnd : 1
    for (const w of bw) {
      words.push({
        start: +(Number(w.start) * kw + shift).toFixed(3),
        end: +(Number(w.end) * kw + shift).toFixed(3),
        text: String(w.text || ''),
      })
    }
    pieces.push(st.audio)
    rows.push({
      i: bi, from: blk.from, to: blk.to, chars: blk.chars,
      frames: st.frames, ms: +st.ms.toFixed(1), sr: st.sr,
      headBytes: st.headBytes, resync: st.resync, restBytes: st.restBytes,
      words: bw.length, wordScale: +kw.toFixed(5),
    })
    offsetMs += st.ms
    totalFrames += st.frames
    if (typeof o.onBlock === 'function') await o.onBlock(bi + 1, blocks.length)
  }

  let totalBytes = 0
  for (const p of pieces) totalBytes += p.length
  const mp3 = new Uint8Array(totalBytes)
  let off = 0
  for (const p of pieces) { mp3.set(p, off); off += p.length }

  if (mp3.length > MAX_CHAPTER_BYTES) {
    return { ok: false, error: 'chapter audio too large (' + mp3.length + ' B)', rows }
  }

  const aligned = alignChapterWords(paras, words, chapterId, o.paraIds)
  const mapped = { paragraphs: aligned.paragraphs, report: aligned.report }
  const durationSec = +(offsetMs / 1000).toFixed(2)
  // 截断守卫：上游偶尔只回前段音频/词表（实测 ch-05 末段丢失 ~43 s）——
  // 任何段落拿不到起点，或末段字符数明显装不进剩余时长，都判失败让任务重试，
  // 绝不把截断的音频当 done 发布。
  const tag = String(chapterId).replace(/^ch-/, '')
  const pidAt = (i) => (Array.isArray(o.paraIds) && o.paraIds[i]) ? String(o.paraIds[i]) : 'p-' + tag + '-' + String(i + 1).padStart(3, '0')
  const startsMissing = paras.some((_, i) => {
    const s = mapped.paragraphs[pidAt(i)]
    return s === null || s === undefined || !Number.isFinite(Number(s))
  })
  const lastText = String(paras[paras.length - 1] || '').trim()
  const lastStart = paras.length ? Number(mapped.paragraphs[pidAt(paras.length - 1)]) : NaN
  const totalChars = paras.reduce((a, t) => a + String(t || '').length, 0)
  const longChapter = totalChars >= 1000 && durationSec >= 30
  const lastTooShort = longChapter && lastText.length >= 80 && Number.isFinite(lastStart) &&
    (durationSec - lastStart) < lastText.length / 25 // 25 字符/秒已远快于正常语速
  if (startsMissing || lastTooShort) {
    return { ok: false, error: lastTooShort ? 'tts output truncated (tail too short)' : 'tts output truncated (timings incomplete)', rows }
  }
  // timings v2（§8.4.2）：句级时标由词级时标对齐得到；无句级时标时退回旧 v1 形状
  const sentences = aligned.sentences
    .map((s) => ({ ...s, end: Math.min(s.end, durationSec) }))
    .filter((s) => s.end >= s.start)
  const timings = sentences.length
    ? { version: 2, duration: durationSec, paragraphs: mapped.paragraphs, sentences }
    : { duration: durationSec, paragraphs: mapped.paragraphs }
  return {
    ok: true,
    mp3,
    timings,
    stats: {
      chapterId, blocks: rows,
      totals: {
        blocks: blocks.length,
        chars: paras.reduce((a, t) => a + t.length, 0),
        bytes: mp3.length,
        mb: +(mp3.length / 1048576).toFixed(3),
        frames: totalFrames,
        audioSec: durationSec,
        words: words.length,
        wallMs: Date.now() - wall0,
      },
      align: mapped.report,
    },
  }
}

// ── 书体 / 章正文 ────────────────────────────────────────────────────────────

/** 从 BYO 书体里取一章的 { title, paras, paraIds }；找不到回 null */
export function chapterOfBook(body, chapterId) {
  const chapters = Array.isArray(body && body.chapters) ? body.chapters : []
  const ch = chapters.find((c) => c && String(c.id) === String(chapterId))
  if (!ch) return null
  const raw = Array.isArray(ch.paragraphs) ? ch.paragraphs : []
  const paras = []
  const paraIds = []
  for (const p of raw) {
    const text = typeof p === 'string' ? p : String((p && p.text) || '')
    if (!text) continue
    paras.push(text)
    paraIds.push(typeof p === 'string' ? '' : String((p && p.id) || ''))
  }
  return { title: String(ch.title || ''), paras, paraIds }
}

/** 章正文字符数（配额用；与切块口径一致：段落长度求和，不含段间 \n\n） */
export function chapterCharCount(ch) {
  if (!ch) return 0
  let n = 0
  for (const t of ch.paras) n += t.length
  return n
}

/** 读 BYO 书体（R2 `books/<code>/<bookId>.json`）；没有回 null、坏 JSON 回 { bad: true } */
async function readBookBody(env, code, bookId) {
  let obj
  try {
    obj = await env.AUDIO.get(bookObjectKey(code, bookId))
  } catch (e) {
    return { error: 'storage read failed: ' + String((e && e.message) || e) }
  }
  if (!obj) return null
  let text
  try { text = await obj.text() } catch (e) { return { error: 'body unreadable' } }
  try { return JSON.parse(text) } catch { return { bad: true } }
}

// ── 配额 ─────────────────────────────────────────────────────────────────────

function limitOf(raw, dflt) {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : dflt
}
/** UTC 日起点（口径写死在文件头：按 UTC 日算，不跟用户本地时区飘） */
export function dayStart(now) { return Math.floor(now / 86400000) * 86400000 }

/** 当日已用配额（章数 ＋ 字符数）。读表失败 → 回 null（**fail-open**：不因读表失败挡住用户） */
export async function quotaUsed(env, code, now) {
  const from = dayStart(now)
  try {
    const row = await env.DB.prepare(SQL_QUOTA_SUM).bind(code, from, from + 86400000).first()
    return { chapters: Number(row && row.chapters) || 0, chars: Number(row && row.chars) || 0 }
  } catch (e) {
    console.error('audio quota sum failed (fail-open):', e && e.message)
    return null
  }
}

/** 剩余额度（读不到就当满额 —— 与 fail-open 同向：宁可放过，不误拦） */
export async function quotaLeft(env, code, now) {
  const used = await quotaUsed(env, code, now)
  const maxCh = limitOf(env.AUDIO_GEN_MAX_CHAPTERS_PER_DAY, DAILY_CHAPTERS)
  const maxChr = limitOf(env.AUDIO_GEN_MAX_CHARS_PER_DAY, DAILY_CHARS)
  if (!used) return { chaptersLeft: maxCh, charsLeft: maxChr, chaptersUsed: 0, charsUsed: 0, unknown: true }
  return {
    chaptersLeft: Math.max(0, maxCh - used.chapters),
    charsLeft: Math.max(0, maxChr - used.chars),
    chaptersUsed: used.chapters,
    charsUsed: used.chars,
  }
}

// ── 清空音频 → 行作废（D25-f，2026-10-08 Ferrari 裁 A）────────────────────────

// ── 整本 campaign（W11-1a：表＋配额 helpers；HTTP 端点见 W11-1b）──────────────
export function campaignMonth(now = Date.now()) {
  const d = new Date(Number(now) + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 7)
}
export const SQL_CAMPAIGN_FOR_BOOK = `SELECT * FROM audio_campaigns WHERE code = ? AND book_id = ? AND month = ?`
export const SQL_CAMPAIGN_QUOTA = `SELECT COUNT(DISTINCT book_id) AS books FROM audio_campaigns WHERE code = ? AND month = ?`
export const SQL_CAMPAIGN_INSERT = `INSERT INTO audio_campaigns
  (id, code, book_id, month, status, voice, chapters_total, chapters_done, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'queued', ?, ?, 0, ?, ?)`
export const SQL_CAMPAIGN_CANCEL = `UPDATE audio_campaigns SET status = 'cancelled', updated_at = ?
  WHERE id = ? AND code = ? AND book_id = ? AND status IN ('queued','running')`
/** W11-7：把请求的章 id 存下来，runner 才能精确生成（迁移 0013） */
export const SQL_CAMPAIGN_SET_CHAPTERS = `UPDATE audio_campaigns SET chapters_json = ? WHERE id = ?`
/** runner 取待办；只取 queued，按创建时间 */
export const SQL_CAMPAIGN_LIST = `SELECT * FROM audio_campaigns WHERE status = ? ORDER BY created_at ASC LIMIT 10`
/** 管理面列表口允许的 status（T-20261119-041：加 done/blocked 供控制台只读视图） */
export const CAMPAIGN_LIST_STATUSES = ['queued', 'running', 'done', 'blocked']
/** runner 认领：queued → running，原子；返回 changes=0 表示已被别人领走 */
export const SQL_CAMPAIGN_CLAIM = `UPDATE audio_campaigns SET status = 'running', updated_at = ?
  WHERE id = ? AND status = 'queued'`
/** runner 失败／阻塞收尾：只从 queued/running 落 */
export const SQL_CAMPAIGN_STATUS = `UPDATE audio_campaigns SET status = ?, updated_at = ?
  WHERE id = ? AND status IN ('queued','running')`

// ── W11-4 转正（service token；路由 `/api/internal/audio/promote`）────────────
export const SQL_CAMPAIGN_BY_ID = `SELECT * FROM audio_campaigns WHERE id = ?`
/** 校验失败 ⇒ campaign `blocked`（只从 queued/running 落，已 done／cancelled 不回头） */
export const SQL_CAMPAIGN_BLOCK = `UPDATE audio_campaigns SET status = 'blocked', updated_at = ?
  WHERE id = ? AND code = ? AND book_id = ? AND status IN ('queued','running')`
/** 转正成功：累计 chapters_done（封顶 chapters_total），满额翻 done */
export const SQL_CAMPAIGN_PROMOTE_SET = `UPDATE audio_campaigns
  SET chapters_done = ?, status = ?, updated_at = ?
  WHERE id = ? AND code = ? AND book_id = ?`
/** 转正写 D1：一章一行、直接 done。
 *  **`created_at = 0` 是有意的** —— 日配额（SQL_QUOTA_SUM）只算 `[今天 0 点, 明天 0 点)` 的行，
 *  local 生成不吃 DeepInfra 的「5 章/80k/天」那本账（设计 §三：成本闸只留给云端路径）。
 *  冲突时保留原 `created_at`（不把云端的配额记录改写成 0）；状态／产物字段以本次为准。 */
export const SQL_TASK_PROMOTE = `INSERT INTO audio_tasks
  (code, book_id, chapter_id, title, char_count, status, attempts,
   created_at, updated_at, started_at, finished_at, error, bytes, audio_ms)
  VALUES (?, ?, ?, ?, ?, 'done', 0, 0, ?, ?, ?, NULL, ?, ?)
  ON CONFLICT(code, book_id, chapter_id) DO UPDATE SET
    status = 'done', updated_at = excluded.updated_at, started_at = excluded.started_at,
    finished_at = excluded.finished_at, error = NULL, purged_at = NULL, bytes = excluded.bytes,
    audio_ms = excluded.audio_ms, title = excluded.title, char_count = excluded.char_count`
export async function campaignQuotaUsed(env, code, month) {
  try {
    const row = await env.DB.prepare(SQL_CAMPAIGN_QUOTA).bind(code, month).first()
    return Number(row && row.books) || 0
  } catch (e) {
    console.error('campaign quota read failed (fail-open):', e && e.message)
    return 0
  }
}
/** 月配额读数（带 `unknown`）。`campaignQuotaLeft` 与内部只读口共用这一份，数字同源。
 *  读表失败回 `unknown: true`（booksUsed/booksLeft 仍按满额填）：调用方要知道「这是缺，不是 0」。 */
export async function campaignQuotaState(env, code, month) {
  try {
    const row = await env.DB.prepare(SQL_CAMPAIGN_QUOTA).bind(code, month).first()
    const booksUsed = Number(row && row.books) || 0
    return { booksUsed, booksLeft: Math.max(0, CAMPAIGN_BOOKS_PER_MONTH - booksUsed), month }
  } catch (e) {
    console.error('campaign quota read failed (unknown):', e && e.message)
    return { booksUsed: 0, booksLeft: CAMPAIGN_BOOKS_PER_MONTH, month, unknown: true }
  }
}
export async function campaignQuotaLeft(env, code, month) {
  return campaignQuotaState(env, code, month)
}

/**
 * 清空该书音频**之前**把 D1 的行作废。**恒不抛**。返回 `{ ok, refused, open, purged, error }`：
 *   · `refused: true`（`open > 0`：还有 pending／running）→ 调用方**不许清**（回 409）。
 *     中途清空会把在跑那一章的 mp3 写回一个刚清空的目录 —— 用户看到「清了又有」。
 *   · `ok: true` ＋ `purged` ＝ 被改成 `purged` 的行数（0 也正常：重复清空是收敛的）。
 *   · `ok: false`（读表／写表失败）→ 调用方**也不许清**（回 503）：作废与清空必须同进同退。
 *     行留着 `done` 而音频没了，这一章就再没人能生成（服务端判 already-done、没有回头的路）。
 *
 * **不删行、只改状态**是配额的地基：日配额按行求和（SQL_QUOTA_SUM），删了行就变成
 * 「清空 + 重提 = 白拿额度」。`SQL_PURGE_BOOK_TASKS` 自带 NOT EXISTS 守卫，读表与写表之间
 * 即使插进一次 cron 认领，也不会误伤在跑的任务。
 */
export async function purgeBookTasks(env, code, bookId, now = Date.now()) {
  const readOpen = async () => {
    const rows = ((await env.DB.prepare(SQL_TASKS_FOR_BOOK).bind(code, bookId).all()).results) || []
    return rows.filter((r) => isPendingStatus(r.status)).length
  }
  let open
  try {
    open = await readOpen()
  } catch (e) {
    console.error('purge book tasks read failed:', e && e.message)
    return { ok: false, refused: false, open: 0, purged: 0, error: 'db read failed' }
  }
  if (open > 0) return { ok: false, refused: true, open, purged: 0, error: 'tasks running' }

  let purged
  try {
    const r = await env.DB.prepare(SQL_PURGE_BOOK_TASKS).bind(now, now, code, bookId, code, bookId).run()
    purged = Number(r && r.meta && r.meta.changes) || 0
  } catch (e) {
    console.error('purge book tasks failed:', e && e.message)
    return { ok: false, refused: false, open: 0, purged: 0, error: 'db write failed' }
  }

  // `purged === 0` 有两种可能：①全本本来就没东西可作废（收敛）②**读表之后、写表之前**被 cron
  // 抢先认领了，NOT EXISTS 守卫把那次 UPDATE 挡成 0 行。②要是被当成①，我们就会以为「没什么
  // 可作废」然后照样把 R2 清掉 —— 在跑那一章随后把 mp3 写回来（用户看到「清了又有」）。
  // 故这里复读一次把它认出来（这一步只在 0 行时多花一次读，正常清空不受影响）。
  if (purged === 0) {
    try {
      open = await readOpen()
    } catch (e) {
      console.error('purge book tasks re-read failed:', e && e.message)
      return { ok: false, refused: false, open: 0, purged: 0, error: 'db read failed' }
    }
    if (open > 0) return { ok: false, refused: true, open, purged: 0, error: 'tasks running' }
  }
  return { ok: true, refused: false, open: 0, purged, error: null }
}

// ── 索引合并（与 reader utils/audioCloud.js 的 mergeAudioIndex 同口径，服务端一份）──

export function mergeAudioIndex(index, chapterId, bookId) {
  const id = String(chapterId || '')
  const base = (index && typeof index === 'object' && !Array.isArray(index)) ? index : {}
  const withAudio = Array.isArray(base.withAudio) ? base.withAudio.map(String) : []
  if (id && !withAudio.includes(id)) withAudio.push(id)
  const missing = (base.missing && typeof base.missing === 'object' && !Array.isArray(base.missing)) ? { ...base.missing } : {}
  if (id) delete missing[id]
  return { book: String(base.book || bookId || ''), withAudio, missing }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

function json(cors, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors, ...extra },
  })
}

/**
 * 主入口：匹配就返回 Response，不匹配返回 null（让主路由继续 fallthrough）。
 * 只接 GET / POST；OPTIONS 由主路由在最前面答掉（预检到不了这里）。
 */
export async function handleAudioGen(request, env) {
  const url = new URL(request.url)
  if (!url.pathname.startsWith(ROUTE_PREFIX)) return null
  const method = request.method
  if (method !== 'GET' && method !== 'POST') return null

  const cors = corsFor(request, env)

  // 会话闸先于路径形状判定（与 bookaudio 同一份判定、同一套顺序理由）
  const g = await sessionTenant(request, env, url)
  if (!g.acct) return json(cors, { error: g.error }, g.status)

  const raw = url.pathname.slice(ROUTE_PREFIX.length)
  const parts = raw.split('/')
  if (parts[0] !== 'book' || !parts[1]) {
    return json(cors, { error: 'invalid path' }, 400)
  }
  let bookId = parts[1]
  try { bookId = decodeURIComponent(bookId) } catch { /* 非法编码按原样 */ }
  if (!isBookId(bookId)) return json(cors, { error: 'invalid bookId' }, 400)

  const code = g.acct.code
  const now = Date.now()
  if (parts[2] === 'campaign') {
    return handleCampaign(request, env, cors, code, bookId, parts, now)
  }
  if (parts.length !== 2) return json(cors, { error: 'invalid path' }, 400)
  if (method === 'GET') return genStatus(env, cors, code, bookId, now)
  return genSubmit(request, env, cors, code, bookId, now)
}

async function handleCampaign(request, env, cors, code, bookId, parts, now) {
  if (parts.length === 3 && request.method === 'POST') {
    let payload
    try { payload = await request.json() } catch { return json(cors, { error: 'invalid json' }, 400) }
    const want = payload && payload.chapters
    if (!Array.isArray(want) || want.length === 0) return json(cors, { error: 'EMPTY_CHAPTERS' }, 400)
    if (want.length > 60) return json(cors, { error: 'TOO_MANY_CHAPTERS', max: 60 }, 400)
    const ids = []
    for (const v of want) {
      const id = String(v || '')
      if (!CHAPTER_ID_RE.test(id)) return json(cors, { error: 'BAD_CHAPTER_ID', chapterId: id }, 400)
      if (!ids.includes(id)) ids.push(id)
    }
    const voice = String((payload && payload.voice) || DEFAULT_VOICE)
    if (voice !== 'am_michael' && voice !== 'af_heart') return json(cors, { error: 'BAD_VOICE', voice }, 400)
    const month = campaignMonth(now)
    const existing = await env.DB.prepare(SQL_CAMPAIGN_FOR_BOOK).bind(code, bookId, month).first()
    if (existing) {
      return json(cors, {
        campaignId: existing.id, status: existing.status, bookId,
        chaptersTotal: existing.chapters_total, voice: existing.voice,
        quota: await campaignQuotaLeft(env, code, month),
      }, 409)
    }
    const quota = await campaignQuotaLeft(env, code, month)
    if (quota.booksLeft <= 0) return json(cors, { error: 'CAMPAIGN_QUOTA_EXCEEDED', quota }, 403)
    const id = 'cmp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    await env.DB.prepare(SQL_CAMPAIGN_INSERT).bind(id, code, bookId, month, voice, ids.length, now, now).run()
    // W11-7：记下请求的章 id；迁移 0013 未落时只告警，不阻断建单
    try {
      await env.DB.prepare(SQL_CAMPAIGN_SET_CHAPTERS).bind(JSON.stringify(ids), id).run()
    } catch (e) {
      console.error('campaign chapters persist failed:', e && e.message)
    }
    return json(cors, {
      campaignId: id, status: 'queued', bookId, chaptersTotal: ids.length, voice,
      quota: await campaignQuotaLeft(env, code, month),
    }, 200)
  }
  if (parts.length === 5 && parts[4] === 'cancel' && request.method === 'POST') {
    const campaignId = parts[3]
    await env.DB.prepare(SQL_CAMPAIGN_CANCEL).bind(now, campaignId, code, bookId).run()
    return json(cors, { campaignId, status: 'cancelled' }, 200)
  }
  return json(cors, { error: 'invalid campaign path' }, 400)
}

// ── W11-4 Worker 转正 ────────────────────────────────────────────────────────
//
// POST /api/internal/audio/promote
//   Authorization: Bearer <INTERNAL_TOKEN>（与 input-token／staging-token 同一把 service token）
//   body: { campaignId, bookId, chapters[], stagingPrefix }
//   chapters[] = hub manifest 的章条目：{ chapterId, mp3, timings, sha256, bytes, chars?, status? }
//
// 边界（设计 §12.5）：
//   · **R2 原生 SHA-256 vs manifest**（对象没带 checksum 才算一次兜底，回报 source）；
//   · `allowed_paths`：staging 键只认 `staging/<campaignId>/<bookId>/<file>`，正式键只由
//     `audioObjectKey(code, bookId, file)` 算出 —— manifest 路径只能「恰好等于」，不能指路；
//   · chapter id 正则（`CHAPTER_ID_RE`）、≤60 章、size／content-type（按字节验，不信元数据）；
//   · book 归属：campaign.book_id === body.bookId，且章必须真的在该书书体里。
//
// 写入顺序：正式 R2（逐章）→ D1 `audio_tasks` → `audio-index.json`（最后）→ campaign 计数。
// 校验失败 ⇒ 409／422，**不写索引**，campaign 置 `blocked`（只从 queued/running 落）。
// 已搬完的前几章留在正式桶里（不回滚），重试幂等；索引没写 ⇒ 客户端不会把它们当就绪。
// 传输／D1／R2 抖动（502／500）**不**置 blocked —— 那是可重试的，不是内容不合法。

/** 把 campaign 置 blocked；恒不抛 */
async function markCampaignBlocked(env, campaign, now) {
  try {
    await env.DB.prepare(SQL_CAMPAIGN_BLOCK)
      .bind(now, campaign.id, campaign.code, campaign.book_id).run()
  } catch (e) {
    console.error('promote campaign block failed:', e && e.message)
  }
}

/** 转正失败的统一出口：`block` 决定要不要把 campaign 置 blocked */
function promoteFail(env, campaign, now, error, status, extra = {}) {
  if (campaign && (status === 409 || status === 422)) {
    return markCampaignBlocked(env, campaign, now).then(() => json({}, {
      ok: false, error, campaignId: campaign.id, bookId: campaign.book_id,
      indexWritten: false, ...extra,
    }, status))
  }
  return json({}, {
    ok: false, error, campaignId: campaign ? campaign.id : null,
    bookId: campaign ? campaign.book_id : null, indexWritten: false, ...extra,
  }, status)
}

/**
 * 内部转正入口。匹配返回 Response，不匹配返回 null（主路由继续 fallthrough）。
 * 只接 POST；无 CORS（service-to-service，与 input-token／staging-token 同姿态）。
 */
/** W11-7 runner 管理面：service token；campaigns 列表／claim／收尾 */
function internalJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}
function campaignRowWithChapters(row) {
  if (!row) return null
  let chapters = null
  try { chapters = row.chapters_json ? JSON.parse(row.chapters_json) : null } catch {}
  return { ...row, chapters }
}
export async function handleAudioCampaignAdmin(request, env) {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/api/internal/audio/campaign')) return null
  const auth = request.headers.get('authorization') || ''
  if (!env.INTERNAL_TOKEN || auth !== 'Bearer ' + env.INTERNAL_TOKEN) {
    return internalJson({ error: 'unauthorized' }, 401)
  }
  if (url.pathname === '/api/internal/audio/campaigns') {
    if (request.method !== 'GET') return internalJson({ error: 'method not allowed' }, 405)
    const status = url.searchParams.get('status') || 'queued'
    if (!CAMPAIGN_LIST_STATUSES.includes(status)) return internalJson({ error: 'invalid status' }, 400)
    let rows
    try {
      rows = ((await env.DB.prepare(SQL_CAMPAIGN_LIST).bind(status).all()).results) || []
    } catch (e) {
      console.error('campaign admin list failed:', e && e.message)
      return internalJson({ error: 'db read failed' }, 500)
    }
    return internalJson({ ok: true, campaigns: rows.map(campaignRowWithChapters) })
  }
  const m = url.pathname.match(/^\/api\/internal\/audio\/campaign\/([^/]+)\/(claim|status)$/)
  if (!m) return internalJson({ error: 'not found' }, 404)
  const campaignId = m[1]
  if (!isCampaignId(campaignId)) return internalJson({ error: 'invalid campaignId' }, 400)
  if (m[2] === 'claim') {
    if (request.method !== 'POST') return internalJson({ error: 'method not allowed' }, 405)
    let r
    try {
      r = await env.DB.prepare(SQL_CAMPAIGN_CLAIM).bind(Date.now(), campaignId).run()
    } catch (e) {
      console.error('campaign admin claim failed:', e && e.message)
      return internalJson({ error: 'db write failed' }, 500)
    }
    if (!(r && r.meta && r.meta.changes)) return internalJson({ error: 'CAMPAIGN_NOT_QUEUED' }, 409)
    let row = null
    try { row = await env.DB.prepare(SQL_CAMPAIGN_BY_ID).bind(campaignId).first() } catch {}
    return internalJson({ ok: true, campaign: campaignRowWithChapters(row) })
  }
  if (request.method !== 'POST') return internalJson({ error: 'method not allowed' }, 405)
  let body
  try { body = await request.json() } catch { return internalJson({ error: 'invalid json' }, 400) }
  const status = String((body && body.status) || '')
  if (!['failed', 'blocked', 'cancelled'].includes(status)) return internalJson({ error: 'invalid status' }, 400)
  let r
  try {
    r = await env.DB.prepare(SQL_CAMPAIGN_STATUS).bind(status, Date.now(), campaignId).run()
  } catch (e) {
    console.error('campaign admin status failed:', e && e.message)
    return internalJson({ error: 'db write failed' }, 500)
  }
  return internalJson({ ok: true, changed: Number(r && r.meta && r.meta.changes) || 0 })
}

// ── T-20261119-037 · 控制台只读配额口（service token；D1 现算，无写入）──────
//
// GET /api/internal/quota（别名 /api/internal/audio/quota）
//   Authorization: Bearer <INTERNAL_TOKEN>
//   可选 ?code=XXXXXXXX —— 只回该账号；不带则按 D1 里有今日任务／本月 campaign 的账号逐个回。
//   数字直接调 quotaLeft／campaignQuotaState（与 /api/gen 的展示、campaign 建单闸同源）。
//   只读：不写表、不写 R2、不发外部请求。

export const QUOTA_ROUTES = ['/api/internal/quota', '/api/internal/audio/quota']
const QUOTA_CODE_RE = /^[A-Z0-9]{8}$/

/** 不带 code 时的账号发现；任一查询失败向上抛（由 handler 回 500，不假装 0） */
async function quotaCodes(env, code, now) {
  if (code) return [code]
  const from = dayStart(now)
  const seen = new Set()
  const a = await env.DB.prepare(SQL_QUOTA_CODES_TODAY).bind(from, from + 86400000).all()
  for (const r of (a && a.results) || []) {
    if (r && QUOTA_CODE_RE.test(String(r.code))) seen.add(String(r.code))
  }
  const b = await env.DB.prepare(SQL_QUOTA_CODES_MONTH).bind(campaignMonth(now)).all()
  for (const r of (b && b.results) || []) {
    if (r && QUOTA_CODE_RE.test(String(r.code))) seen.add(String(r.code))
  }
  return [...seen].sort()
}

export async function handleAudioQuota(request, env) {
  const url = new URL(request.url)
  if (!QUOTA_ROUTES.includes(url.pathname)) return null
  const auth = request.headers.get('authorization') || ''
  if (!env.INTERNAL_TOKEN || auth !== 'Bearer ' + env.INTERNAL_TOKEN) {
    return internalJson({ ok: false, error: 'unauthorized' }, 401)
  }
  if (request.method !== 'GET') {
    return internalJson({ ok: false, error: 'method not allowed' }, 405)
  }
  const code = String(url.searchParams.get('code') || '').trim()
  if (code && !QUOTA_CODE_RE.test(code)) {
    return internalJson({ ok: false, error: 'invalid code' }, 400)
  }
  const now = Date.now()
  const month = campaignMonth(now)
  let codes
  try {
    codes = await quotaCodes(env, code, now)
  } catch (e) {
    console.error('quota codes read failed:', e && e.message)
    return internalJson({ ok: false, error: 'db read failed' }, 500)
  }
  const accounts = []
  for (const c of codes) {
    accounts.push({
      code: c,
      daily: await quotaLeft(env, c, now),
      campaign: await campaignQuotaState(env, c, month),
    })
  }
  return internalJson({
    ok: true,
    asOf: new Date(now).toISOString(),
    month,
    source: 'd1',
    limits: {
      chaptersPerDay: limitOf(env.AUDIO_GEN_MAX_CHAPTERS_PER_DAY, DAILY_CHAPTERS),
      charsPerDay: limitOf(env.AUDIO_GEN_MAX_CHARS_PER_DAY, DAILY_CHARS),
      campaignBooksPerMonth: CAMPAIGN_BOOKS_PER_MONTH,
    },
    accounts,
  })
}

export async function handleAudioPromote(request, env) {
  const url = new URL(request.url)
  if (url.pathname !== PROMOTE_ROUTE) return null
  if (request.method !== 'POST') return json({}, { error: 'method not allowed' }, 405)

  const auth = request.headers.get('authorization') || ''
  if (!env.INTERNAL_TOKEN || auth !== 'Bearer ' + env.INTERNAL_TOKEN) {
    return json({}, { error: 'unauthorized' }, 401)
  }
  if (!env.STAGING) return json({}, { error: 'staging not configured' }, 500)

  let body
  try { body = await request.json() } catch { return json({}, { error: 'invalid json' }, 400) }
  const campaignId = String((body && body.campaignId) || '')
  const bookId = String((body && body.bookId) || '')
  const want = body && body.chapters
  if (!isCampaignId(campaignId)) return json({}, { error: 'invalid campaignId' }, 400)
  if (!isBookId(bookId)) return json({}, { error: 'invalid bookId' }, 400)
  if (!Array.isArray(want) || want.length === 0) return json({}, { error: 'EMPTY_CHAPTERS' }, 400)
  if (want.length > PROMOTE_MAX_CHAPTERS) {
    return json({}, { error: 'TOO_MANY_CHAPTERS', max: PROMOTE_MAX_CHAPTERS }, 400)
  }

  const now = Date.now()

  // ① campaign 归属（id 与 bookId 必须对上；code 只从 D1 行取，客户端不传）
  let campaign
  try {
    campaign = await env.DB.prepare(SQL_CAMPAIGN_BY_ID).bind(campaignId).first()
  } catch (e) {
    console.error('promote campaign read failed:', e && e.message)
    return promoteFail(env, null, now, 'db read failed', 500)
  }
  if (!campaign) return promoteFail(env, null, now, 'CAMPAIGN_NOT_FOUND', 404)
  if (String(campaign.book_id) !== bookId) {
    return promoteFail(env, campaign, now, 'CROSS_BOOK', 409, {
      detail: { campaignBookId: String(campaign.book_id), bodyBookId: bookId },
    })
  }
  if (String(campaign.status) === 'cancelled') {
    return promoteFail(env, campaign, now, 'CAMPAIGN_CANCELLED', 409)
  }
  const code = String(campaign.code)

  // ② stagingPrefix 必须逐字等于我们算出来的前缀
  const stagingPrefix = stagingPrefixFor(campaignId, bookId)
  const givenPrefix = String((body && body.stagingPrefix) || '')
  if (givenPrefix !== stagingPrefix && givenPrefix !== stagingPrefix.slice(0, -1)) {
    return promoteFail(env, campaign, now, 'PATH_NOT_ALLOWED', 422, {
      detail: { expectedPrefix: stagingPrefix },
    })
  }

  // ③ 章条目：id 正则、去重、manifest 路径白名单、sha/size 形状
  const entries = []
  for (const v of want) {
    const e = (typeof v === 'string') ? { chapterId: v } : (v || {})
    const chapterId = String(e.chapterId || '')
    if (!CHAPTER_ID_RE.test(chapterId)) {
      return promoteFail(env, campaign, now, 'BAD_CHAPTER_ID', 422, { chapterId })
    }
    if (entries.some((x) => x.chapterId === chapterId)) continue
    if (e.status !== undefined && String(e.status) !== 'done') {
      return promoteFail(env, campaign, now, 'CHAPTER_NOT_DONE', 422, { chapterId })
    }
    const sha256 = String(e.sha256 || '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      return promoteFail(env, campaign, now, 'CHECKSUM_MISSING', 422, { chapterId })
    }
    const mp3 = resolvePromotePath(e.mp3, chapterId, 'mp3', stagingPrefix)
    if (!mp3.ok) return promoteFail(env, campaign, now, mp3.error, 422, { chapterId, file: 'mp3' })
    const timings = resolvePromotePath(e.timings, chapterId, 'timings', stagingPrefix)
    if (!timings.ok) return promoteFail(env, campaign, now, timings.error, 422, { chapterId, file: 'timings' })
    const bytes = (e.bytes === undefined || e.bytes === null) ? undefined : Number(e.bytes)
    if (bytes !== undefined && (!Number.isInteger(bytes) || bytes <= 0)) {
      return promoteFail(env, campaign, now, 'SIZE_MISMATCH', 422, { chapterId })
    }
    const timingsBytes = (e.timingsBytes === undefined || e.timingsBytes === null) ? undefined : Number(e.timingsBytes)
    if (timingsBytes !== undefined && (!Number.isInteger(timingsBytes) || timingsBytes <= 0)) {
      return promoteFail(env, campaign, now, 'SIZE_MISMATCH', 422, { chapterId, file: 'timings' })
    }
    const timingsSha256 = e.timingsSha256 ? String(e.timingsSha256).toLowerCase() : ''
    if (timingsSha256 && !/^[0-9a-f]{64}$/.test(timingsSha256)) {
      return promoteFail(env, campaign, now, 'CHECKSUM_MISSING', 422, { chapterId, file: 'timings' })
    }
    entries.push({
      chapterId, sha256, mp3Key: mp3.key, timingsKey: timings.key,
      bytes, timingsBytes, timingsSha256,
      chars: Number.isInteger(e.chars) && e.chars > 0 ? e.chars : 0,
      title: '',
    })
  }
  if (entries.length === 0) return promoteFail(env, campaign, now, 'EMPTY_CHAPTERS', 400)

  // ④ book 归属：书体必须读得到，且每个章 id 真的在这本书里
  const bookBody = await readBookBody(env, code, bookId)
  if (bookBody === null) return promoteFail(env, campaign, now, 'BOOK_NOT_FOUND', 422)
  if (bookBody && bookBody.error) return promoteFail(env, campaign, now, 'BOOK_UNREADABLE', 422, { detail: bookBody.error })
  if (bookBody && bookBody.bad) return promoteFail(env, campaign, now, 'BOOK_UNREADABLE', 422)
  for (const e of entries) {
    const ch = chapterOfBook(bookBody, e.chapterId)
    if (!ch) return promoteFail(env, campaign, now, 'CHAPTER_NOT_IN_BOOK', 422, { chapterId: e.chapterId })
    e.title = ch.title
    if (!e.chars) e.chars = chapterCharCount(ch)
  }

  // ⑤ 已有任务行：还在云路径跑／排队的章不能被转正抢走（会双写）
  let existing = []
  try {
    existing = ((await env.DB.prepare(SQL_TASKS_FOR_BOOK).bind(code, bookId).all()).results) || []
  } catch (e) {
    console.error('promote task read failed:', e && e.message)
    return promoteFail(env, campaign, now, 'db read failed', 500)
  }
  const byId = new Map(existing.map((r) => [String(r.chapter_id), r]))
  for (const e of entries) {
    const prev = byId.get(e.chapterId)
    if (prev && isPendingStatus(prev.status)) {
      return promoteFail(env, campaign, now, 'TASK_RUNNING', 409, { chapterId: e.chapterId })
    }
  }

  // ⑥ 逐章搬（校验＋写正式 R2）。任何一章内容不合法 ⇒ 停、blocked、不写索引。
  const promoted = []
  for (const e of entries) {
    const r = await promoteStagedChapter(env, {
      stagingPrefix, code, bookId, chapterId: e.chapterId,
      sha256: e.sha256, bytes: e.bytes,
      timingsBytes: e.timingsBytes, timingsSha256: e.timingsSha256,
    })
    if (!r.ok) {
      return promoteFail(env, campaign, now, r.error, r.status || 422, {
        chapterId: e.chapterId, detail: r.detail || null,
      })
    }
    promoted.push({
      chapterId: e.chapterId, bytes: r.bytes, sha256: r.sha256,
      checksumSource: r.checksumSource, audioMs: r.audioMs,
    })
  }

  // ⑦ D1 `audio_tasks`（全部章都搬成功后才写，避免「索引没写、任务却 done」半截账）
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const p = promoted[i]
    try {
      await env.DB.prepare(SQL_TASK_PROMOTE)
        .bind(code, bookId, e.chapterId, e.title, e.chars, now, now, now, p.bytes, p.audioMs)
        .run()
    } catch (err) {
      console.error('promote task write failed:', err && err.message)
      return promoteFail(env, campaign, now, 'TASK_WRITE_FAILED', 500)
    }
  }

  // ⑧ 索引最后写（与 processOne 同向：对象齐了才让客户端看见就绪）
  const ixKey = audioObjectKey(code, bookId, INDEX_FILE)
  let index = null
  try {
    const idxObj = await env.AUDIO.get(ixKey)
    if (idxObj) {
      try { index = JSON.parse(await idxObj.text()) } catch { index = null }
    }
  } catch (e) {
    console.error('promote index read failed:', e && e.message)
    return promoteFail(env, campaign, now, 'INDEX_READ_FAILED', 502)
  }
  let merged = mergeAudioIndex(index, '', bookId)
  for (const e of entries) merged = mergeAudioIndex(merged, e.chapterId, bookId)
  try {
    await env.AUDIO.put(ixKey, JSON.stringify(merged), {
      httpMetadata: { contentType: 'application/json' },
    })
  } catch (e) {
    console.error('promote index write failed:', e && e.message)
    return promoteFail(env, campaign, now, 'INDEX_WRITE_FAILED', 502)
  }

  // ⑨ campaign 计数：满额 → done，否则 running。
  //    `entries.length` 兜住「上一次已经把任务写成 done、但计数没落」的重试（幂等）。
  const total = Number(campaign.chapters_total) || 0
  const prevDone = Number(campaign.chapters_done) || 0
  const newlyDone = entries.filter((e) => {
    const prev = byId.get(e.chapterId)
    return !prev || String(prev.status) !== 'done'
  }).length
  const nextDone = Math.min(total, Math.max(prevDone + newlyDone, entries.length))
  const nextStatus = total > 0 && nextDone >= total ? 'done' : 'running'
  try {
    await env.DB.prepare(SQL_CAMPAIGN_PROMOTE_SET)
      .bind(nextDone, nextStatus, now, campaignId, code, bookId).run()
  } catch (e) {
    console.error('promote campaign update failed:', e && e.message)
    return promoteFail(env, campaign, now, 'CAMPAIGN_WRITE_FAILED', 500)
  }

  return json({}, {
    ok: true, campaignId, bookId, code,
    chaptersDone: nextDone, chaptersTotal: total, status: nextStatus,
    promoted, index: { withAudio: merged.withAudio, missing: merged.missing },
  }, 200, { 'Cache-Control': NO_STORE })
}

/** GET /api/gen/book/<bookId> —— 服务端复读的进度 ＋ 排队位次 ＋ 剩余额度（D21-g） */
async function genStatus(env, cors, code, bookId, now) {
  let rows
  try {
    rows = ((await env.DB.prepare(SQL_TASKS_FOR_BOOK).bind(code, bookId).all()).results) || []
  } catch (e) {
    console.error('gen status read failed:', e && e.message)
    return json(cors, { error: 'db read failed' }, 500, { 'Cache-Control': NO_STORE })
  }
  const chapters = {}
  const summary = { total: 0, pending: 0, running: 0, done: 0, failed: 0, purged: 0 }
  let oldestOpen = null
  for (const r of rows) {
    const st = String(r.status || '')
    const id = String(r.chapter_id)
    chapters[id] = {
      status: st,
      title: String(r.title || ''),
      chars: Number(r.char_count) || 0,
      attempts: Number(r.attempts) || 0,
      bytes: r.bytes === null || r.bytes === undefined ? null : Number(r.bytes),
      audioMs: r.audio_ms === null || r.audio_ms === undefined ? null : Number(r.audio_ms),
      error: r.error ? String(r.error) : null,
      updatedAt: r.updated_at ? new Date(Number(r.updated_at)).toISOString() : null,
      finishedAt: r.finished_at ? new Date(Number(r.finished_at)).toISOString() : null,
    }
    if (summary[st] !== undefined) summary[st]++
    summary.total++
    if (isPendingStatus(st)) {
      const at = Number(r.created_at) || 0
      if (oldestOpen === null || at < oldestOpen) oldestOpen = at
    }
  }
  let queueAhead = 0
  if (oldestOpen !== null) {
    try {
      const q = await env.DB.prepare(SQL_QUEUE_AHEAD).bind(oldestOpen).first()
      queueAhead = Number(q && q.n) || 0
    } catch { /* 位次读不到就报 0：它是展示项，不是判定项 */ }
  }
  const quota = await quotaLeft(env, code, now)
  const storage = await storageState(env, code)
  let campaign = null
  try {
    const c = await env.DB.prepare(SQL_CAMPAIGN_FOR_BOOK).bind(code, bookId, campaignMonth(now)).first()
    if (c) campaign = { id: c.id, status: c.status, chaptersTotal: c.chapters_total, chaptersDone: c.chapters_done, voice: c.voice, month: c.month }
  } catch { /* fail-open：campaign 是展示项 */ }
  const campaignQuota = await campaignQuotaLeft(env, code, campaignMonth(now))
  return json(cors, {
    ok: true, bookId, chapters, summary,
    queue: { ahead: queueAhead, position: queueAhead + 1 },
    quota, storage, campaign, campaignQuota,
  }, 200, { 'Cache-Control': NO_STORE })
}

/**
 * 读这本书的音频就绪索引 → withAudio 章 id 的 Set。
 * 读不到/坏 JSON → null（调用方据此保守回退旧行为，**不**凭空判 stale）。
 * 2026-12-29：给 genSubmit 判「done 但索引里没有音频」用。
 */
async function readWithAudioSet(env, code, bookId) {
  try {
    const obj = await env.AUDIO.get(audioObjectKey(code, bookId, INDEX_FILE))
    if (!obj) return new Set()
    const idx = JSON.parse(await obj.text())
    const arr = Array.isArray(idx && idx.withAudio) ? idx.withAudio : []
    return new Set(arr.map(String))
  } catch (e) {
    console.error('gen submit index read failed:', e && e.message)
    return null
  }
}

/** POST /api/gen/book/<bookId> —— 提交章节（写表 ＋ 立即返回；首章起跑 ≤60 s） */
async function genSubmit(request, env, cors, code, bookId, now) {
  let payload
  try { payload = await request.json() } catch { return json(cors, { error: 'invalid json' }, 400) }
  const want = payload && payload.chapters
  if (!Array.isArray(want) || want.length === 0) {
    return json(cors, { error: 'chapters must be a non-empty array' }, 400)
  }
  if (want.length > DAILY_CHAPTERS) {
    return json(cors, { error: 'too many chapters in one request', max: DAILY_CHAPTERS }, 400)
  }
  const ids = []
  for (const v of want) {
    const id = String(v || '')
    if (!CHAPTER_ID_RE.test(id)) return json(cors, { error: 'invalid chapterId', chapterId: id }, 400)
    if (!ids.includes(id)) ids.push(id)
  }

  const body = await readBookBody(env, code, bookId)
  if (body === null) return json(cors, { error: 'book not found', bookId }, 404)
  if (body && body.error) return json(cors, { error: body.error }, 500)
  if (body && body.bad) return json(cors, { error: 'book body is not valid json' }, 500)

  // 逐章判：不在书里 / 超章长上限 → skipped；可提交的按 (是否已有行) 分流
  let existing = []
  try {
    existing = ((await env.DB.prepare(SQL_TASKS_FOR_BOOK).bind(code, bookId).all()).results) || []
  } catch (e) {
    console.error('gen submit read tasks failed:', e && e.message)
    return json(cors, { error: 'db read failed' }, 500)
  }
  const byId = new Map(existing.map((r) => [String(r.chapter_id), r]))

  const skipped = []
  const fresh = []
  const requeue = []
  const repurge = []
  // 只有真的要判 done 章时才去读索引（多数提交不碰 R2）；undefined = 还没读，null = 读失败
  let withAudioSet
  for (const id of ids) {
    const ch = chapterOfBook(body, id)
    if (!ch) { skipped.push({ chapterId: id, reason: 'unknown-chapter' }); continue }
    const chars = chapterCharCount(ch)
    if (chars === 0) { skipped.push({ chapterId: id, reason: 'empty-chapter' }); continue }
    if (chars > limitOf(env.AUDIO_GEN_MAX_CHAPTER_CHARS, MAX_CHAPTER_CHARS)) {
      skipped.push({ chapterId: id, reason: 'chapter-too-long', chars })
      continue
    }
    const prev = byId.get(id)
    const st = prev ? String(prev.status) : ''
    if (st === 'done') {
      if (withAudioSet === undefined) withAudioSet = await readWithAudioSet(env, code, bookId)
      // 索引里有音频（或索引读不到 → 保守按旧行为）→ already-done（幂等）
      if (!withAudioSet || withAudioSet.has(id)) {
        skipped.push({ chapterId: id, reason: 'already-done' })
        continue
      }
      // 索引里确实没有这一章：done 行是坏账 → 允许重新入队（heal，走 SQL_TASK_HEAL_DONE）
      repurge.push({ chapterId: id, chars, title: ch.title, createdAt: Number(prev.created_at) || 0, heal: true })
      continue
    }
    if (st === 'pending') { skipped.push({ chapterId: id, reason: 'already-queued' }); continue }
    if (st === 'running') { skipped.push({ chapterId: id, reason: 'already-running' }); continue }
    if (st === 'failed') { requeue.push({ chapterId: id, chars }); continue }
    if (st === 'purged') {
      // 清空后再生成（D25-f）：同一行改回 pending ＝ 「重新排队」；带上它的创建日供配额算
      repurge.push({ chapterId: id, chars, title: ch.title, createdAt: Number(prev.created_at) || 0, heal: false })
      continue
    }
    fresh.push({ chapterId: id, chars, title: ch.title })
  }

  // 配额闸：全有或全无。两笔账：
  //   ① **新增行**（fresh）—— 一行一章，占今天的格子；
  //   ② **清空后重提**（repurge）—— SQL_TASK_REPURGE 会把那一行的 `created_at` 重置到今天，
  //      所以它今天也要占一格。创建日**已经在今天**的那些行，`SQL_QUOTA_SUM` 早就把它们算进
  //      used 了，不能再算一遍（否则「今天生成的、清空后又想生成」会被自己的旧格子挡死）。
  //   「重提失败的章」（requeue）不吃配额：同一行、同一创建日、本来就算过了。
  const quota = await quotaLeft(env, code, now)
  const from = dayStart(now)
  const recharge = repurge.filter((c) => c.createdAt < from)
  const newChapters = fresh.length + recharge.length
  const newChars = fresh.reduce((a, c) => a + c.chars, 0) + recharge.reduce((a, c) => a + c.chars, 0)
  if (newChapters > 0 && (newChapters > quota.chaptersLeft || newChars > quota.charsLeft)) {
    return json(cors, {
      error: 'daily quota exceeded',
      requested: { chapters: newChapters, chars: newChars },
      chaptersLeft: quota.chaptersLeft,
      charsLeft: quota.charsLeft,
    }, 403)
  }

  // 账号存储闸（1 GiB）：与上传端点同一个 `storageState` 口径。满了就**不收** —— 收了也会在起跑前
  // 被下面那道闸跳掉，提前回 403 才能让用户当场知道该去清空哪本书（而不是等一分钟看它不动）。
  const storage = await storageState(env, code)
  if (storage.full) {
    return json(cors, {
      error: 'audio storage limit reached',
      used: storage.usedBytes,
      limit: storage.limitBytes,
    }, 403)
  }

  const queued = []
  for (const c of fresh) {
    try {
      const r = await env.DB.prepare(SQL_TASK_INSERT)
        .bind(code, bookId, c.chapterId, c.title, c.chars, now, now).run()
      if (r && r.meta && r.meta.changes) queued.push({ chapterId: c.chapterId, chars: c.chars })
      else skipped.push({ chapterId: c.chapterId, reason: 'already-queued' })
    } catch (e) {
      console.error('task insert failed:', e && e.message)
      return json(cors, { error: 'db write failed' }, 500)
    }
  }
  const requeued = []
  for (const c of requeue) {
    try {
      const r = await env.DB.prepare(SQL_TASK_REQUEUE).bind(now, code, bookId, c.chapterId).run()
      if (r && r.meta && r.meta.changes) requeued.push({ chapterId: c.chapterId, chars: c.chars })
      else skipped.push({ chapterId: c.chapterId, reason: 'already-done' })
    } catch (e) {
      console.error('task requeue failed:', e && e.message)
    }
  }
  // 清空后重提（D25-f）＋ done 坏账自愈（2026-12-29）：与失败重提**同一个回执字段**
  // （前端那句「重新排队 N 章」对两者都对）
  for (const c of repurge) {
    try {
      const sql = c.heal ? SQL_TASK_HEAL_DONE : SQL_TASK_REPURGE
      const r = await env.DB.prepare(sql)
        .bind(c.title || '', c.chars, now, now, code, bookId, c.chapterId).run()
      if (r && r.meta && r.meta.changes) requeued.push({ chapterId: c.chapterId, chars: c.chars })
      else skipped.push({ chapterId: c.chapterId, reason: 'already-queued' })
    } catch (e) {
      console.error('task repurge failed:', e && e.message)
    }
  }

  const after = await quotaLeft(env, code, now)
  return json(cors, {
    ok: true, bookId, queued, requeued, skipped,
    quota: after,
    note: 'queued; first chapter starts within ~60s',
  })
}

// ── cron 巡检（D24-b／c）────────────────────────────────────────────────────

/**
 * 一个 tick：① 回收僵尸 ② 领任务（D1 原子认领）③ 跑章（串行、同一账号、≤K 章）④ 写死。
 * **恒不抛**（cron 里抛出去只会留一条噪音日志）：出错记 console.error 并如实回计数。
 * @param {object} opts  { fetchImpl?, limitK? }（自检注入用）
 */
export async function runAudioGenTick(env, now = Date.now(), opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const limitK = Number.isFinite(opts.limitK) ? opts.limitK : K_PER_TICK
  const out = { recycled: 0, dead: 0, chapters: [], claimed: 0, done: 0, failed: 0 }

  // ① 回收僵尸（心跳超 5 分钟）：还有额度回 pending，用尽转 failed
  try {
    const a = await env.DB.prepare(SQL_RECYCLE_RETRY)
      .bind('worker died mid-chapter (stale heartbeat)', now, now - STALE_MS, MAX_ATTEMPTS).run()
    out.recycled = Number(a && a.meta && a.meta.changes) || 0
    const b = await env.DB.prepare(SQL_RECYCLE_DEAD)
      .bind('worker died mid-chapter (attempts exhausted)', now, now - STALE_MS, MAX_ATTEMPTS).run()
    out.dead = Number(b && b.meta && b.meta.changes) || 0
  } catch (e) {
    console.error('audio gen recycle failed:', e && e.message)
  }

  // ② 领第一枚 —— 它定义了本 tick 的账号（D24-c：一个 tick 一个账号、串行）
  let first
  try {
    first = await env.DB.prepare(SQL_NEXT_PENDING).first()
  } catch (e) {
    console.error('audio gen claim read failed:', e && e.message)
    return out
  }
  if (!first) return out
  const code = String(first.code)

  // 存量存储闸（1 GiB）：满了就**这一 tick 整个不跑**（任务留 pending，用户清空某本书的音频后
  // 下一 tick 自动续上）。跑到一半才失败＝白烧 DeepInfra 的字符钱，而且那章还得整个重跑。
  // `storageState` 自己 fail-open（列举失败回 full:false）；这里再兜一层，别让一次抖动杀掉巡检。
  try {
    const storage = await storageState(env, code)
    if (storage.full) { out.stopped = 'storage-full'; out.storage = storage; return out }
  } catch (e) {
    console.error('audio gen storage check failed (fail-open):', e && e.message)
  }

  const wall0 = Date.now()
  const bookCache = new Map()
  let spent = 5 // 回收 2 条 + 书体读 1 次 + 存储列举 1–2 页的余量
  let tried = 0

  // 待跑清单一次读一小把（limitK + 3 留重领被抢的余量）；**本 tick 试过的章跳过** ——
  // 否则失败回 pending 后会被同一次 invocation 立刻再领（3 次重试在一个 tick 内烧光）。
  let cands = []
  try {
    const r = await env.DB.prepare(SQL_PENDING_FOR_LIST).bind(code, limitK + 3).all()
    cands = (r && r.results) || []
  } catch (e) {
    console.error('audio gen pending list failed:', e && e.message)
    return out
  }

  /** 「bookId/chapterId」——本 tick 已领过的标记（含失败回 pending 的那一枚） */
  const seen = new Set()

  for (const task of cands) {
    if (out.claimed >= limitK) { out.stopped = 'tick-limit'; break }
    if (Date.now() - wall0 > TICK_WALL_BUDGET_MS) { out.stopped = 'wall-budget'; break }

    const bookId = String(task.book_id)
    const chapterId = String(task.chapter_id)
    const sig = bookId + '/' + chapterId
    if (seen.has(sig)) continue

    // 子请求预算：块数上界 = ceil(字符 ÷ 9,000) + 1；每章另有 6 次固定开销（认领／心跳／
    // 三次 R2 写／一次索引读）。Free 是 50/invocation —— 逼近就先停，余下留给下一 tick。
    const blocksEst = Math.ceil((Number(task.char_count) || 0) / BLOCK_CHARS) + 1
    if (tried > 0 && spent + blocksEst + 6 > SUBREQ_BUDGET) { out.stopped = 'subreq-budget'; break }
    tried++

    // 原子认领：只有 pending 能被领 → changes=0 说明被别人抢先（cron 可重叠）
    let claimed = 0
    try {
      const r = await env.DB.prepare(SQL_CLAIM).bind(now, now, now, code, bookId, chapterId).run()
      claimed = Number(r && r.meta && r.meta.changes) || 0
    } catch (e) {
      console.error('audio gen claim failed:', e && e.message)
      break
    }
    spent++
    if (!claimed) continue
    out.claimed++
    seen.add(sig)

    const beat = async () => {
      spent++
      try {
        await env.DB.prepare(SQL_HEARTBEAT).bind(Date.now(), Date.now(), code, bookId, chapterId).run()
      } catch (e) {
        console.error('audio gen heartbeat failed:', e && e.message)
      }
    }

    const rec = await processOne(env, code, bookId, chapterId, { fetchImpl, bookCache, beat })
    spent += 3 // R2 写：mp3 ＋ timings ＋ index
    out.chapters.push({ bookId, chapterId, ok: rec.ok, error: rec.error || null, bytes: rec.bytes || 0 })
    if (rec.ok) out.done++
    else out.failed++
  }

  return out
}

/**
 * 跑一枚已认领的任务：读书体 → 合成 → 写 mp3／timings／index → 标记 done。
 * 失败按 SQL_TASK_FAIL 处理（≤3 次回 pending）。恒不抛。
 */
async function processOne(env, code, bookId, chapterId, ctx) {
  const fail = async (error) => {
    try {
      await env.DB.prepare(SQL_TASK_FAIL)
        .bind(MAX_ATTEMPTS, String(error).slice(0, 300), Date.now(), code, bookId, chapterId).run()
    } catch (e) {
      console.error('audio gen mark-fail failed:', e && e.message)
    }
    return { ok: false, error }
  }

  let body = ctx.bookCache.get(bookId)
  if (body === undefined) {
    body = await readBookBody(env, code, bookId)
    ctx.bookCache.set(bookId, body)
  }
  if (body === null) return fail('book body missing')
  if (body && body.error) return fail(body.error)
  if (body && body.bad) return fail('book body is not valid json')

  const ch = chapterOfBook(body, chapterId)
  if (!ch) return fail('chapter not in book body')
  if (!ch.paras.length) return fail('empty chapter')

  const synth = await synthesizeChapter({
    env, paras: ch.paras, paraIds: ch.paraIds, chapterId,
    voice: DEFAULT_VOICE, speed: DEFAULT_SPEED,
    fetchImpl: ctx.fetchImpl,
    onBlock: ctx.beat,
  })
  if (!synth.ok) return fail(synth.error)

  const chKey = (f) => audioObjectKey(code, bookId, f)
  try {
    await env.AUDIO.put(chKey(chapterId + '.mp3'), synth.mp3, { httpMetadata: { contentType: 'audio/mpeg' } })
    await env.AUDIO.put(chKey(chapterId + '.timings.json'), JSON.stringify(synth.timings), {
      httpMetadata: { contentType: 'application/json' },
    })
  } catch (e) {
    return fail('storage write failed: ' + String((e && e.message) || e))
  }

  // 索引最后写：mp3／timings 没到齐就翻，等于把「还没传完」当就绪播给用户（点下去 404）
  try {
    let index = null
    const idxObj = await env.AUDIO.get(chKey(INDEX_FILE))
    if (idxObj) { try { index = JSON.parse(await idxObj.text()) } catch { index = null } }
    const merged = mergeAudioIndex(index, chapterId, bookId)
    await env.AUDIO.put(chKey(INDEX_FILE), JSON.stringify(merged), {
      httpMetadata: { contentType: 'application/json' },
    })
  } catch (e) {
    return fail('index write failed: ' + String((e && e.message) || e))
  }

  const fin = Date.now()
  try {
    await env.DB.prepare(SQL_TASK_DONE)
      .bind(fin, fin, fin, synth.mp3.length, Math.round(synth.timings.duration * 1000), code, bookId, chapterId)
      .run()
  } catch (e) {
    return fail('db mark-done failed: ' + String((e && e.message) || e))
  }
  return { ok: true, bytes: synth.mp3.length, audioMs: Math.round(synth.timings.duration * 1000) }
}
