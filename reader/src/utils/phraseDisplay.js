/**
 * 词组弹窗显示门与折叠区（细案 v3 §5.4 ／ PD delta §1–§3）。纯函数，不 import Vue。
 *
 * 三分支：
 * - 无 senses（含 2,977 未过闸 A 条目）→ 仅 `词组义`＋defs；
 * - 有 senses 且显示门过（本地 annotated/unique；cloud 校准前不算）→ `本句义`＋`词典义`；
 * - 有 senses 但门不过 → 顶部 `本句义暂未确定，以下为词典释义。`＋`词典义`。
 *
 * 闸 B（既有 870 senses／614 examples／pattern）：2026-12-25 LG 复核通过后
 * - `existingSensesApproved`／`wordnetAttributionReady` 已开（词典义列表／本句义可显示）；
 * - 折叠区 `搭配与例句`（examples/pattern）已开（`assetGateBPassed=true`）：例句逐条附
 *   原著书名＋作者（`gutenbergAttribution`，律师 B3 口径）；
 * - `rareSenseVerified` 仍 false。
 */

import { gutenbergAttribution } from './gutenbergAttribution.js'

export const PHRASE_ASSET_GATE_B_PASSED = true
// 2026-12-25 LG 复核通过＋例句署名（书名＋作者）已补：既有 senses 放行、WordNet 署名声明已落（legalDocs §七）、闸 B 折叠区开。
export const PHRASE_EXISTING_SENSES_APPROVED = true
export const PHRASE_WORDNET_ATTRIBUTION_READY = true
export const PHRASE_RARE_SENSE_VERIFIED = false

/** 三支逐字文案（PD delta §1／§2／§3）。 */
export const PHRASE_FALLBACK_LINE = '本句义暂未确定，以下为词典释义。'
export const PHRASE_FOLD_TITLE = '搭配与例句'
export const PHRASE_FOLD_PATTERN_LABEL = '常见搭配'
export const PHRASE_FOLD_EXAMPLES_LABEL = '例句'
export const PHRASE_FOLD_EXPAND = '展开'
export const PHRASE_FOLD_COLLAPSE = '收起'
export const PHRASE_RARE_PREFIX = '熟词僻义：常见义为 '

export const DEFAULT_DISPLAY_FLAGS = Object.freeze({
  assetGateBPassed: PHRASE_ASSET_GATE_B_PASSED,
  existingSensesApproved: PHRASE_EXISTING_SENSES_APPROVED,
  wordnetAttributionReady: PHRASE_WORDNET_ATTRIBUTION_READY,
  rareSenseVerified: PHRASE_RARE_SENSE_VERIFIED,
  // 2026-12-25：P1 开闸后 cloud 判定直接显示「本句义」（来源标签为「模型判断」）。
  cloudCalibrated: true,
})

function flagsOf(opts) {
  return { ...DEFAULT_DISPLAY_FLAGS, ...(opts || {}) }
}

/** 单个义项是否允许展示：`wn` 需署名声明；其余（drafted 等）需既有义项放行。 */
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
 * 本地只认 `annotated`／`unique`；`fallback` 不算；`cloud` 在校准字段/阈值契约前一律不算。
 */
export function gateCurrentSense(resolution, senses, opts = {}) {
  const o = flagsOf(opts)
  if (!Array.isArray(senses) || !senses.length) return null
  const r = resolution || {}
  if (!Number.isInteger(r.rank)) return null
  const localOk = r.state === 'annotated' || r.state === 'unique'
  const cloudOk = r.state === 'cloud' && o.cloudCalibrated === true
  if (!localOk && !cloudOk) return null
  const sense = senses.find(s => s.rank === r.rank) || null
  if (!sense) return null
  return senseSourceAllowed(sense, o) ? sense : null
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
      if (text) examples.push({ text, attribution: gutenbergAttribution(ex && ex.src) })
    }
  }
  if (!pattern && !examples.length) return empty
  return { available: true, pattern, examples }
}

/**
 * 熟词僻义（PD-31 O-1 裁 A）：仅金标验证通过且有已验证「常见义」时返回文案；
 * `rank≠1` 不自动当僻义；未验证不显示。
 */
export function rareSenseLabel(sense, opts = {}) {
  const o = flagsOf(opts)
  if (o.rareSenseVerified !== true) return ''
  if (!sense || sense.rare !== true) return ''
  const common = typeof sense.commonZh === 'string' ? sense.commonZh.trim() : ''
  if (!common) return ''
  return PHRASE_RARE_PREFIX + common
}

/**
 * 弹窗模型（WordPopup 唯一数据源）。
 * @returns {{mode:'senses'|'defs'|'none', senses:object[], currentSense:object|null,
 *   fallbackLine:string, fold:{available:boolean,pattern:string,examples:{text:string,attribution:string}[]}, rareLabel:string}}
 */
export function buildPopupModel(phraseInfo, opts = {}) {
  const o = flagsOf(opts)
  const allSenses = Array.isArray(phraseInfo?.senses) ? phraseInfo.senses : []
  const defs = Array.isArray(phraseInfo?.defs) ? phraseInfo.defs : []
  const senseMode = (senses) => {
    const currentSense = gateCurrentSense(phraseInfo?.resolution, senses, o)
    return {
      mode: 'senses',
      senses,
      currentSense,
      fallbackLine: currentSense ? '' : PHRASE_FALLBACK_LINE,
      fold: foldModel(currentSense, senses, o),
      rareLabel: currentSense ? rareSenseLabel(currentSense, o) : '',
    }
  }
  if (allSenses.length) {
    const visible = shownSenses(allSenses, o)
    if (visible.length) return senseMode(visible)
    // 全部义项被闸 B 挡住（如 drafted 169）：回落 词组义＋defs；无 defs 时也不弹词组态。
    return defs.length
      ? { mode: 'defs', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o), rareLabel: '' }
      : { mode: 'none', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o), rareLabel: '' }
  }
  if (defs.length) {
    return { mode: 'defs', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o), rareLabel: '' }
  }
  return { mode: 'none', senses: [], currentSense: null, fallbackLine: '', fold: foldModel(null, [], o), rareLabel: '' }
}
