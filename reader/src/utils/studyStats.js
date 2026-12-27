/**
 * 学习统计 A 期（产品方案 v1 §3.2）—— 纯函数，不碰 DOM／网络／Vue。
 *
 * 只读本机两存储源（不在本模块读盘；读盘在 StatsView／AccountView 里做）：
 *   ① `reader-vocab-v1`：单词（`{ words: { [word]: entry } }`；srs 在词条内）
 *   ② `reader-records-v1`：记录表（词组卡 `card:*` 且 payload.refKind === 'phrase'；
 *      笔记 `note:*`）
 * **不拉 `phrases.json`**（221 KiB gz 会破性能预算）；`localDayKey` 的「今日」＝设备本地日历日。
 *
 * 口径（§3.2，七项＋1 分母）：
 *   · 今日新学：单词 addedAt 落本地今日的个数（去重）；空/非法时间不计
 *   · 今日已复习：单词 srs.last_review ＋ 词组卡 srs.last_review 落今日，去重到卡；同日多次评级算 1
 *   · 已到期 / 未来 7 天到期：due <= now / now < due <= now+7d（互斥；坏 due 不计；单词＋词组卡）
 *   · 掌握分层：仅单词；新＝srs==null 或 state==0；学习中＝state==1；复习中＝state==2/3
 *   · 累计正确率：仅单词；round(ΣtotalCorrect / ΣtotalAttempts ×100)；attempts=0 显示 —（非 0%）
 *   · 连续学习天数：单词 localDay(srs.last_review || addedAt) ∪ 词组卡 localDay(srs.last_review)
 *     （未复习的新词组卡不贡献学习日）；今日无活动从昨日续；坏时间跳过；空集 0
 *   · 生词总量：|vocab.words|；笔记数：记录表里 `note:*` 的条数
 */

import { nsKey } from '../storage/namespace.js'

const DAY_MS = 864e5
const pad2 = (n) => String(n).padStart(2, '0')

function dayKeyOfDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * ISO/时间串 → 本地日历日键 `YYYY-MM-DD`。
 * 空值（null／undefined／''）→ ''；**非空非法时间串 → ''**（不能回退 now，§3.2「日界」）。
 */
export function localDayKey(value) {
  if (value === null || value === undefined) return ''
  const raw = String(value)
  if (!raw) return ''
  const t = Date.parse(raw)
  if (!Number.isFinite(t)) return ''
  return dayKeyOfDate(new Date(t))
}

/**
 * 到期分桶：`已到期`（due <= now）／`未来 7 天到期`（now < due <= now+7d）。
 * 两桶互斥；坏 due（认不出）不计；接受带 `srs` 的条目（单词词条／词组卡 payload 皆可）。
 * Vocabulary 的 chips 与 /stats 共用这一份语义（§3.2／§3.5）。
 */
export function dueBucketOf(item, now = Date.now()) {
  const srs = item && item.srs
  if (!srs || !srs.due) return ''
  const t = Date.parse(srs.due)
  if (!Number.isFinite(t)) return ''
  if (t <= now) return 'due'
  if (t <= now + 7 * DAY_MS) return 'due7'
  return ''
}

export function dueBuckets(items, now = Date.now()) {
  let due = 0
  let due7 = 0
  for (const it of Array.isArray(items) ? items : []) {
    const b = dueBucketOf(it, now)
    if (b === 'due') due++
    else if (b === 'due7') due7++
  }
  return { due, due7 }
}

/** 从记录表里分词组卡与笔记：payload.refKind === 'phrase' 即词组卡；`note:*` 键即笔记。 */
export function splitRecords(records) {
  const phraseCards = []
  let notes = 0
  const seen = new Set()
  const map = records && typeof records === 'object' && !Array.isArray(records) ? records : {}
  for (const [key, payload] of Object.entries(map)) {
    if (!payload || typeof payload !== 'object') continue
    if (key.startsWith('note:')) { notes++; continue }
    if (payload.refKind === 'phrase') {
      // 同一词组可能存了历史 UUID 卡（同 refKey）：按 refKey 去重，避免重复计数
      const rk = String(payload.refKey || '')
      const dedupe = rk ? 'phrase:' + rk : 'rec:' + key
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      phraseCards.push(payload)
    }
  }
  return { phraseCards, notes }
}

/**
 * 读本机两存储源（唯一碰盘的地方，供 StatsView／AccountView 共用）。
 * 任一源读失败（getItem 抛错／JSON 坏）且另一成功 → partial；两者皆失败 → error。
 * 不抛。
 */
export const VOCAB_KEY = 'reader-vocab-v1'
export const RECORDS_KEY = 'reader-records-v1'

export function readStatSources(storage = globalThis.localStorage) {
  // 按当前账号分区读（§8.11）：游客区不加前缀（与旧键逐字一致），账号区带 mrns.<ns>. 前缀
  const out = { vocabOk: false, recordsOk: false, words: [], records: {} }
  try {
    const raw = storage.getItem(nsKey(VOCAB_KEY))
    const doc = raw ? JSON.parse(raw) : {}
    const words = doc && typeof doc === 'object' && doc.words && typeof doc.words === 'object' && !Array.isArray(doc.words)
      ? doc.words
      : {}
    out.words = Object.values(words)
    out.vocabOk = true
  } catch { out.vocabOk = false }
  try {
    const raw = storage.getItem(nsKey(RECORDS_KEY))
    const map = raw ? JSON.parse(raw) : {}
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('bad records')
    out.records = map
    out.recordsOk = true
  } catch { out.recordsOk = false }
  out.partial = out.vocabOk !== out.recordsOk
  out.error = !out.vocabOk && !out.recordsOk
  return out
}

/**
 * 七项＋1 分母（§3.2）。
 * @param {{words?: object[], records?: object}} input
 * @param {number} [now]
 */
export function computeStats(input = {}, now = Date.now()) {
  const words = Array.isArray(input.words) ? input.words : []
  const { phraseCards, notes } = splitRecords(input.records)

  const todayKey = dayKeyOfDate(new Date(now))
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()

  let todayNew = 0
  const reviewedKeys = new Set()
  const mastery = { new: 0, learning: 0, review: 0 }
  let attempts = 0
  let correct = 0
  const studyDays = new Set()

  for (const e of words) {
    if (!e || typeof e !== 'object') continue
    const addedKey = localDayKey(e.addedAt)
    if (addedKey && addedKey === todayKey) todayNew++
    const srs = e.srs || null
    const lastKey = localDayKey(srs && srs.last_review)
    if (lastKey && lastKey === todayKey) reviewedKeys.add('word:' + String(e.word || ''))
    const st = srs ? srs.state : undefined
    if (st === 1) mastery.learning++
    else if (st === 2 || st === 3) mastery.review++
    else mastery.new++
    attempts += (e.quiz && Number.isFinite(e.quiz.totalAttempts)) ? e.quiz.totalAttempts : 0
    correct += (e.quiz && Number.isFinite(e.quiz.totalCorrect)) ? e.quiz.totalCorrect : 0
    // 连续学习：单词 localDay(srs.last_review || addedAt)；坏时间跳过（不回退到 addedAt）
    const studyStamp = (srs && srs.last_review) || e.addedAt
    const dayForStudy = localDayKey(studyStamp)
    if (dayForStudy) studyDays.add(dayForStudy)
  }

  for (const card of phraseCards) {
    const srs = card.srs || null
    const lastKey = localDayKey(srs && srs.last_review)
    if (lastKey && lastKey === todayKey) reviewedKeys.add('phrase:' + String(card.refKey || ''))
    if (lastKey) studyDays.add(lastKey) // 未复习的新词组卡不贡献学习日
  }

  const due = dueBuckets([...words, ...phraseCards], nowMs)

  let streakDays = 0
  {
    const cursor = new Date(nowMs)
    if (!studyDays.has(dayKeyOfDate(cursor))) cursor.setDate(cursor.getDate() - 1)
    for (;;) {
      if (!studyDays.has(dayKeyOfDate(cursor))) break
      streakDays++
      cursor.setDate(cursor.getDate() - 1)
    }
  }

  const total = words.length
  return {
    todayNew,
    todayReviewed: reviewedKeys.size,
    due: due.due,
    due7: due.due7,
    mastery,
    accuracy: {
      attempts,
      pct: attempts > 0 ? Math.round((correct / attempts) * 100) : null,
    },
    streakDays,
    total,
    notes,
    empty: total === 0 && phraseCards.length === 0 && notes === 0,
  }
}

/** 便捷：从读盘结果直接算（partial/error 时已有数字照算，缺的那部分不算）。 */
export function statsFromSources(src, now = Date.now()) {
  return computeStats({ words: src.words, records: src.records }, now)
}

/**
 * 「我的」页 学习统计入口条五态（§3.1）：
 *   loading → `读取中…`
 *   error   → `读取失败，点开查看 ›`
 *   partial → `部分数据未读到 ›`
 *   ready   → 空：`还没有记录 ›`；有记录：`今日新学 {n} · 今日已复习 {m} ›`
 */
export function entryStripText({ state = 'loading', stats = null } = {}) {
  if (state === 'loading') return '读取中…'
  if (state === 'error') return '读取失败，点开查看 ›'
  if (state === 'partial') return '部分数据未读到 ›'
  if (!stats || stats.empty) return '还没有记录 ›'
  return `今日新学 ${stats.todayNew} · 今日已复习 ${stats.todayReviewed} ›`
}
