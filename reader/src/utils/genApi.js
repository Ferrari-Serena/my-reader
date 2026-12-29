/**
 * 第 17 步块 D · 服务端合成（块 C）的**客户端**：提交章节 / 查进度 / 清空该书音频。
 *
 *   POST /api/gen/book/<bookId>   { chapters: [...] } → { queued, requeued, skipped, quota }
 *   GET  /api/gen/book/<bookId>                      → { chapters, summary, queue, quota }
 *   DELETE /api/book/<bookId>/audio                  → 清空该书音频（D25；**不是**删书路由）
 *
 * 为什么放 `utils/`（主包）而不是 `src/generate/`：「这本书有没有章在排队」是**播放器每次
 * 开书都要问一次**的请求（pending 热切），而主包**不许静态引 `src/generate/`**（体积 ＋
 * lamejs 的 LGPL 边界，见 `verify-generate.mjs` 的卫生断言）。本文件只做「请求 ＋ 纯判定」，
 * 与 `utils/audioCloud.js` 同姿态：**恒不抛**，拿不到就退回「没有在跑」，绝不自己编状态。
 *
 * 口径只在两处：服务端契约（`worker/src/audiogen.js`）与本文件。UI 文案与三态判定都走这里，
 * 免得 My Books 常驻条、生成页、播放器各写一套慢慢漂开。
 *
 * ⚠️ **URL 一律不含 code**（D16）：租户由会话反推；未登录 401、账号没认领主码 403。
 */
import { AUDIO_ROUTE } from './audioCloud.js'

export const GEN_ROUTE = '/api/gen/book/'
/** 单次请求超时（提交与状态都用它；清空也一样 —— 都是小请求） */
export const GEN_TIMEOUT_MS = 10000

/**
 * 阅读器「云端就绪 → 就地热切」的轮询节拍（§13.2：5–10 s）。
 * 章内那块 GenAudioPanel 撤掉之后（第 17 步块 D-1），这条轮询由 `ReaderView` 用本模块跑。
 */
export const GEN_POLL_MS = 6000
/** 一次提交最多几章 —— 与 worker 的 `DAILY_CHAPTERS` **同值手抄**（超了服务端回 400） */
export const MAX_CHAPTERS_PER_SUBMIT = 5
/** 章 id 形状 —— 与 worker 的 `CHAPTER_ID_RE` 同形（`ch-01` / `ch-100`） */
export const CHAPTER_ID_RE = /^ch-\d+$/

export function genStatusPath(bookId) { return `${GEN_ROUTE}${encodeURIComponent(bookId)}` }
/** D25 的「清空该书音频」路径 —— 走**音频**路由，不是 `/api/sync/book/…`（那条连正文一起删） */
export function clearBookAudioPath(bookId) { return `${AUDIO_ROUTE}${encodeURIComponent(bookId)}/audio` }

export function isValidChapterId(id) { return CHAPTER_ID_RE.test(String(id || '')) }

// ── 纯逻辑① 勾选 → 载荷 ─────────────────────────────────────────────────────

/**
 * 章节多选 → 提交载荷（D21-c 的「单章／多章／区间」最终都归到这里）。
 * 去重、丢掉形状不对的、按上限截断（服务端也会挡，这里先挡是为了**别让用户白等一个 400**）。
 */
export function selectionPayload(chapterIds) {
  const picked = []
  let dropped = 0
  for (const raw of Array.isArray(chapterIds) ? chapterIds : []) {
    const id = String(raw || '')
    if (!isValidChapterId(id)) { dropped++; continue }
    if (picked.includes(id)) continue
    if (picked.length >= MAX_CHAPTERS_PER_SUBMIT) { dropped++; continue }
    picked.push(id)
  }
  if (!picked.length) return { ok: false, chapters: [], dropped, error: '请至少勾选一章' }
  return { ok: true, chapters: picked, dropped }
}

/** 连续区间（D21-c 的「区间」）：给两个端点章 id → 中间全部（含端点）；端点认不出 → [] */
export function rangeSelection(chapters, fromId, toId) {
  const ids = (Array.isArray(chapters) ? chapters : []).map((c) => String((c && c.id) || ''))
  const a = ids.indexOf(String(fromId || ''))
  const b = ids.indexOf(String(toId || ''))
  if (a < 0 || b < 0) return []
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  return ids.slice(lo, hi + 1)
}

// ── 纯逻辑② 状态归一（形状坏 → 空壳，不妄断）───────────────────────────────

function num(v, dflt = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}

/** 额度归一：`chaptersLeft` 认不出就是 null（UI 写「稍后可见」，不编数字） */
export function normalizeQuota(q) {
  const o = (q && typeof q === 'object' && !Array.isArray(q)) ? q : {}
  return {
    chaptersLeft: o.chaptersLeft === null || o.chaptersLeft === undefined ? null : num(o.chaptersLeft, 0),
    charsLeft: o.charsLeft === null || o.charsLeft === undefined ? null : num(o.charsLeft, 0),
    chaptersUsed: num(o.chaptersUsed),
    charsUsed: num(o.charsUsed),
    unknown: !!o.unknown,
  }
}

/**
 * 账号**存储**归一（与「额度」是两条账）：`{ usedBytes, limitBytes, full }`。
 * 服务端读不到用量时回 `usedBytes: -1`、`full: false`（fail-open）—— 这里**照实留 -1**，
 * 让 UI 说「不知道」，**不编 0**（0 会被读成「一点都没占」）。旧 worker 没这个字段 → 全 -1。
 */
export function normalizeStorage(s) {
  const o = (s && typeof s === 'object' && !Array.isArray(s)) ? s : {}
  return {
    usedBytes: num(o.usedBytes, -1),
    limitBytes: num(o.limitBytes, -1),
    full: !!o.full,
  }
}

/** 字节数 → 人话（KB／MB／GB）；不知道（-1）回空串，免得拼出「-1 B」 */
export function formatBytes(n) {
  const v = num(n, -1)
  if (!(v >= 0)) return ''
  if (v < 1024) return `${Math.round(v)} B`
  const units = ['KB', 'MB', 'GB']
  let x = v
  let i = -1
  do { x /= 1024; i++ } while (x >= 1024 && i < units.length - 1)
  return `${x >= 100 ? Math.round(x) : x.toFixed(1)} ${units[i]}`
}

/** `GET` 的答复 → 归一形态（章表 ＋ 汇总 ＋ 队列 ＋ 额度） */
export function normalizeGenStatus(body, bookId = '') {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  const raw = (b.chapters && typeof b.chapters === 'object' && !Array.isArray(b.chapters)) ? b.chapters : {}
  const chapters = {}
  for (const [id, v] of Object.entries(raw)) {
    const row = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}
    chapters[String(id)] = {
      status: String(row.status || ''),
      title: String(row.title || ''),
      chars: num(row.chars),
      attempts: num(row.attempts),
      error: row.error ? String(row.error) : null,
      // 「我的 · 最近任务」要按服务端时间排序（服务端每行已回这两个字段）
      updatedAt: row.updatedAt ? String(row.updatedAt) : null,
      finishedAt: row.finishedAt ? String(row.finishedAt) : null,
    }
  }
  const s = (b.summary && typeof b.summary === 'object') ? b.summary : {}
  const q = (b.queue && typeof b.queue === 'object') ? b.queue : {}
  return {
    bookId: String(b.bookId || bookId || ''),
    chapters,
    summary: {
      total: num(s.total), pending: num(s.pending), running: num(s.running),
      done: num(s.done), failed: num(s.failed),
    },
    queue: { ahead: num(q.ahead), position: num(q.position) },
    quota: normalizeQuota(b.quota),
    storage: normalizeStorage(b.storage),
    /** 整本 campaign（W11-5b）：旧 worker 没这个字段 → null，不编一个空任务 */
    campaign: normalizeCampaign(b.campaign),
    /** 月度整本额度（worker 回 campaignQuota；旧 worker 没这个字段 → null，不编数字） */
    campaignQuota: normalizeCampaignQuota(b.campaignQuota),
  }
}

/** `POST` 的答复 → 归一形态（三份名单 ＋ 额度） */
export function normalizeSubmit(body) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  const list = (v) => (Array.isArray(v) ? v : []).map((x) => ({
    chapterId: String((x && x.chapterId) || ''),
    reason: String((x && x.reason) || ''),
    chars: num(x && x.chars),
  }))
  return { queued: list(b.queued), requeued: list(b.requeued), skipped: list(b.skipped), quota: normalizeQuota(b.quota) }
}

/** `DELETE` 的答复 → 归一形态 */
export function normalizeClear(body) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  return {
    ok: b.ok !== false,
    bookId: String(b.bookId || ''),
    removedAudioObjects: num(b.removedAudioObjects, -1),
    indexCleared: !!b.indexCleared,
    /** 被作废成 `purged` 的任务行数（D25-f）。-1 ＝ 回执里没有这个字段，**不编数字** */
    tasksPurged: num(b.tasksPurged, -1),
  }
}

// ── 纯逻辑③ 章级状态（生成页勾选 ＋ 播放器提示共用）──────────────────────────

export const CH_STATE = {
  ready: 'ready',      // 索引里有音频 —— 能播就是能播
  running: 'running',  // 服务端正在跑这一章
  queued: 'queued',    // 排队中
  failed: 'failed',    // 跑挂了（可重新提交，不重复扣额度）
  stale: 'stale',      // 队列行说 done，但索引里**没有**音频
  todo: 'todo',        // 从没提交过
  tooLong: 'tooLong',  // 单章字符超过上限（§13.8 ② 尾部口径）—— 服务端**一定**跳过，生成页先停
}

/**
 * 章级状态。优先级：**先看索引**（有音频就是 ready，别被队列行抢），再看队列行。
 *
 * `purged`（服务端 D25-f 已裁 A）：清空该书音频时，该书 `done`／`failed` 的行被**改成**
 * `purged`（行不删，配额靠行记）⇒ 这一章回到「可重新生成」，映射到 `todo`（可勾、可提）。
 *
 * `stale`（行说 done、音频没了）现在**正常路径上不会再出现**了（有 `purged` 兜住）；留着它
 * 是给两种情况当安全网：① 清空时 D1 抖了、作废没跑成；② 接口新旧不一致的窗口期。
 * 真出现也不妄断：当作「**可重新生成**」，绝不当「已生成」—— 否则播放器会去点一个并不
 * 存在的 mp3（服务端此时仍会判 already-done，属于已知的降级）。
 */
export function chapterGenState(row, hasAudio) {
  if (hasAudio) return CH_STATE.ready
  const st = String((row && row.status) || '')
  if (st === 'pending') return CH_STATE.queued
  if (st === 'running') return CH_STATE.running
  if (st === 'failed') return CH_STATE.failed
  if (st === 'purged') return CH_STATE.todo
  if (st === 'done') return CH_STATE.stale
  return CH_STATE.todo
}

/** 这一章现在能不能勾（todo／stale／failed 可以；已就绪、排队中、在跑的不行） */
export function chapterSelectable(state) {
  return state === CH_STATE.todo || state === CH_STATE.stale || state === CH_STATE.failed
}

/** 单章字符上限 —— 与 worker 的 `MAX_CHAPTER_CHARS` **同值手抄**（超了服务端一定跳过，UI 先停） */
export const MAX_CHAPTER_CHARS = 40000

/**
 * 生成页里一章的**最终**状态：长度失控的章**先停**（§13.8 ② 尾部口径：单章 > 40,000 字符
 * 明确停 ＋ 给可读原因），其余原样走 `chapterGenState`。
 * 为什么在这里停：这一类章**永远**生成不出来（不是「这次失败、可以重试」），让它可勾只会
 * 换来一句「跳过（这一章太长）」—— 那是白等一个来回。
 *
 * 顺序照 `chapterGenState` 的老口径：**先看索引** —— 已经生成出来的长章（生成上限之前产的）
 * 仍然是「已生成」，不能因为长度反过来把它说成不能生成。
 */
export function chapterRowState(row, hasAudio, chars) {
  if (hasAudio) return CH_STATE.ready
  if (num(chars) > MAX_CHAPTER_CHARS) return CH_STATE.tooLong
  return chapterGenState(row, hasAudio)
}

/** 章级状态 → 徽标文字（生成页的章节表；**一份**，别处要用就引这里） */
export const CH_STATE_LABEL = {
  [CH_STATE.ready]: '已生成',
  [CH_STATE.running]: '合成中',
  [CH_STATE.queued]: '排队中',
  [CH_STATE.failed]: '失败',
  [CH_STATE.stale]: '未生成',
  [CH_STATE.todo]: '未生成',
  [CH_STATE.tooLong]: '太长',
}

/** 这一章此刻在排队／生成中吗（播放器据此显示 pending ＋ 轮询热切） */
export function isChapterPending(gen, chapterId) {
  const row = gen && gen.chapters && gen.chapters[String(chapterId || '')]
  const st = String((row && row.status) || '')
  return st === 'pending' || st === 'running'
}

// ── 纯逻辑④ 文案（D21-e／f／g／l）───────────────────────────────────────────

/**
 * My Books 的入口三态 ＋ 常驻条（D21-b／f／m）。返回 `{ kind, label, done, total, busy }`：
 *   `none`    非 BYO 书（公开书不给生成入口，D21-i）
 *   `login`   未登录（点了一律引导登录，D21-j）
 *   `start`   一章音频都没有 → 「去生成音频 →」
 *   `busy`    有章在排队／跑 → 「生成中 2/5 · 点看进度」（D21-f 的三态之一）
 *   `partial` 有音频、此刻没在跑 → 「已生成 3/10 章 · 继续生成」
 * `done` ＝ 已就绪章数（索引 withAudio），`total` ＝ 这本书的章数。
 */
export function genEntryState({ isByo, loggedIn, chapterCount, withAudioCount, summary } = {}) {
  if (!isByo) return { kind: 'none', label: '', done: 0, total: 0, busy: 0 }
  if (!loggedIn) return { kind: 'login', label: '登录后可生成云端音色', done: 0, total: 0, busy: 0 }
  const total = Math.max(0, num(chapterCount))
  const done = Math.max(0, num(withAudioCount))
  const busy = Math.max(0, num(summary && summary.pending)) + Math.max(0, num(summary && summary.running))
  if (busy > 0) return { kind: 'busy', label: `生成中 ${done}/${done + busy} · 点看进度`, done, total, busy }
  if (done > 0) {
    const left = Math.max(0, total - done)
    return {
      kind: 'partial', done, total, busy: 0,
      label: left > 0 ? `已生成 ${done}/${total} 章 · 继续生成` : `已生成 ${done}/${total} 章 · 重新生成或清空`,
    }
  }
  return { kind: 'start', label: '去生成音频 →', done: 0, total, busy: 0 }
}

/**
 * My Books 页面级常驻条的文案（D21-b／e／m）：不点生成也能读（默认朗读走浏览器 TTS，偏机械音）
 * → 封面下方可以生成更自然的云端音色 → 体验期免费 → 单账号每日限额（**不写死 5 章**；
 * 剩余额度在生成页）。与 `GEN_PAGE_NOTES` 同一姿态：文案只有这一份，书架页只负责画。
 */
export const SHELF_NOTE_LINES = [
  '不点生成也能读：默认朗读走浏览器 TTS（机械音）。',
  '每本书封面下方，可以生成更自然的云端音色（体验期免费）。',
  '单账号每日限额 —— 剩余额度在生成页。',
]
/** 常驻条收起来之后的那一行小字（D21-m：**首次展开**，之后收成一行） */
export const SHELF_NOTE_COLLAPSED = '默认朗读是机械音；封面下方的「去生成音频」可以生成更自然的云端音色（体验期免费）。'

// ── 纯逻辑⑤ 书级入口的取数（书架页：本机缓存 ＋ 服务端台账）──────────────────

/** 索引里的「已就绪」章数（`withAudio` 条数；形状坏 → 0，不妄断） */
export function withAudioCount(index) {
  return Array.isArray(index && index.withAudio) ? index.withAudio.length : 0
}

/**
 * 书架这一格要不要去拉一次**真索引**（D21-f 的「已生成 x/y 章」要准，本机缓存却可能旧）。
 *
 * `cached` ＝ 本机缓存里这本书的已就绪章数（没缓存 = null）；服务端台账的 `done` 是同一件事的
 * 另一个下界（`done` 行 ⇒ 那一章有音频；清空过的行是 `purged`、不算在内）。两个下界**对不上**
 * 就说明手上这份旧了（别的设备刚生成完 ／ 这本清空过）→ 拉一次真的。两个都是 0
 * （从没生成过、也没缓存）⇒ 不必拉：0 就是 0。
 */
export function shelfIndexStale(summary, cached) {
  const done = Math.max(0, num(summary && summary.done))
  if (cached === null || cached === undefined) return done > 0
  return done !== Math.max(0, num(cached))
}

/** 入口三态 → 点它去哪儿（未登录 → 登录页登录后回到这本书的生成页，§2.2-4） */
export function genEntryTo(kind, bookId) {
  const id = String(bookId || '')
  if (kind === 'login') return `/register?mode=signin&next=/generate/${id}`
  return `/generate/${id}`
}

/** 常驻条折叠态的落点（本机记忆，D21-m）—— 一个「看过了」标记 ＋ 用户手动开合的选择 */
export const SHELF_NOTE_KEYS = { seen: 'reader-gen-note-seen', open: 'reader-gen-note-open' }

/**
 * 这次该展开还是收起（D21-m：**首次展开**，读过一次之后默认收起）。用户手动开合过就以那个
 * 为准（`open` 键在 ＝ 用户点过）。恒不抛：读不到 localStorage（隐私模式）一律当「首次」→ 展开。
 */
export function loadShelfNoteOpen(storage = globalThis.localStorage) {
  const get = (k) => { try { return storage ? storage.getItem(k) : null } catch { return null } }
  const open = get(SHELF_NOTE_KEYS.open)
  if (open !== null && open !== undefined) return open === '1'
  return get(SHELF_NOTE_KEYS.seen) === null
}

/** 记住「看过了」——「首次展开」只给一次；恒不抛 */
export function markShelfNoteSeen(storage = globalThis.localStorage) {
  try { if (storage) storage.setItem(SHELF_NOTE_KEYS.seen, '1') } catch { /* 不记忆也不影响阅读 */ }
}

/** 记住用户手动开合的选择；恒不抛 */
export function saveShelfNoteOpen(open, storage = globalThis.localStorage) {
  try { if (storage) storage.setItem(SHELF_NOTE_KEYS.open, open ? '1' : '0') } catch { /* 同上 */ }
}

/**
 * 每日额度**重置**口径（2026-10-09：与「存储空间」是两条账，别再混在一句话里说）。
 * 额度按 UTC 天重置 ＝ 北京时间早上 8 点；清空某本书的音频只腾**空间**、**不退**当天的额度。
 * 额度行／预算闸／403 三处共用，免得各写一句慢慢漂开（旧 D4 那句「想马上腾出额度…」就是这么错的）。
 */
export const QUOTA_RESET_NOTE = '额度每天北京时间 8 点重置，到点自动回满。'
/** 「空间 ≠ 额度」那句提醒（用户最容易误会的一处：以为清空音频能把额度拿回来） */
export const SPACE_VS_QUOTA_NOTE = '清空某本书的音频只腾出存储空间，不退还今天的额度。'

/** 剩余额度一句话（D21-e：**不写死具体章数**、也不承诺永久免费 —— 只写「体验期免费」） */
export function quotaLine(quota) {
  const q = normalizeQuota(quota)
  if (q.chaptersLeft === null) return '今日额度稍后可见（体验期免费，单账号每日限额）'
  if (q.chaptersLeft <= 0) return `今天的额度用完了 —— ${QUOTA_RESET_NOTE}`
  return `今天还可生成 ${q.chaptersLeft} 章（体验期免费，单账号每日限额）`
}

/**
 * 账号**存储**一句话（生成页；2026-10-09）。只有满了才出这句 —— 没满不占版面。
 * 读不到用量（服务端 fail-open 回 `usedBytes:-1`）时不编数字，只说满了。
 */
export function storageLine(storage) {
  const s = normalizeStorage(storage)
  if (!s.full) return ''
  const used = formatBytes(s.usedBytes)
  const limit = formatBytes(s.limitBytes)
  const bit = used && limit ? `（已用 ${used} ／ 上限 ${limit}）` : ''
  return `账号音频空间满了${bit} —— 生成会等你先腾出空间：在书架清空某本书的音频就能继续。`
}

/** 剩余额度的一句话（**只有数**，给生成页底部「本次将生成 N 章（今天剩余 M 章）」用） */
export function quotaLeftText(quota) {
  const q = normalizeQuota(quota)
  if (q.chaptersLeft === null) return '今天剩余额度稍后可见'
  if (q.chaptersLeft <= 0) return '今天的额度用完了'
  return `今天剩余 ${q.chaptersLeft} 章`
}

/** 排队位次一句话（只报服务端复读的真数字，不自算秒数 —— D21-g） */
export function queueLine(queue) {
  const ahead = Math.max(0, num(queue && queue.ahead))
  if (ahead === 0) return '正在生成你的章节（约 1–2 分钟／章）'
  return `前面还有 ${ahead} 个任务在排队（一次跑一章，约 1–2 分钟／章）`
}

/** 提交被跳过的原因 → 一句人话（服务端 `skipped[].reason` 的字典） */
export const SKIP_HINT = {
  'unknown-chapter': '这本书里没有这一章',
  'empty-chapter': '这一章没有正文',
  'chapter-too-long': '这一章太长，超过单章上限',
  'already-done': '已经有音频了',
  'already-queued': '已经在排队了',
  'already-running': '正在生成中',
}

export function skipReasonText(reason) {
  return SKIP_HINT[String(reason || '')] || '没有通过检查'
}

/** 提交结果 → 一句话（生成页顶部的反馈行） */
export function submitResultLine(data) {
  const d = normalizeSubmit(data)
  const parts = []
  if (d.queued.length) parts.push(`已排队 ${d.queued.length} 章`)
  if (d.requeued.length) parts.push(`重新排队 ${d.requeued.length} 章`)
  if (d.skipped.length) {
    const why = d.skipped[0] ? skipReasonText(d.skipped[0].reason) : ''
    parts.push(`跳过 ${d.skipped.length} 章${why ? `（${why}）` : ''}`)
  }
  return parts.length ? parts.join('，') : '没有可提交的章节'
}

/** 单章耗时口径（D21-l：约 1–2 分钟／章；**不是**前端自算进度） */
export const GEN_PACE_NOTE = '约 1–2 分钟／章；可以关掉页面，后端继续生成。'
/** 生成页常规说明三句（D21-l） */
export const GEN_PAGE_NOTES = [
  '体验期免费（单账号每日限额）。',
  GEN_PACE_NOTE,
  '生成的音频只存在你自己的账号空间，仅个人使用。',
]

// ── 纯逻辑⑥ 书级「清空该书音频」（第 17 步块 D 的 D4 ／ D25）────────────────────
// 服务端两道闸在 `worker/src/bookaudio.js`：还有章在跑 → 409（一个字都不清）；任务行作废没跑成
// → 503（也不清）。前端**不许**自己判「大概能清吧」—— 403／409／503 一律原样读回来、照实说。

/** 按钮上的字（书架书卡；**一份**，别处要用就引这里） */
export const CLEAR_AUDIO_LABEL = '清空该书音频'
/** 正在清空时按钮上的字 */
export const CLEAR_AUDIO_BUSY_LABEL = '清空中…'

/**
 * 提交没成 → 一句话。**403 有两张脸**，靠服务端的 `error` 码分开说 ——
 * 把「空间满了」说成「额度不够」会让用户去等明天（其实是去清空一本书的事）：
 *   · `daily quota exceeded`        → 今天的额度不够（按 UTC 天重置；清空音频不退额度）
 *   · `audio storage limit reached` → 账号音频空间满了（清空某本书的音频就能继续）
 * 视图只把 `error`／`used`／`limit` 交进来，文案一份放这儿。
 */
export function submitErrorText(result) {
  const r = result || {}
  if (r.status === 403 && String(r.error || '') === 'audio storage limit reached') {
    const used = formatBytes(r.used)
    const limit = formatBytes(r.limit)
    const bit = used && limit ? `（已用 ${used} ／ 上限 ${limit}）` : ''
    return `账号音频空间满了${bit} —— 在书架清空某本书的音频，就能继续生成。`
  }
  if (r.status === 403) return `今天的额度不够 —— 少勾几章，或明天再来。${QUOTA_RESET_NOTE}${SPACE_VS_QUOTA_NOTE}`
  if (r.status === 401) return '登录状态过期了，请重新登录再试。'
  if (!r.status) return '没提交成功（网络抖动），稍后再试。'
  return `没提交成功（HTTP ${r.status}），稍后再试。`
}

/**
 * 二次确认的原话（D4）。两件事必须写在这里、且只有这一份：
 *   ① **只删音频** —— 正文与笔记不动（不写清，用户不敢点）；
 *   ② 清空后这些章**可以重新生成**（D25-f 已把 `done`／`failed` 的行作废成 `purged`）。
 *   ③ 清空**只腾空间、不退额度**（2026-10-09 补：这是最容易被误会的一件事 —— 以为清空能把
 *      今天的额度拿回来再去生成；两条账各管各的，写在这里省得用户白点一趟）。
 */
export function clearAudioConfirm(title) {
  const name = String(title || '').trim() || '这本书'
  return `清空《${name}》的全部音频？\n\n只删音频 —— 正文与笔记不动；清空后这些章可以重新生成。\n注意：${SPACE_VS_QUOTA_NOTE}`
}

/**
 * 书卡上要不要出「清空该书音频」。`null` ＝ 不出：
 *   · 未登录：音频在账号里，未登录既看不见也删不掉；
 *   · 已知一章音频都没有（`withAudioCount` 不是正数）：没什么可清，别摆一个点了也白跑的按钮。
 * `clearing` ＝ 这一本正在清（按钮转「清空中…」并禁用）。
 */
export function clearEntryState({ loggedIn, withAudioCount, clearing } = {}) {
  if (!loggedIn) return null
  if (!(num(withAudioCount) > 0)) return null
  return { label: clearing ? CLEAR_AUDIO_BUSY_LABEL : CLEAR_AUDIO_LABEL, busy: !!clearing }
}

/**
 * 清空的结果 → 一句话（＋ 这句是「成了」还是「没成」）。每一档都要说清**动了什么、没动什么**：
 *   200 → 删了几个文件 ＋ 几章回到「未生成」（＝可再生成；回执里缺字段就不报数字，**不编**）；
 *   409 → 还有 N 章正在生成（取回执里的 `open`）—— 什么都没动；
 *   503 → 任务没作废掉，音频没动；
 *   其余 → 原样报 HTTP 码／网络，并声明「音频没动」。
 */
export function clearResultText(book, result) {
  const r = result || {}
  const d = r.data || {}
  const name = String((book && (book.title || book.id)) || '').trim() || '这本书'
  if (r.ok) {
    const bits = []
    if (num(d.removedAudioObjects, -1) >= 0) bits.push(`删掉 ${d.removedAudioObjects} 个音频文件`)
    if (num(d.tasksPurged, -1) >= 0) bits.push(`${d.tasksPurged} 章回到「未生成」（可再生成）`)
    return { ok: true, text: `已清空《${name}》的音频${bits.length ? '：' + bits.join('，') : ''}。正文与笔记没动。` }
  }
  if (r.status === 409) {
    const open = num(r.open, -1)
    return {
      ok: false,
      text: open > 0
        ? `《${name}》还有 ${open} 章正在生成 —— 等它们跑完再清空（现在什么都没动）。`
        : `《${name}》还有章正在生成 —— 等它们跑完再清空（现在什么都没动）。`,
    }
  }
  if (r.status === 503) return { ok: false, text: '任务没作废掉，音频没动 —— 稍后重试。' }
  if (r.status === 401) return { ok: false, text: '登录已过期 —— 重新登录后再清空（音频没动）。' }
  if (r.status === 403) return { ok: false, text: '账号状态不对，这次没清成（音频没动）—— 退出重登再试。' }
  if (r.status === 404) return { ok: false, text: '这本书不在你的账号里（音频没动）。' }
  if (!r.status) {
    return { ok: false, text: `网络没连上（${r.reason === 'timeout' ? '超时' : '网络'}），音频没动 —— 稍后重试。` }
  }
  return { ok: false, text: `没清成（HTTP ${r.status}），音频没动 —— 稍后重试。` }
}

// ── 纯逻辑⑦ 整本 campaign（W11-5b；契约见设计 §12.1）──────────────────────────
//
// 整本不是「一次勾 60 章」的普通提交：它是一条 hub 沙箱 job（campaign），进度从
// `GET /api/gen/book/<bookId>` 的 `campaign` 字段复读（`chaptersDone`／`chaptersTotal`）。
// 这里只做归一、判定与文案；UI 负责画，**不自算百分比／秒数**（与 D21-g 同一取向）。

/** 单本 campaign 硬上限 —— 与 worker 的 60 **同值手抄**（超了服务端回 400 TOO_MANY_CHAPTERS） */
export const CAMPAIGN_MAX_CHAPTERS = 60
/** 每账号每个自然月可开几本整本任务 —— 与 worker 的 3 **同值手抄** */
export const CAMPAIGN_MONTH_BOOKS = 3

/** `POST /api/gen/book/<bookId>/campaign`（建任务；同书同月已有 → 409） */
export function campaignPath(bookId) { return `${genStatusPath(bookId)}/campaign` }
/** `POST /api/gen/book/<bookId>/campaign/<campaignId>/cancel`（幂等） */
export function campaignCancelPath(bookId, campaignId) {
  return `${campaignPath(bookId)}/${encodeURIComponent(campaignId)}/cancel`
}

export const CAMPAIGN_STATUS = {
  queued: 'queued',       // 已建任务，等 hub 接手
  running: 'running',     // hub 沙箱在跑（可能已转正了前几章）
  done: 'done',           // 全部章转正完成
  failed: 'failed',       // 任务失败（已转正的章保留）
  cancelled: 'cancelled', // 用户取消（已转正的章保留）
  blocked: 'blocked',     // 转正校验没通过（checksum／路径／归属），任务停止
}

export const CAMPAIGN_STATUS_LABEL = {
  [CAMPAIGN_STATUS.queued]: '排队中',
  [CAMPAIGN_STATUS.running]: '生成中',
  [CAMPAIGN_STATUS.done]: '已完成',
  [CAMPAIGN_STATUS.failed]: '失败',
  [CAMPAIGN_STATUS.cancelled]: '已取消',
  [CAMPAIGN_STATUS.blocked]: '已停止',
}

/** 月度整本额度归一（§12.1 的 `quota:{booksUsed,booksLeft,month}`；形状坏 → null，不编 0） */
export function normalizeCampaignQuota(q) {
  const o = (q && typeof q === 'object' && !Array.isArray(q)) ? q : null
  if (!o) return null
  return { booksUsed: num(o.booksUsed), booksLeft: num(o.booksLeft), month: String(o.month || '') }
}

/**
 * campaign 归一（GET 的 `campaign` 与 POST 回执共用）。形状坏／没有 id → null：
 * 旧 worker 没这个字段时，UI 应当退回「没有整本任务」，而不是编一个空任务。
 * `chaptersDone` 封顶在 `chaptersTotal`（服务端累计值，前端不改写、只防「61/60」这种坏显示）。
 * `month`：GET 在顶层给，POST 只在 `quota.month` 里给 —— 后者兜底，不另编。
 */
export function normalizeCampaign(c) {
  const o = (c && typeof c === 'object' && !Array.isArray(c)) ? c : null
  if (!o) return null
  const id = String(o.id || o.campaignId || '')
  if (!id) return null
  const total = Math.max(0, num(o.chaptersTotal))
  const doneRaw = Math.max(0, num(o.chaptersDone))
  const q = normalizeCampaignQuota(o.quota)
  return {
    id,
    status: String(o.status || ''),
    bookId: String(o.bookId || ''),
    chaptersTotal: total,
    chaptersDone: total > 0 ? Math.min(doneRaw, total) : doneRaw,
    /** 失败章（设计 §12.1 的可选字段；当前 worker 还没回，缺省空表，不编） */
    failed: Array.isArray(o.failed) ? o.failed.map(String) : [],
    voice: String(o.voice || ''),
    month: String(o.month || (q && q.month) || ''),
    quota: q,
  }
}

// ── 错误码归一（§12.1 的字典；提交／取消共用）────────────────────────────────

/**
 * 回执 → 规范错误码。服务端的码**原样**留下（不吞、不改大小写），只补一处坑：
 * `409` 的 worker 回执是**已有任务本体**（`campaignId`／`status`／`chaptersTotal`…），
 * **没有** `error` 字段 —— 设计 §12.1 写的却是 `CAMPAIGN_EXISTS`，这里补上，文案才分得开。
 * `existsOn409:false` 给取消用（取消是幂等的，409 不代表「已有任务」）。
 */
export function campaignErrorCode(body, status, { existsOn409 = true } = {}) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  const code = String(b.error || '')
  if (code) return code
  return existsOn409 && num(status) === 409 ? 'CAMPAIGN_EXISTS' : null
}

/**
 * 失败回执 → 归一形态（`error`／`used`／`limit`／`quota`／`campaign`），提交与取消共用。
 *   · `used`／`limit`：403 `STORAGE_EXCEEDED` 要报「已用 X ／ 上限 Y」，缺省 -1（不编 0）；
 *   · `quota`：403 `CAMPAIGN_QUOTA_EXCEEDED` 的月度账（booksUsed／booksLeft／month）；
 *   · `campaign`：409 的已有任务本体 → 归一出来，UI 可以直接切去展示它，不必再拉一次。
 * 形状坏 → 全空壳（error null、数字 -1），**不抛**。
 */
export function normalizeCampaignError(body, status, options = {}) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  const st = num(status)
  const nested = (b.campaign && typeof b.campaign === 'object' && !Array.isArray(b.campaign)) ? b.campaign : null
  const existsOn409 = options.existsOn409 !== false
  const existing = nested || (existsOn409 && st === 409 ? b : null)
  return {
    error: campaignErrorCode(b, st, { existsOn409 }),
    used: num(b.used, -1),
    limit: num(b.limit, -1),
    quota: normalizeCampaignQuota(b.quota),
    campaign: normalizeCampaign(existing),
  }
}

/** 这条 campaign 还在排队／在跑吗（决定轮询要不要继续空转） */
export function campaignActive(campaign) {
  const st = String((campaign && campaign.status) || '')
  return st === CAMPAIGN_STATUS.queued || st === CAMPAIGN_STATUS.running
}

export function campaignStatusLabel(campaign) {
  const st = String((campaign && campaign.status) || '')
  return CAMPAIGN_STATUS_LABEL[st] || '状态未知'
}

/** 「已完成 x/y 章」——数字全部来自服务端，前端不补也不估 */
export function campaignProgressText(campaign) {
  const c = normalizeCampaign(campaign)
  if (!c) return ''
  return `已完成 ${c.chaptersDone}/${c.chaptersTotal} 章`
}

/** 状态一句人话（只描述服务端状态，不承诺时间） */
export function campaignNote(campaign) {
  const c = normalizeCampaign(campaign)
  if (!c) return ''
  switch (c.status) {
    case CAMPAIGN_STATUS.queued: return '任务已提交，正在排队。'
    case CAMPAIGN_STATUS.running: return '正在后台整本生成；关掉页面也会继续。'
    case CAMPAIGN_STATUS.done: return '整本生成已完成。'
    case CAMPAIGN_STATUS.cancelled: return '任务已取消 —— 已有音频的章保留。'
    case CAMPAIGN_STATUS.blocked: return '整本任务提前停止了 —— 已有音频的章保留，其余章可以逐章提交。'
    case CAMPAIGN_STATUS.failed: return '整本任务失败了 —— 已有音频的章保留，其余章可以逐章提交。'
    default: return '状态稍后刷新。'
  }
}

/**
 * 整本提交的勾选 → 载荷：去重、丢形状不对的、按 **60** 截断。
 * 不复用 `selectionPayload`（那条上限是 5，专给逐章提交）。
 */
export function campaignSelectionPayload(chapterIds) {
  const picked = []
  let dropped = 0
  for (const raw of Array.isArray(chapterIds) ? chapterIds : []) {
    const id = String(raw || '')
    if (!isValidChapterId(id)) { dropped++; continue }
    if (picked.includes(id)) continue
    if (picked.length >= CAMPAIGN_MAX_CHAPTERS) { dropped++; continue }
    picked.push(id)
  }
  if (!picked.length) return { ok: false, chapters: [], dropped, error: '没有可提交的章节' }
  return { ok: true, chapters: picked, dropped }
}

/** 错误码 → 一句人话（服务端 §12.1 的字典；未知码不吞，落到 HTTP 档） */
export const CAMPAIGN_ERROR_HINT = {
  TOO_MANY_CHAPTERS: `一次最多 ${CAMPAIGN_MAX_CHAPTERS} 章 —— 这本书超过整本生成上限。`,
  BAD_CHAPTER_ID: '章节编号不对 —— 刷新页面再试。',
  BAD_VOICE: '音色认不出来 —— 刷新页面再试。',
  EMPTY_CHAPTERS: '没有可提交的章节。',
  CAMPAIGN_EXISTS: '这本书本月已经有一个整本任务了 —— 同书同月只能有一个。',
  CAMPAIGN_QUOTA_EXCEEDED: `本月 ${CAMPAIGN_MONTH_BOOKS} 本的整本额度已经用完了 —— 按北京时间自然月重置。`,
}

/**
 * 整本提交没成 → 一句话。**403 有两张脸**（与逐章提交同一取向）：
 * `CAMPAIGN_QUOTA_EXCEEDED` 是本月 3 本的账；`STORAGE_EXCEEDED` 是账号音频空间的账。
 */
export function campaignErrorText(result) {
  const r = result || {}
  const code = String(r.error || '')
  /** 客户端先拦下的两种（没发请求）：别把它们说成「网络抖动」 */
  if (r.reason === 'bad-selection') return String(r.error || '没有可提交的章节。')
  if (r.reason === 'bad-input') return '这本书不在本机 —— 刷新页面再试。'
  if (code === 'STORAGE_EXCEEDED') {
    const used = formatBytes(r.used)
    const limit = formatBytes(r.limit)
    const bit = used && limit ? `（已用 ${used} ／ 上限 ${limit}）` : ''
    return `账号音频空间满了${bit} —— 在书架清空某本书的音频，就能继续。`
  }
  if (code && CAMPAIGN_ERROR_HINT[code]) return CAMPAIGN_ERROR_HINT[code]
  if (r.status === 409) return '这本书本月已经有一个整本任务了 —— 同书同月只能有一个；进度见上方。'
  if (r.status === 403) return '这次没提交成功（403：额度或空间不够）—— 稍后再试，或先腾空间。'
  if (r.status === 401) return '登录状态过期了，请重新登录再试。'
  if (!r.status) return `没提交成功（${r.reason === 'timeout' ? '超时' : '网络'}），稍后再试。`
  return `没提交成功（HTTP ${r.status}），稍后再试。`
}

/** 整本提交成功 → 一句话 */
export function campaignSubmitLine(campaign) {
  const c = normalizeCampaign(campaign)
  if (!c) return '整本任务已提交。'
  return `整本任务已提交：${c.chaptersTotal} 章排队中。`
}

/** 取消整本的二次确认原话（写清「已有音频的章保留」＋ 同月不能再开） */
export function campaignCancelConfirm(title) {
  const name = String(title || '').trim() || '这本书'
  return `取消《${name}》的整本生成任务？\n\n已有音频的章会保留；还没生成的章不再生成。取消后本月这本书不能再开新的整本任务。`
}

/** 取消的结果 → 一句话 */
export function campaignCancelResultText(result) {
  const r = result || {}
  if (r.ok) return '整本任务已取消 —— 已有音频的章保留。'
  if (r.reason === 'bad-input') return '任务信息不完整 —— 刷新页面再试。'
  if (r.status === 401) return '登录已过期 —— 重新登录后再试。'
  if (!r.status) return `网络没连上（${r.reason === 'timeout' ? '超时' : '网络'}），稍后再试。`
  return `没取消成（HTTP ${r.status}），稍后再试。`
}

// ── 网络（恒不抛；拿不到就退回「没有在跑」）─────────────────────────────────

async function requestJson(fetchImpl, url, init, timeoutMs) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
  try {
    const res = await fetchImpl(url, { ...(init || {}), signal: ctrl ? ctrl.signal : undefined })
    const status = num(res && res.status)
    let body = null
    try { body = await res.json() } catch { body = null }
    return { ok: !!(res && res.ok), status, body }
  } catch (e) {
    return {
      ok: false, status: 0, body: null,
      reason: (e && e.name === 'AbortError') ? 'timeout' : 'network',
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 查这本书的生成状态。**恒不抛**：
 *   200 → `{ ok:true, status, data }`
 *   401 → `{ ok:false, status:401 }`（未登录；静默，不报错）
 *   `{status:0, reason:'timeout'|'network'}` → 当作「没有在跑」，失败不影响阅读
 */
export async function fetchGenStatus(bookId, { fetchImpl = globalThis.fetch, timeoutMs = GEN_TIMEOUT_MS } = {}) {
  if (!bookId) return { ok: false, status: 0, reason: 'bad-input', data: null }
  const r = await requestJson(fetchImpl, genStatusPath(bookId), { method: 'GET' }, timeoutMs)
  if (!r.ok) return { ok: false, status: r.status, reason: r.reason || 'http', data: null }
  return { ok: true, status: r.status, data: normalizeGenStatus(r.body, bookId) }
}

/** 提交章节（`POST`）。`error` 直接取服务端那句（额度超限／书不见了等） */
export async function submitGenChapters(bookId, chapterIds, { fetchImpl = globalThis.fetch, timeoutMs = GEN_TIMEOUT_MS } = {}) {
  const payload = selectionPayload(chapterIds)
  if (!bookId) return { ok: false, status: 0, reason: 'bad-input', error: null, data: null }
  if (!payload.ok) return { ok: false, status: 0, reason: 'bad-selection', error: payload.error, data: null }
  const r = await requestJson(fetchImpl, genStatusPath(bookId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapters: payload.chapters }),
  }, timeoutMs)
  return {
    ok: r.ok, status: r.status, reason: r.reason || null,
    error: (r.body && r.body.error) || null,
    /** 403「空间满了」回执里的两个字节数（生成页要报「已用 X ／ 上限 Y」）。-1 ＝ 回执没这个字段 */
    used: num(r.body && r.body.used, -1),
    limit: num(r.body && r.body.limit, -1),
    data: r.ok ? normalizeSubmit(r.body) : null,
  }
}

/**
 * 清空该书音频（D25／D4）。**只删音频**：正文与笔记不动。
 * 失败时把服务端的两种拒绝原样带出来 —— `409`（`open` ＝ 还有几章在跑）与 `503`（作废没跑成），
 * 两种都**什么都没动**；文案交给 `clearResultText`，这里不自己编。
 */
export async function clearBookAudioRemote(bookId, { fetchImpl = globalThis.fetch, timeoutMs = GEN_TIMEOUT_MS } = {}) {
  if (!bookId) return { ok: false, status: 0, reason: 'bad-input', error: null, data: null }
  const r = await requestJson(fetchImpl, clearBookAudioPath(bookId), { method: 'DELETE' }, timeoutMs)
  return {
    ok: r.ok, status: r.status, reason: r.reason || null,
    error: (r.body && r.body.error) || null,
    /** 409 回执里的「在跑／排队章数」（D4 那句要报真数字）。-1 ＝ 回执没这个字段 */
    open: num(r.body && r.body.open, -1),
    data: r.ok ? normalizeClear(r.body) : null,
  }
}

/**
 * 开一条整本 campaign（`POST /api/gen/book/<bookId>/campaign`）。**恒不抛**：
 *   200 → `{ ok:true, data: campaign }`
 *   409 → `{ ok:false, error:'CAMPAIGN_EXISTS' }`（同书同月已有任务；回执里也有已有任务的 id）
 *   400／403 → 服务端错误码原样留给 `campaignErrorText`
 * 客户端先按 60 截断／去重，别让用户白等一个 400。
 */
export async function submitBookCampaign(bookId, chapterIds, { fetchImpl = globalThis.fetch, timeoutMs = GEN_TIMEOUT_MS } = {}) {
  const payload = campaignSelectionPayload(chapterIds)
  if (!bookId) return { ok: false, status: 0, reason: 'bad-input', error: null, data: null }
  if (!payload.ok) return { ok: false, status: 0, reason: 'bad-selection', error: payload.error, data: null }
  const r = await requestJson(fetchImpl, campaignPath(bookId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapters: payload.chapters }),
  }, timeoutMs)
  /** 错误码／两条账的回执字段全部走同一份归一（见 `normalizeCampaignError`） */
  const e = normalizeCampaignError(r.body, r.status)
  return {
    ok: r.ok, status: r.status, reason: r.reason || null,
    error: e.error,
    used: e.used,
    limit: e.limit,
    /** 403 的月度整本额度（booksUsed／booksLeft／month）；null ＝ 回执没带，不编 */
    quota: e.quota,
    /** 409 时 worker 回的是**已有任务本体** —— 归一出来给 UI 直接展示 */
    campaign: e.campaign,
    data: r.ok ? normalizeCampaign(r.body) : null,
  }
}

/** `POST` 的取消回执 → 归一形态 */
export function normalizeCampaignCancel(body) {
  const b = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {}
  return { campaignId: String(b.campaignId || ''), status: String(b.status || 'cancelled') }
}

/** 取消整本 campaign（幂等）。404／409 等错误原样带回，文案走 `campaignCancelResultText` */
export async function cancelBookCampaign(bookId, campaignId, { fetchImpl = globalThis.fetch, timeoutMs = GEN_TIMEOUT_MS } = {}) {
  if (!bookId || !campaignId) return { ok: false, status: 0, reason: 'bad-input', error: null, data: null }
  const r = await requestJson(fetchImpl, campaignCancelPath(bookId, campaignId), { method: 'POST' }, timeoutMs)
  /** 取消是幂等的：409 不代表 `CAMPAIGN_EXISTS`，所以这里不启用 409 兜底 */
  const e = normalizeCampaignError(r.body, r.status, { existsOn409: false })
  return {
    ok: r.ok, status: r.status, reason: r.reason || null,
    error: e.error,
    data: r.ok ? normalizeCampaignCancel(r.body) : null,
  }
}
