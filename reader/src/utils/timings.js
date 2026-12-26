/**
 * timings 单一来源（阅读器 v2 P2 · 方案台账 §8.4.2 / §8.5.4）—— schema 规范化 ＋ 查句函数 ＋
 * 生成结果 → timings JSON（读侧与生成侧共用；主包可引）。
 *
 * v1（内置书 / 旧 BYO / 旧客户端）：
 *   { duration, paragraphs: { 段落id: 起始秒 } }
 * v2（方案 A 新生成 · 向后兼容）：
 *   { version: 2, duration, paragraphs: { … }, sentences: [ { paraId, charStart, charEnd, start, end } ] }
 *   · charStart/charEnd 是 para.text 内偏移（同笔记锚点坐标，吸附词边界）
 *   · 章标题（id=null）不写 sentences、不参与高亮；paragraphs 保留给旧客户端/v1 兜底
 *   · start = 句首累计样本数 ÷ sampleRate（24000）；不四舍五入（确定性，§8.7）
 */

export const TIMINGS_VERSION = 2

/**
 * 把任意 timings（v1 / v2 / 坏 JSON）规范化成统一读侧形状：
 *   { version: 1|2, duration:number, paragraphs:Record<string,number>, sentences:Array<{paraId,charStart,charEnd,start,end}> }
 * 坏输入 → null；v1 的 sentences 为 []。sentences 仅保留合法项并按 start 升序（查句二分的前提）。
 */
export function normalizeTimings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const dur = Number(raw.duration)
  const duration = Number.isFinite(dur) ? dur : 0
  const paragraphs = {}
  const srcPara = (raw.paragraphs && typeof raw.paragraphs === 'object' && !Array.isArray(raw.paragraphs))
    ? raw.paragraphs : {}
  for (const [id, sec] of Object.entries(srcPara)) {
    const n = Number(sec)
    if (id && Number.isFinite(n) && n >= 0) paragraphs[id] = n
  }
  const sentences = []
  for (const s of Array.isArray(raw.sentences) ? raw.sentences : []) {
    if (!s || typeof s !== 'object') continue
    const paraId = String(s.paraId || '')
    const charStart = Number(s.charStart)
    const charEnd = Number(s.charEnd)
    const start = Number(s.start)
    const end = Number(s.end)
    if (!paraId || !Number.isFinite(charStart) || !Number.isFinite(charEnd) || !(charEnd > charStart)) continue
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue
    sentences.push({ paraId, charStart, charEnd, start, end })
  }
  sentences.sort((a, b) => a.start - b.start)
  const version = Number(raw.version) >= 2 || sentences.length > 0 ? TIMINGS_VERSION : 1
  return { version, duration, paragraphs, sentences }
}

/** 这份 timings 有没有句级时标（v1 / 空 → false，走段落级兜底） */
export function hasSentenceTimings(timings) {
  if (!timings) return false
  if (Array.isArray(timings)) return timings.length > 0
  return Array.isArray(timings.sentences) && timings.sentences.length > 0
}

function sentenceListOf(timingsOrList) {
  if (Array.isArray(timingsOrList)) return timingsOrList
  return (timingsOrList && Array.isArray(timingsOrList.sentences)) ? timingsOrList.sentences : []
}

/**
 * 时间 → 当前句下标（二分查找；list 须按 start 升序，normalizeTimings 保证）。
 * 语义：最后一个 start <= time 的句子（落在句间静音里时高亮上一句；time < 首句 → -1）。
 */
export function sentenceIndexAt(timingsOrList, time) {
  const list = sentenceListOf(timingsOrList)
  const t = Number(time)
  if (!list.length || !Number.isFinite(t) || t < 0) return -1
  let lo = 0
  let hi = list.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const st = Number(list[mid] && list[mid].start)
    if (Number.isFinite(st) && st <= t) { ans = mid; lo = mid + 1 }
    else hi = mid - 1
  }
  return ans
}

/** 时间 → 当前句（对象）；没有/越界 → null */
export function sentenceAt(timingsOrList, time) {
  const list = sentenceListOf(timingsOrList)
  const i = sentenceIndexAt(list, time)
  return i >= 0 ? list[i] : null
}

/** 句子的稳定键（DOM 高亮比较用：paraId:charStart:charEnd） */
export function sentenceKeyOf(s) {
  if (!s) return ''
  return `${s.paraId ?? ''}:${s.charStart ?? ''}:${s.charEnd ?? ''}`
}

/**
 * `audioPost.stitchChapter` / `stitchSentenceChapter` 的结果 → timings JSON。
 *   · 无 sentences → 保持旧 v1 形状 `{ duration, paragraphs }`（旧客户端/旧测试不变）
 *   · 有 sentences → v2 `{ version: 2, duration, paragraphs, sentences }`
 * 秒数：paragraphs 沿用两位小数（stitch 已 round2）；sentences 保留精确 `samples / sampleRate`。
 */
export function timingsOf(stitched) {
  const paragraphs = {}
  for (const [id, sec] of Object.entries((stitched && stitched.offsets) || {})) paragraphs[id] = sec
  const duration = stitched && Number.isFinite(stitched.duration) ? stitched.duration : 0
  const rawList = Array.isArray(stitched && stitched.sentences) ? stitched.sentences : []
  if (!rawList.length) return { duration, paragraphs }
  const sentences = rawList.map((s) => ({
    paraId: String((s && s.paraId) ?? ''),
    charStart: Number(s && s.charStart),
    charEnd: Number(s && s.charEnd),
    start: Number(s && s.start),
    end: Number(s && s.end),
  })).filter(s =>
    s.paraId && Number.isFinite(s.charStart) && Number.isFinite(s.charEnd) && s.charEnd > s.charStart &&
    Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end >= s.start)
  if (!sentences.length) return { duration, paragraphs }
  sentences.sort((a, b) => a.start - b.start)
  return { version: TIMINGS_VERSION, duration, paragraphs, sentences }
}
