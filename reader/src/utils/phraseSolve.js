/**
 * 词组消歧纯函数（前端运行时与 Node 离线标注生成器共用）。
 *
 * 设计原则：
 * - 本模块不 import Vue / 浏览器 API，可在 Node 脚本中直接执行；
 * - 前端运行时仍以 L1 cue 为基准；有静态标注时优先用标注结果；
 * - 静态标注 = 离线预计算，未命中标注再回落到现有 L1，最后才由云端兜底。
 *
 * 标注记录形状：
 *   { chapterId, paragraphId, start, end, phrase, rank, source }
 * 其中 start/end 与 `scanParagraphText` 的 token 下标同口径。
 *
 * 词组 span 统一形状（细案 v3 · B1）：
 *   { base, defs, start, end, parts:[{start,end},…], split, match }
 * - 连续匹配：parts=[{start,end}]、split=false、match='contiguous'；
 * - 可分离匹配：parts 两段（verb／particle），start/end 为整体范围（含 gap）、
 *   split=true、match='separable'；gap 中宾语不标词组、可正常点词。
 * - 可分离 pattern.enabled 默认 false，仅金标 FPR≤2% 且 TP+FP≥100 后按清单启用。
 */

export const SENTENCE_END = /[.!?]$/
/** 可分离匹配与分句共用的停标点（剥离引号/括号后判结尾）。 */
export const SEP_STOP = /[.!?;]$/
export const SEPARABLE_MAX_GAP = 5
export const SEPARABLE_STOP = Object.freeze(['.', '!', '?', ';'])

/** 只剥掉贴在词两头的引号/括号，保留句末标点供 SEP_STOP 判定（`up."`/`up.)`/`up;`）。 */
export function stripEdgeQuotes(raw) {
  return String(raw || '').replace(/^["'“”‘’(\[{]+|["'“”‘’)\]}]+$/g, '')
}

/** token 是否是句末（含分号；引号/括号收尾不影响判定）。 */
export function endsSentence(raw) {
  return SEP_STOP.test(stripEdgeQuotes(raw))
}

export function cleanToken(tok) {
  return String(tok || '')
    .replace(/^[^a-zA-Z]+|[^a-zA-Z']+$/g, '')
    .toLowerCase()
}

export function cueTier(cue) {
  if (!cue) return 'none'
  return cue.startsWith('^') ? 'low' : 'high'
}

/** cue 正则预编译缓存（同一 cue 只编译一次；2026-12-25 微优化）。 */
const cueRegexCache = new Map()
function cueRegex(cue) {
  let re = cueRegexCache.get(cue)
  if (!re) {
    re = new RegExp(cue, 'i')
    cueRegexCache.set(cue, re)
  }
  return re
}

/** 词组（主形＋forms）在句中的所有连续出现（大小写不敏感，长形优先；合并重叠）。 */
function phraseOccurrences(sentence, phrase, forms) {
  const out = []
  const seen = new Set()
  const list = [phrase, ...(Array.isArray(forms) ? forms : [])]
  for (const raw of list) {
    const s = typeof raw === 'string' ? raw.trim() : ''
    const key = s.toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const src = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
    const re = new RegExp('\\b' + src + '\\b', 'gi')
    let m
    while ((m = re.exec(sentence)) !== null) {
      out.push({ start: m.index, end: m.index + m[0].length })
      if (m.index === re.lastIndex) re.lastIndex++
    }
  }
  out.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = []
  for (const o of out) {
    const last = merged[merged.length - 1]
    if (last && o.start < last.end) {
      if (o.end > last.end) last.end = o.end
      continue
    }
    merged.push({ ...o })
  }
  return merged
}

function overlapsRange(o, anchor) {
  return anchor.start < o.end && o.start < anchor.end
}

/**
 * span 锚定（P0 · 2026-12-25）：只让 cue 匹配「被点击的那一处 occurrence」。
 * 做法＝同句其它 occurrence 的字母换成 x（保持长度/词边界），被点那一处原样保留；
 * 找不到与 anchor 重叠的 occurrence 时原样返回（保持旧行为，绝不把句子清空）。
 */
function maskOtherOccurrences(sentence, phrase, forms, anchor) {
  if (!anchor || !phrase) return sentence
  const occ = phraseOccurrences(sentence, phrase, forms)
  if (!occ.some(o => overlapsRange(o, anchor))) return sentence
  let out = ''
  let pos = 0
  for (const o of occ) {
    if (overlapsRange(o, anchor)) continue
    out += sentence.slice(pos, o.start) + sentence.slice(o.start, o.end).replace(/[A-Za-z]/g, 'x')
    pos = o.end
  }
  return out + sentence.slice(pos)
}

/**
 * 用命中 token 所在句子跑 L1（`cue` 正则），与 generator/l1_probe.py 同口径。
 * 返回 `unique`（唯一显式 marker）/ `fallback`（唯一兜底，只排序、不打 ★）/
 * `literal`（命中义项的 cue 标了 `cue_kind:'literal'`：只是短语字面出现，不算 unique，交云端二选一）/
 * `multi`（≥2）/ `zero`（0）；空 cue 不命中。
 * opts.phrase/opts.anchor：给了就只认覆盖被点击 occurrence 的 cue 命中（span 锚定）。
 */
export function resolvePhraseSense(entry, sentence, opts = {}) {
  const senses = entry?.senses || []
  const hits = []
  const text = opts && opts.anchor
    ? maskOtherOccurrences(sentence || '', opts.phrase, entry?.forms, opts.anchor)
    : (sentence || '')
  for (const s of senses) {
    if (!s.cue) continue
    const tier = cueTier(s.cue)
    if (cueRegex(s.cue).test(text)) hits.push({ rank: s.rank, tier, literal: s.cue_kind === 'literal' })
  }
  if (hits.length === 1) {
    if (hits[0].literal) return { state: 'literal', rank: null, hits }
    return { state: hits[0].tier === 'high' ? 'unique' : 'fallback', rank: hits[0].rank, hits }
  }
  if (hits.length >= 2) return { state: 'multi', rank: null, hits }
  return { state: 'zero', rank: null, hits }
}

/**
 * 取 tokenIdx 所在的一句（tokenIdx 与模板里 `para.text.split(/(\s+)/)` 对齐）。
 * 句边界与可分离 span 同一规则：剥引号/括号后以 `[.!?;]` 判停（RT 回执）。
 */
export function sentenceForToken(text, tokenIdx) {
  const tokens = String(text || '').split(/(\s+)/)
  let start = 0
  for (let i = tokenIdx - 1; i >= 0; i--) {
    if (/\S/.test(tokens[i]) && endsSentence(tokens[i])) {
      start = i + 1
      break
    }
  }
  let end = tokens.length - 1
  if (/\S/.test(tokens[tokenIdx]) && endsSentence(tokens[tokenIdx])) {
    end = tokenIdx
  } else {
    for (let i = tokenIdx + 1; i < tokens.length; i++) {
      if (/\S/.test(tokens[i]) && endsSentence(tokens[i])) {
        end = i
        break
      }
    }
  }
  return tokens.slice(start, end + 1).join('').replace(/\s+/g, ' ').trim()
}

/**
 * 与 sentenceForToken 同规则，但额外返回「每个段内 token 在规范句中的字符区间」，
 * 供 span 锚定把被点击词组 occurrence 映射到句内字符位置。
 * @returns {{sentence:string, tokenRanges:Map<number,{start:number,end:number}>}}
 */
export function sentenceContextForToken(text, tokenIdx) {
  const tokens = String(text || '').split(/(\s+)/)
  let start = 0
  for (let i = tokenIdx - 1; i >= 0; i--) {
    if (/\S/.test(tokens[i]) && endsSentence(tokens[i])) {
      start = i + 1
      break
    }
  }
  let end = tokens.length - 1
  if (/\S/.test(tokens[tokenIdx]) && endsSentence(tokens[tokenIdx])) {
    end = tokenIdx
  } else {
    for (let i = tokenIdx + 1; i < tokens.length; i++) {
      if (/\S/.test(tokens[i]) && endsSentence(tokens[i])) {
        end = i
        break
      }
    }
  }
  const tokenRanges = new Map()
  let out = ''
  for (let i = Math.max(0, start); i <= end; i++) {
    const t = tokens[i]
    if (t == null || t === '') continue
    if (/^\s+$/.test(t)) {
      if (out.length) out += ' '
      continue
    }
    const s0 = out.length
    out += t
    tokenRanges.set(i, { start: s0, end: out.length })
  }
  return { sentence: out.trim(), tokenRanges }
}

/** 由 sentenceContextForToken 的结果取 span（词组）在句内的字符区间；取不到回 null。 */
export function phraseAnchor(ctx, span) {
  if (!ctx || !ctx.tokenRanges || !span) return null
  const first = ctx.tokenRanges.get(span.start)
  const last = ctx.tokenRanges.get(span.end)
  if (!first || !last || last.end <= first.start) return null
  return { start: first.start, end: last.end }
}

/** 出厂可分离 pattern：verb+particle 条目默认生成，`enabled` 恒为 false。 */
export function separablePatternFor(entry) {
  if (!entry || !entry.verb || !entry.particle) return null
  if (entry.pattern && entry.pattern.type === 'separable') return entry.pattern
  return {
    type: 'separable',
    verb: entry.verb,
    particle: entry.particle,
    maxGap: SEPARABLE_MAX_GAP,
    stop: [...SEPARABLE_STOP],
    enabled: false,
  }
}

/**
 * 由 phrases 数据构建匹配索引。
 * @param {Record<string, object>} entries basePhrase -> entry
 * @returns {{matchIndex: Map<string, object>, maxPhraseWords: number, separableIndex: Map<string, object[]>}}
 */
export function buildMatchIndex(entries = {}) {
  const idx = new Map()
  const separableIndex = new Map()
  let maxPhraseWords = 2
  for (const [base, entry] of Object.entries(entries)) {
    const wc = base.split(' ').length
    if (wc > maxPhraseWords) maxPhraseWords = wc
    idx.set(base, { base, entry, wordCount: wc })
    for (const form of entry.forms || []) {
      const fwc = form.split(' ').length
      if (fwc > maxPhraseWords) maxPhraseWords = fwc
      idx.set(form, { base, entry, wordCount: fwc })
    }

    // 可分离：只收 enabled=true 且 base 为两词（verb + particle）的条目；
    // 动词屈折形从 forms 剥掉尾部 particle 得到（forms 已覆盖屈折形）。
    const pattern = separablePatternFor(entry)
    if (!pattern || pattern.enabled !== true) continue
    if (base.trim().split(/\s+/).length !== 2) continue
    const particle = pattern.particle
    const verbForms = new Set([pattern.verb])
    for (const form of entry.forms || []) {
      const words = String(form).trim().split(/\s+/)
      if (words.length === 2 && words[1] === particle) verbForms.add(words[0])
    }
    const maxGap = Number.isInteger(pattern.maxGap) ? pattern.maxGap : SEPARABLE_MAX_GAP
    for (const verbToken of verbForms) {
      if (!verbToken) continue
      const list = separableIndex.get(verbToken) || []
      list.push({ base, entry, particle, maxGap })
      separableIndex.set(verbToken, list)
    }
  }
  return { matchIndex: idx, maxPhraseWords, separableIndex }
}

/** token 是否落在 span 的高亮段（可分离只看 parts，gap 中宾语不算）。 */
export function spanContainsToken(span, tokenIdx) {
  if (!span) return false
  const parts = Array.isArray(span.parts) && span.parts.length
    ? span.parts
    : [{ start: span.start, end: span.end }]
  return parts.some(p => tokenIdx >= p.start && tokenIdx <= p.end)
}

/**
 * 候选消解：连续优先 → 长者优先（end-start 大）→ 先到先得；整体范围冲突即弃。
 * @param {{start:number,end:number,priority:number}[]} candidates priority 0=contiguous 1=separable
 */
export function resolveSpanCandidates(candidates = []) {
  const ordered = [...candidates].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    const lenDiff = (b.end - b.start) - (a.end - a.start)
    if (lenDiff !== 0) return lenDiff
    return a.start - b.start
  })
  const accepted = []
  for (const cand of ordered) {
    const clash = accepted.some(a => cand.start <= a.end && a.start <= cand.end)
    if (!clash) accepted.push(cand)
  }
  return accepted.sort((a, b) => a.start - b.start)
}

function contiguousSpan(slice, hit) {
  const start = slice[0].idx
  const end = slice[slice.length - 1].idx
  return {
    start,
    end,
    base: hit.base,
    defs: hit.entry.defs || [],
    parts: [{ start, end }],
    split: false,
    match: 'contiguous',
  }
}

function separableSpan(verbWord, particleWord, hit) {
  const start = verbWord.idx
  const end = particleWord.idx
  return {
    start,
    end,
    base: hit.base,
    defs: hit.entry.defs || [],
    parts: [
      { start: verbWord.idx, end: verbWord.idx },
      { start: particleWord.idx, end: particleWord.idx },
    ],
    split: true,
    match: 'separable',
  }
}

/**
 * 扫描段落，返回词组高亮范围。纯函数版（与 usePhrases.scanParagraph 同口径）。
 * @param {string} text 段落原文
 * @param {Map<string, object>} matchIndex buildMatchIndex 产出的匹配表
 * @param {number} maxPhraseWords 最长短语词数
 * @param {Map<string, object[]>} [separableIndex] buildMatchIndex 产出的可分离索引（缺省=不跑可分离）
 * @returns {{start:number, end:number, base:string, defs:string[], parts:{start:number,end:number}[], split:boolean, match:'contiguous'|'separable'}[]}
 */
export function scanParagraphText(text, matchIndex, maxPhraseWords = 2, separableIndex = null) {
  const tokens = String(text || '').split(/(\s+)/)
  const words = []
  for (let i = 0; i < tokens.length; i++) {
    if (/\S/.test(tokens[i])) {
      words.push({ idx: i, clean: cleanToken(tokens[i]), raw: tokens[i] })
    }
  }

  const candidates = []
  const claimed = new Set()

  // 第 ① 遍：连续匹配（原口径，优先）
  for (let wi = 0; wi < words.length; wi++) {
    if (claimed.has(wi)) continue
    for (let len = Math.min(maxPhraseWords, words.length - wi); len >= 2; len--) {
      const slice = words.slice(wi, wi + len)
      if (slice.slice(0, -1).some(w => endsSentence(w.raw))) continue
      if (slice.some((w, k) => k > 0 && claimed.has(wi + k))) continue
      const key = slice.map(w => w.clean).filter(Boolean).join(' ')
      if (slice.some(w => !w.clean)) continue
      const hit = matchIndex.get(key)
      if (!hit) continue
      candidates.push({ ...contiguousSpan(slice, hit), priority: 0 })
      for (let k = 0; k < len; k++) claimed.add(wi + k)
      break
    }
  }

  // 第 ② 遍：可分离匹配（只跑 enabled 的 pattern；gap=verb 与 particle 之间词 token 数）
  if (separableIndex && separableIndex.size) {
    for (let wi = 0; wi < words.length; wi++) {
      if (claimed.has(wi)) continue
      const verbWord = words[wi]
      if (!verbWord.clean || endsSentence(verbWord.raw)) continue
      const hits = separableIndex.get(verbWord.clean)
      if (!hits) continue
      for (const hit of hits) {
        let gap = 0
        let particleAt = -1
        for (let wj = wi + 1; wj < words.length; wj++) {
          const cur = words[wj]
          if (claimed.has(wj)) break
          if (cur.clean === hit.particle) {
            particleAt = wj
            break
          }
          if (endsSentence(cur.raw)) break
          gap++
          if (gap > hit.maxGap) break
        }
        if (particleAt < 0) continue
        if (gap > hit.maxGap) continue
        candidates.push({ ...separableSpan(verbWord, words[particleAt], hit), priority: 1 })
      }
    }
  }

  return resolveSpanCandidates(candidates).map(({ priority, ...span }) => span)
}

/**
 * 静态标注查表 key。与前端段落 span 的 paragraphId/start/end 同口径。
 */
export function annotationKey(paragraphId, start, end) {
  return `${paragraphId}:${start}:${end}`
}

/**
 * 把离线标注数组建成 O(1) 查找表。
 * @param {Array<{paragraphId:string,start:number,end:number}>} annotations
 * @returns {Map<string, object>}
 */
export function buildAnnotationIndex(annotations = []) {
  const map = new Map()
  for (const a of annotations || []) {
    if (!a || !a.paragraphId || !Number.isInteger(a.start) || !Number.isInteger(a.end)) continue
    map.set(annotationKey(a.paragraphId, a.start, a.end), a)
  }
  return map
}

/**
 * 优先静态标注，未命中回落到 L1 cue。
 * @param {object} entry phrases 条目
 * @param {string} sentence 命中短语所在句
 * @param {object} [annotation] 静态标注记录（含 rank）
 * @returns {object} 与 resolvePhraseSense 同形的 resolution
 */
export function resolvePhraseSenseWithAnnotation(entry, sentence, annotation, opts = {}) {
  const senses = entry?.senses || []
  const rank = annotation?.rank
  if (Number.isInteger(rank) && senses.some(s => s.rank === rank)) {
    return { state: 'annotated', rank, hits: [{ rank, tier: 'annotated' }] }
  }
  return resolvePhraseSense(entry, sentence, opts)
}
