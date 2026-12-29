/**
 * 词组弹窗显示门与折叠区（细案 v3 §5.4 ／ PD delta §1–§3）。纯函数，不 import Vue。
 *
 * 三分支：
 * - 无 senses → 仅 `词组义`＋defs（2026-12-28 起 3,297 条均已有 senses；此支仅作旧数据兜底）；
 * - 有 senses 且显示门过（本地 annotated/unique，或 cloud 已达阈值）→ `本句义`＋`词典义`；
 * - 有 senses 但门不过 → 顶部 `本句义暂未确定，以下为词典释义。`＋`词典义`。
 *
 * 闸 B（既有 870 senses／614 examples／pattern）：2026-12-25 LG 复核通过后
 * - `existingSensesApproved`／`wordnetAttributionReady` 已开（词典义列表／本句义可显示）；
 * - 折叠区 `搭配与例句`（examples/pattern）已开（`assetGateBPassed=true`）：例句逐条附
 *   原著书名＋作者（`gutenbergAttribution`，律师 B3 口径）。
 * 2026-12-28 Ferrari 裁：不另做「熟词僻义」排序/字段/标签；统一走义项列表（按 rank 全列）＋
 * 本句义那条 ★ 标出（`★ ＝ 本句用的这条`）。原 `rareSenseVerified`/`rareSenseLabel` 已删。
 * 2026-12-28 PD-34：2,977 条无 senses 词组补齐 senses（src `ecdict` 2,906／`legacy` 71，共 4,177 义项；
 * `reader/tools/build-defs-senses.mjs`）。**一键下线开关**＝`PHRASE_EXISTING_SENSES_APPROVED=false`
 * （非 `wn` 义项全部隐藏 → `buildPopupModel` 回落 `词组义`＋defs；覆盖新 2,977 与既有 drafted）。
 */

import { gutenbergAttribution } from './gutenbergAttribution.js'

export const PHRASE_ASSET_GATE_B_PASSED = true
// 2026-12-25 LG 复核通过＋例句署名（书名＋作者）已补：既有 senses 放行、WordNet 署名声明已落（legalDocs §七）、闸 B 折叠区开。
export const PHRASE_EXISTING_SENSES_APPROVED = true
export const PHRASE_WORDNET_ATTRIBUTION_READY = true

/** 三支逐字文案（PD delta §1／§2／§3）。 */
export const PHRASE_FALLBACK_LINE = '本句义暂未确定，以下为词典释义。'
// 2026-12-25 Wave 2：失败态文案分流（逐字，Ferrari 定稿）。
export const PHRASE_FAIL_OFFLINE = '网络已断开，无法获取本句义。以下为词典释义。'
export const PHRASE_FAIL_UNAVAILABLE = '服务暂时不可用，请稍后再试。以下为词典释义。'
export const PHRASE_FAIL_RATE_LIMITED = '操作过于频繁，请稍后再试。以下为词典释义。'
export const PHRASE_FAIL_ABSTAIN = '模型无法可靠判断本句义。以下为词典释义。'
export const PHRASE_FAIL_INSUFFICIENT = '句子信息不足，无法确定本句义。以下为词典释义。'
export const PHRASE_FAIL_PARSE = '暂时无法判断本句义。以下为词典释义。'
export const PHRASE_MISSING_SENSE_HINT = '该短语在此句中的用法可能未收录。'
export const PHRASE_FOLD_TITLE = '搭配与例句'
export const PHRASE_FOLD_PATTERN_LABEL = '常见搭配'
export const PHRASE_FOLD_EXAMPLES_LABEL = '例句'
export const PHRASE_FOLD_EXPAND = '展开'
export const PHRASE_FOLD_COLLAPSE = '收起'

export const DEFAULT_DISPLAY_FLAGS = Object.freeze({
  assetGateBPassed: PHRASE_ASSET_GATE_B_PASSED,
  existingSensesApproved: PHRASE_EXISTING_SENSES_APPROVED,
  wordnetAttributionReady: PHRASE_WORDNET_ATTRIBUTION_READY,
  // 2026-12-28 恢复「★ 仅供参考」形态：云端判定（模型/缓存/旧版）重新进入 ★ 显示门，
  // 弹窗在 ★／本句义旁标注「仅供参考」（用户本机纠正 corrected 不标）。
  cloudCalibrated: true,
})

function flagsOf(opts) {
  return { ...DEFAULT_DISPLAY_FLAGS, ...(opts || {}) }
}

/** 单个义项是否允许展示：`wn` 需署名声明；其余（drafted／ecdict／legacy 等）需既有义项放行。 */
export function senseSourceAllowed(sense, opts = {}) {
  if (!sense) return false
  const o = flagsOf(opts)
  if (sense.src === 'wn') return o.wordnetAttributionReady === true
  return o.existingSensesApproved === true
}

/** 允许列进「词典义」的义项（被隐藏的 drafted 等不出现）。 */
export function shownSenses(senses, opts = {}) {
  if (!Array.isArray(senses)) return []
  const o = flagsOf(opts)
  return senses.filter(s => senseSourceAllowed(s, o))
}

/**
 * 显示门：返回本句要显示的义项，门不过返回 null。
 * 2026-12-28「★ 仅供参考」：本地 `annotated`／`unique`、用户本机纠正
 * （`state==='cloud'` 且 `cloudSource==='corrected'`）以及云端判定
 * （其余 `state==='cloud'`，需 `cloudCalibrated:true`）都可亮 ★；`fallback` 不算。
 * 云端/规则的 ★ 在弹窗旁标「仅供参考」，用户本机纠正的 ★ 不标（见 WordPopup）。
 */
export function gateCurrentSense(resolution, senses, opts = {}) {
  const o = flagsOf(opts)
  if (!Array.isArray(senses) || !senses.length) return null
  const r = resolution || {}
  if (!Number.isInteger(r.rank)) return null
  const localOk = r.state === 'annotated' || r.state === 'unique'
  const correctedOk = r.state === 'cloud' && r.cloudSource === 'corrected'
  const cloudOk = r.state === 'cloud' && o.cloudCalibrated === true
  if (!localOk && !correctedOk && !cloudOk) return null
  const sense = senses.find(s => s.rank === r.rank) || null
  if (!sense) return null
  return senseSourceAllowed(sense, o) ? sense : null
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 词组 + 词形（forms）去重，长词形优先匹配。 */
function phraseFormsOf(phrase, forms) {
  const raw = [phrase, ...(Array.isArray(forms) ? forms : [])]
    .filter(s => typeof s === 'string' && s.trim())
    .map(s => s.trim())
  const seen = new Set()
  const out = []
  for (const s of raw) {
    const key = s.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
  }
  return out.sort((a, b) => b.length - a.length)
}

function contiguousPattern(src) {
  return escapeRegExp(src).replace(/\s+/g, '\\s+')
}

/**
 * 可分离词组（verb + particle）兜底：主形/词形给了动词的各形态，允许中间隔 1–3 个词
 * （如 see him off／took him out／Hand it over），动词与小品词分别命中。
 */
function separablePattern(phrase, forms) {
  const base = String(phrase || '').trim().split(/\s+/).filter(Boolean)
  if (base.length !== 2) return null
  const particle = base[1].toLowerCase()
  const verbs = new Set([base[0].toLowerCase()])
  for (const f of forms) {
    const toks = String(f || '').trim().split(/\s+/).filter(Boolean)
    if (toks.length === 2 && toks[1].toLowerCase() === particle) verbs.add(toks[0].toLowerCase())
  }
  const verbAlt = [...verbs].map(escapeRegExp).join('|')
  return new RegExp(
    '\\b(' + verbAlt + ')\\b((?:\\s+[A-Za-z\u2019\'-]+){1,3}\\s+)(' + escapeRegExp(particle) + ')\\b',
    'gi'
  )
}

/**
 * 例句内词组高亮（全局设计，不针对某一条）：按短语主形＋词形做大小写不敏感匹配，
 * 两词可分离词组再补「动词…小品词」分离形；返回非重叠片段 [{ text, hit }]。
 */
export function highlightPhrase(text, phrase, forms) {
  const src = typeof text === 'string' ? text : ''
  if (!src || typeof phrase !== 'string' || !phrase.trim()) return [{ text: src, hit: false }]
  const list = phraseFormsOf(phrase, forms)
  const contig = []
  for (const form of list) {
    const re = new RegExp('\\b' + contiguousPattern(form) + '\\b', 'gi')
    let m
    while ((m = re.exec(src)) !== null) {
      contig.push({ start: m.index, end: m.index + m[0].length })
      if (m.index === re.lastIndex) re.lastIndex++
    }
  }
  // 可分离形只在「不与连续匹配重叠」的位置补；与连续命中重叠的分离形整组丢弃（防把后面的同形词误标）。
  const extra = []
  const sep = separablePattern(phrase, forms)
  if (sep) {
    let m
    while ((m = sep.exec(src)) !== null) {
      const start = m.index
      const verbEnd = start + m[1].length
      const gapEnd = verbEnd + m[2].length
      const particleEnd = gapEnd + m[3].length
      const v = { start, end: verbEnd }
      const p = { start: gapEnd, end: particleEnd }
      const hitsContig = contig.some(c => c.start < v.end && v.start < c.end) ||
        contig.some(c => c.start < p.end && p.start < c.end)
      if (!hitsContig) extra.push(v, p)
      if (m.index === sep.lastIndex) sep.lastIndex++
    }
  }
  const hits = [...contig, ...extra]
  // 按起点排序并去掉重叠：先到先得，长匹配优先（同起点取更长）
  hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const spans = []
  let cursor = 0
  for (const h of hits) {
    if (h.start < cursor || h.end <= h.start) continue
    spans.push(h)
    cursor = h.end
  }
  if (!spans.length) return [{ text: src, hit: false }]
  const segments = []
  let pos = 0
  for (const sp of spans) {
    if (sp.start > pos) segments.push({ text: src.slice(pos, sp.start), hit: false })
    segments.push({ text: src.slice(sp.start, sp.end), hit: true })
    pos = sp.end
  }
  if (pos < src.length) segments.push({ text: src.slice(pos), hit: false })
  return segments
}

/**
 * 搭配与例句折叠区：仅当闸 B 放行、且当前义项/词条已有非空 pattern 或 examples 时可渲染。
 * 缺任一 → available:false（整块不渲染，无空占位）。
 */
export function foldModel(currentSense, senses, opts = {}) {
  const o = flagsOf(opts)
  const empty = { available: false, pattern: '', examples: [] }
  if (o.assetGateBPassed !== true) return empty
  const basis = currentSense ? [currentSense] : (Array.isArray(senses) ? senses : [])
  let pattern = ''
  const examples = []
  for (const s of basis) {
    if (!s) continue
    if (!pattern && typeof s.pattern === 'string' && s.pattern.trim()) pattern = s.pattern.trim()
    for (const ex of (Array.isArray(s.examples) ? s.examples : [])) {
      const text = ex && typeof ex.text === 'string' ? ex.text.trim() : ''
      if (text) {
        examples.push({
          text,
          attribution: gutenbergAttribution(ex && ex.src),
          segments: highlightPhrase(text, o.phrase, o.forms),
        })
      }
    }
  }
  if (!pattern && !examples.length) return empty
  return { available: true, pattern, examples }
}

/**
 * 「本句将用于模型释义」小字是否显示（2026-12-25 修正）：
 * 只在确实走模型（loading／不确定／模型结果）时显示；缓存命中（cloudSource=cache）不显示，
 * 离线／限流等失败态也不显示。
 */
export function cloudNoteVisible(resolution) {
  const r = resolution || {}
  if (r.cloudStatus === 'loading' || r.cloudStatus === 'uncertain') return true
  if (r.cloudStatus === 'cloud') return r.cloudSource === 'model' || r.cloudSource === 'legacy'
  return false
}

/**
 * 显示门不过时的回落文案（Wave 2）：按失败态分流；未列状态回通用回落句。
 * 逐字见 PHRASE_FAIL_*。
 */
export function fallbackLineFor(resolution) {
  const r = resolution || {}
  switch (r.cloudStatus) {
    case 'offline': return PHRASE_FAIL_OFFLINE
    case 'unavailable': return PHRASE_FAIL_UNAVAILABLE
    case 'rate_limited': return PHRASE_FAIL_RATE_LIMITED
    case 'uncertain':
      if (r.cloudReason === 'insufficient_context') return PHRASE_FAIL_INSUFFICIENT
      if (r.cloudReason === 'parse_fail') return PHRASE_FAIL_PARSE
      return PHRASE_FAIL_ABSTAIN
    default: return PHRASE_FALLBACK_LINE
  }
}

/** 缺失义项弱提示（非断言）：仅本地判定 zero 且云端 uncertain 时显示。 */
export function missingSenseHint(resolution) {
  const r = resolution || {}
  return r.state === 'zero' && r.cloudStatus === 'uncertain'
}

/**
 * 弹窗模型（WordPopup 唯一数据源）。
 * 2026-12-28：义项列表统一按 rank 全列；本句义由 UI 在列表里用 ★ 标出（不再有 `rareLabel`）。
 * @returns {{mode:'senses'|'defs'|'none', senses:object[], currentSense:object|null,
 *   fallbackLine:string, fold:{available:boolean,pattern:string,examples:{text:string,attribution:string,segments:{text:string,hit:boolean}[]}[]}}}
 */
export function buildPopupModel(phraseInfo, opts = {}) {
  const rawOpts = opts || {}
  const o = flagsOf({
    ...rawOpts,
    phrase: rawOpts.phrase ?? (typeof phraseInfo?.phrase === 'string' ? phraseInfo.phrase : ''),
    forms: rawOpts.forms ?? (Array.isArray(phraseInfo?.forms) ? phraseInfo.forms : []),
  })
  const allSenses = Array.isArray(phraseInfo?.senses) ? phraseInfo.senses : []
  const defs = Array.isArray(phraseInfo?.defs) ? phraseInfo.defs : []
  const senseMode = (senses) => {
    const currentSense = gateCurrentSense(phraseInfo?.resolution, senses, o)
    return {
      mode: 'senses',
      senses,
      currentSense,
      fallbackLine: currentSense ? '' : fallbackLineFor(phraseInfo?.resolution),
      fold: foldModel(currentSense, senses, o),
    }
  }
  if (allSenses.length) {
    const visible = shownSenses(allSenses, o)
    if (visible.length) return senseMode(visible)
    // 全部义项被闸 B 挡住（如 drafted 169）：回落 词组义＋defs；无 defs 时也不弹词组态。
    return defs.length
      ? { mode: 'defs', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o) }
      : { mode: 'none', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o) }
  }
  if (defs.length) {
    return { mode: 'defs', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o) }
  }
  return { mode: 'none', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o) }
}
