/**
 * 句子切分（阅读器 v2 P2-0 统计＋探针；P2 逐句合成复用）—— 纯函数，按 `para.text` 原串偏移。
 *
 * 与 `audioPost.splitForTts` 的分工：splitForTts 只管「≤400 字符切块」（块 ≠ 句，§8.3 事实 1）；
 * 本模块切「真句子」，给 P2 方案 A「以句为合成单元 / timings v2 的 charStart/charEnd」用。
 *
 * 规则：
 *   · 句末标点：`.` `!` `?` `。` `！` `？`（可带连续标点与结尾引号/括号，如 `.”` `！）》`）；
 *   · 不吃常见缩写（Mr. / Mrs. / Dr. / St. / Jr. / vs. / etc. / e.g. / i.e. / No. / Vol. …）；
 *   · 不吃姓名首字母（`J.`）、小数（`3.14`）与点分缩写（`U.S.`）；
 *   · 不落在空白里：`charStart/charEnd` 是**原文**偏移（两端去空白）；
 *   · 返回 `[{ text, charStart, charEnd }]`：text === 原文 slice，单调不重叠，覆盖全部非空白字符。
 */

// 句末标点 + 紧随的收尾引号/括号（不含起始引号）
const SENTENCE_END_RE = /[.!?。！？]+["'”’»)\]\u300d\u300f\uff09\u300b\u3009]*/g
// 常见缩写（后面跟 '.' 不断句）
const ABBR_RE = /^(?:mr|mrs|ms|dr|st|jr|sr|vs|etc|no|vol|vols|ch|p|pp|fig|figs|ed|eds|prof|capt|col|gen|lt|sgt|rev|hon|pres|gov|sen|rep|inc|ltd|co|corp|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|mt)$/i

function skipSpaces(text, i) {
  let j = i
  while (j < text.length && /\s/.test(text[j])) j++
  return j
}

function trimEndSpaces(text, start, end) {
  let e = end
  while (e > start && /\s/.test(text[e - 1])) e--
  return e
}

/** 单个句号前的 token 是否缩写 / 首字母 / 点分缩写 / 小数（如是，则该 '.' 不是句末） */
function isNonBoundaryPeriod(text, dotIndex) {
  const prevCh = dotIndex > 0 ? text[dotIndex - 1] : ''
  const nextCh = dotIndex + 1 < text.length ? text[dotIndex + 1] : ''
  // 小数点：两边都是数字（3.14）
  if (/[0-9]/.test(prevCh) && /[0-9]/.test(nextCh)) return true
  // 点分缩写：e.g. / i.e. / U.S. / a.m.（字母后一点 + 字母 + 一点）
  if (/^[A-Za-z]\./.test(text.slice(dotIndex + 1, dotIndex + 3))) return true
  const before = text.slice(Math.max(0, dotIndex - 12), dotIndex)
  // 点分缩写的第二个点：前面已带「字母.字母」（e.g / U.S）
  if (/[A-Za-z]\.[A-Za-z]$/.test(before)) return true
  const m = /([A-Za-z]+)$/.exec(before)
  if (m) {
    const word = m[1]
    if (ABBR_RE.test(word)) return true
    if (word.length === 1 && /[A-Z]/.test(word)) return true // J. / A.
  }
  if (prevCh === '.') return true
  return false
}

/**
 * 句子切分（带原文偏移）。空串/纯空白 -> []。
 * @param {string} text
 * @returns {{text:string, charStart:number, charEnd:number}[]}
 */
export function splitSentenceSpans(text) {
  const src = String(text ?? '')
  if (!src.trim()) return []
  const spans = []
  let cursor = skipSpaces(src, 0)
  SENTENCE_END_RE.lastIndex = 0
  let m
  while ((m = SENTENCE_END_RE.exec(src)) !== null) {
    const punct = m[0]
    const end = m.index + punct.length
    if (end <= cursor) continue
    // 只对单个 '.' 做缩写/小数/点分判断；'!' '?' '。' '！' '？' / 省略号一律算句末
    if (punct === '.' && isNonBoundaryPeriod(src, m.index)) continue
    // 句界必须落在空白/token 边界（P2 §8.4.2：charStart/End 吸附词边界，不切碎 .word span）：
    // 标点后紧跟 ASCII 字母/数字（如 Co.’s / URL / Hello.World）→ 仍在同一 token 里，不切。
    if (end < src.length && /[A-Za-z0-9]/.test(src[end])) continue
    const s = trimEndSpaces(src, cursor, end)
    if (s > cursor) spans.push({ text: src.slice(cursor, s), charStart: cursor, charEnd: s })
    cursor = skipSpaces(src, end)
  }
  // 末尾没有句末标点的残句
  const tailEnd = trimEndSpaces(src, cursor, src.length)
  if (tailEnd > cursor) {
    spans.push({ text: src.slice(cursor, tailEnd), charStart: cursor, charEnd: tailEnd })
  }
  return spans
}

/** 只要文本的句子数组 */
export function splitSentences(text) {
  return splitSentenceSpans(text).map(s => s.text)
}

/** 统计用：一段文本的句数（与 splitSentenceSpans 同源） */
export function countSentences(text) {
  return splitSentenceSpans(text).length
}

/**
 * 段落正文 → 渲染段（P2 句级高亮，§8.5.4）：按 `para.text.split(/(\\s+)/)` 的 token 分配进句子，
 * 每个 token 保留原 `wi`（与 note / 点词 / `tokenIndexAt` 同一索引口径）。
 *   · ranges：该段 timings v2 的句区间 [{ charStart, charEnd }]；空 → 用 splitSentenceSpans(text) 本地切
 *   · 返回 [{ key, charStart, charEnd, tokens:[{ word, wi, charStart, charEnd }] }]
 *   · tokens 顺序与 wi 与旧模板完全一致（DOM 文本不变量：段落 textContent === para.text）
 *   · 区间边界若切进 token（不该发生：句界在标点/词边界），该 token 归其起始所在的那一段
 */
export function buildSentenceSegments(text, ranges) {
  const src = String(text ?? '')
  const parts = src.split(/(\s+)/)
  const tokens = []
  let pos = 0
  for (let wi = 0; wi < parts.length; wi++) {
    const word = parts[wi]
    tokens.push({ word, wi, charStart: pos, charEnd: pos + word.length })
    pos += word.length
  }
  if (!tokens.length) return []
  let list = (Array.isArray(ranges) ? ranges : [])
    .filter(r => r && Number.isFinite(Number(r.charStart)) && Number.isFinite(Number(r.charEnd)) && Number(r.charEnd) > Number(r.charStart))
    .map(r => ({ charStart: Number(r.charStart), charEnd: Number(r.charEnd) }))
    .sort((a, b) => a.charStart - b.charStart)
  if (!list.length) list = splitSentenceSpans(src).map(s => ({ charStart: s.charStart, charEnd: s.charEnd }))
  if (!list.length) return [{ key: 'all', charStart: 0, charEnd: src.length, tokens }]
  const segments = []
  let cur = null
  let curIdx = -2
  for (const tok of tokens) {
    let idx = -1
    for (let i = 0; i < list.length; i++) {
      if (tok.charStart < list[i].charEnd && tok.charEnd > list[i].charStart) { idx = i; break }
    }
    if (!cur || idx !== curIdx) {
      const range = idx >= 0 ? list[idx] : null
      cur = {
        key: range ? `${range.charStart}:${range.charEnd}` : `gap-${tok.wi}`,
        charStart: range ? range.charStart : tok.charStart,
        charEnd: range ? range.charEnd : tok.charEnd,
        tokens: [],
      }
      segments.push(cur)
      curIdx = idx
    }
    cur.tokens.push(tok)
  }
  return segments
}
