/**
 * 阅读器 v2 P1/P1.5（方案台账 §8.5.2 / §8.6 / §8.4.1）—— 章节模型纯函数：
 *   · classifyTitle(title)      标题 → 'front' | 'body' | 'back'（词表＋正则；EPUB/PDF/TXT 共用）
 *   · splitFallbackChapters(pages)  无 outline 的 PDF 兜底分章（小书单章「正文」；大书按 ≈12,000 字符／60 段切「节」）
 *   · detectHeadings(pageLines)  P1.5：PDF 无 outline 时按版式特征（字号/位置/标题正则/排除目录页）检测章节标题
 *   · chaptersFromHeadings(pages, headings)  按检出的标题切章（source:'heading'；标题行从正文剥离）
 *
 * P1.5 是独立评估：纯函数＋fixture（test-fixtures/pdf-headings-fixtures.json）；
 * 候选 <2 / 只有 1 页有标题 / 疑似误报 → accepted:false，调用方回退 splitFallbackChapters（P0/P1 兜底）。
 *
 * 规则来自 2026-12-26 Ferrari 六项裁定（§8.2）：
 *   · Prologue / Epilogue / Introduction 默认正文；
 *   · 致谢／注释／索引／作者介绍 归后记（back）；封面／版权／目录／前言／序 归前置（front）；
 *   · source:'fallback' 的章标题不朗读（shouldReadTitle 已挡），绝不造 Page N 假章。
 *
 * 纯函数、无依赖，可在 Node 里直接单测（verify-import.mjs）。
 */

export const CHAPTER_ROLES = Object.freeze(['front', 'body', 'back'])
export const CHAPTER_SOURCES = Object.freeze(['outline', 'heading', 'spine', 'txt', 'fallback'])

/** 兜底分章阈值（§8.2 决策 1）：超过任一阈值 → 切成「节」 */
export const FALLBACK_CHAR_LIMIT = 12000
export const FALLBACK_PARAGRAPH_LIMIT = 60

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const stripDecor = (s) => norm(s).replace(/^[\s"'“”‘’(\[（【《]+|[\s"'“”‘’)\]）】》:：.。!！?？—–-]+$/g, '').trim()

// 前置页：封面/版权/目录/前言/序/题记/献词/插图目录/作者其他作品
const FRONT_RE = new RegExp(
  '^(?:' + [
    'cover', 'front cover', 'title page', 'half[- ]?title', 'frontispiece',
    'copyright(?: page)?', 'imprint', 'contents', 'table of contents', 'toc',
    'epigraph', 'dedication', 'foreword', 'preface', 'front matter',
    'list of (?:illustrations|figures|maps|tables)', 'illustrations', 'maps?',
    'also by', 'other books by', 'praise for',
  ].join('|') + ')(?:\\b|$)',
  'i'
)

// 后记：致谢/注释/索引/参考文献/附录/作者介绍/后记/跋
const BACK_RE = new RegExp(
  '^(?:' + [
    'acknowledg(?:e)?ments?', 'notes', 'endnotes', 'footnotes?', 'index',
    'bibliography', 'references', 'works cited', 'further reading',
    'about the author', "author'?s? note", 'afterword', 'appendix', 'appendices',
    'glossary', 'colophon', 'back matter', 'backmatter',
  ].join('|') + ')(?:\\b|$)',
  'i'
)

// 明确正文（优先级高于词表误伤；Prologue/Epilogue/Introduction 按裁定是正文）
const BODY_RE = /^(?:prologue|epilogue|introduction|chapter|part|book|epilogue|conclusion)\b/i

const FRONT_CN_RE = /^(?:封面|封底|书名页|扉页|版权|版权页|目录|目次|题记|献词|献辞|前言|序言|序|自序|导读|出版说明)(?:$|\s|[：:·—-])/
const BACK_CN_RE = /^(?:致谢|致谢辞|鸣谢|注释|尾注|脚注|索引|参考文献|引用文献|附录|后记|跋|作者简介|作者介绍|译后记|延伸阅读)(?:$|\s|[：:·—-])/

/**
 * 标题 → 章节角色。
 *   · Prologue / Epilogue / Introduction → body（Ferrari 2026-12-26 裁）
 *   · 致谢/注释/索引/作者介绍 → back；封面/版权/目录/前言/序 → front
 *   · 其余 → body（含 Chapter N / 中文「第X章」等）
 */
export function classifyTitle(title) {
  const t = stripDecor(title)
  if (!t) return 'body'
  if (BODY_RE.test(t)) return 'body'
  if (FRONT_RE.test(t) || FRONT_CN_RE.test(t)) return 'front'
  if (BACK_RE.test(t) || BACK_CN_RE.test(t)) return 'back'
  return 'body'
}

/**
 * 无 outline 的 PDF 兜底分章（纯函数）：
 *   · 小书（总字符 ≤ 12,000 且总段数 ≤ 60）→ 单章「正文」
 *   · 大书 → 按约每 12,000 字符或 60 段切「节 1」「节 2」…（source:'fallback'）
 *   · 绝不造 Page N 假章；标题不朗读靠 shouldReadTitle 的 source==='fallback'
 * @param {{paragraphs?: (string|{text?:string})[]}[]} pages
 * @returns {{title:string, role:'body', source:'fallback', paragraphs:string[]}[]}
 */
export function splitFallbackChapters(pages) {
  const paras = []
  for (const p of Array.isArray(pages) ? pages : []) {
    for (const raw of Array.isArray(p && p.paragraphs) ? p.paragraphs : []) {
      const t = norm(typeof raw === 'string' ? raw : (raw && raw.text))
      if (t) paras.push(t)
    }
  }
  if (!paras.length) return []
  const totalChars = paras.reduce((n, p) => n + p.length, 0)
  if (totalChars <= FALLBACK_CHAR_LIMIT && paras.length <= FALLBACK_PARAGRAPH_LIMIT) {
    return [{ title: '正文', role: 'body', source: 'fallback', paragraphs: paras }]
  }
  const out = []
  let cur = []
  let chars = 0
  const flush = () => {
    if (!cur.length) return
    out.push({ title: `节 ${out.length + 1}`, role: 'body', source: 'fallback', paragraphs: cur })
    cur = []
    chars = 0
  }
  for (const p of paras) {
    if (cur.length && (chars + p.length > FALLBACK_CHAR_LIMIT || cur.length >= FALLBACK_PARAGRAPH_LIMIT)) flush()
    cur.push(p)
    chars += p.length
  }
  flush()
  return out
}

// ── 阅读器 v2 P1.5（§8.5.2／§8.6）：PDF 无 outline 标题检测（纯函数）────────────
// 输入是 P0 两遍清洗后的行表（每页 { height, lines:[{ text, fontSize, x, width, y, h }] }）。
// 只用版式特征（字号比例、页顶位置）＋标题正则＋排除目录页，不做 OCR/扫描件识别。
// 目标：有标题的书切成真章节（source:'heading'，标题走 classifyTitle 标 role）；
// 没把握就 accepted:false，让调用方回退 splitFallbackChapters（只留 P0/P1 兜底）。
export const HEADING_MAX_CHARS = 80
export const HEADING_MAX_WORDS = 12
export const HEADING_FONT_STRONG = 1.22 // 字号 ≥ 正文 × 1.22 → 强标题信号
export const HEADING_FONT_WEAK = 1.15 // 字号 ≥ 正文 × 1.15 时需配合标题正则/前后置词表
export const HEADING_MIN_COUNT = 2 // 候选 ≥2 才启用自动分章（§8.8 风险 1）

const TOC_TITLE_RE = /^(?:contents|table of contents|目\s*录|目\s*次)$/i
const TOC_LEADER_RE = /(?:\.{2,}|…{2,}|·{2,})\s*\d{1,4}\s*$/

/**
 * 目录页（按段落判；outline 分章后的复核，2026-12-27）：
 * 一页的正文段落像「目录」——首段是 Contents/目录，或 ≥3 段是「标题……页码」(点线引导)。
 * 用途：书签（outline）把目录页误立成一章时（真机书：书签 "Chapter One" 指向 CONTENTS 页），
 * 由 pagesToChapters 把这一章降为 front——不进正文目录、不朗读、不上生成入口。
 * 只认点线引导＋无点的 Contents 标题（纯文字目录不认，避免把讲目录的正文章误伤）。
 */
export function looksLikeContentsChapter(paragraphs) {
  const list = (Array.isArray(paragraphs) ? paragraphs : [])
    .map((p) => norm(typeof p === 'string' ? p : (p && p.text)))
    .filter(Boolean)
  if (!list.length) return false
  if (TOC_TITLE_RE.test(list[0])) return true
  let leader = 0
  for (const p of list) if (TOC_LEADER_RE.test(p)) leader++
  return leader >= 3
}
// 编号小标题（"1. Introduction" / "2.1 Methods"）必须有编号点；普通 "80 QUARTERLY..." 这类页眉不算
const NUMBERED_HEADING_RE = /^\d{1,2}(?:\.\d{1,2})*\.\s+\S|^\d{1,2}(?:\.\d{1,2})+\s+\S/
const PAGE_NUMBER_TEXT_RE = /^(?:\d{1,4}|page\s+\d{1,4}|[ivxlcdm]{1,8})$/i

// 具名标题（章节名／前后置词）：字号≥弱阈值 或 页顶时可用
const HEADING_PATTERNS = [
  /^(?:chapter|ch\.?)\s*(?:\d{1,3}|[ivxlcdm]{1,8})(?:\b|$)/i,
  // 单词数字章号只有「独立成行／后跟分隔符」才算（避免 "Chapter two begins..." 这种正文句）
  /^(?:chapter|ch\.?)\s*(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:$|[:：.—–-])/i,
  /^(?:part|book)\s+(?:\d{1,3}|[ivxlcdm]{1,8})(?:\b|$)/i,
  /^(?:part|book)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:$|[:：.—–-])/i,
  /^(?:prologue|epilogue|introduction|conclusion|preface|foreword|afterword|acknowledge?ments?|appendix|contents|index|bibliography|references|notes|glossary)\b/i,
  /^第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节篇部卷回]/,
]

const isNamedHeading = (text) => HEADING_PATTERNS.some((re) => re.test(text))
const isHeadingPattern = (text) => isNamedHeading(text) || NUMBERED_HEADING_RE.test(text)

/** 标题形状：短、非整句（句中有句末标点/句末句号通常是正文句），且不是孤立页码 */
export function looksLikeHeading(text) {
  const t = norm(text)
  if (!t || t.length > HEADING_MAX_CHARS) return false
  if (PAGE_NUMBER_TEXT_RE.test(t)) return false
  const words = t.split(/\s+/).filter(Boolean)
  if (words.length > HEADING_MAX_WORDS) return false
  if (/[,;，；、]$/.test(t)) return false
  // 句中有句末标点 → 正文句；编号标题（"1. Introduction"）豁免
  if (/[.!?。！？]\s+\S/.test(t) && !NUMBERED_HEADING_RE.test(t)) return false
  // 句末句号（"This is the end."）→ 正文句；只有短编号标题（"Chapter 1."）豁免
  if (/[.。]$/.test(t) && !(t.length <= 20 && isHeadingPattern(t))) return false
  return true
}

/** 目录页：首页是 Contents/目录，或 ≥3 行带「点线引导＋页码」 */
function isTocPage(page) {
  const lines = (Array.isArray(page && page.lines) ? page.lines : []).filter((l) => l && norm(l.text))
  if (!lines.length) return false
  if (TOC_TITLE_RE.test(norm(lines[0].text))) return true
  let leader = 0
  for (const l of lines) if (TOC_LEADER_RE.test(norm(l.text))) leader++
  return leader >= 3
}

/** 正文字号：按字符数加权的字号中位数（跨全书；避开个别整页大字号干扰） */
function bodyFontSize(pages) {
  const hist = new Map()
  let total = 0
  for (const p of pages) {
    for (const l of Array.isArray(p && p.lines) ? p.lines : []) {
      if (!l) continue
      const fs = Number(l.fontSize ?? l.h) || 0
      const n = norm(l.text).length
      if (!(fs > 0) || !n) continue
      hist.set(fs, (hist.get(fs) || 0) + n)
      total += n
    }
  }
  if (!total) return 0
  let acc = 0
  const keys = [...hist.keys()].sort((a, b) => a - b)
  for (const k of keys) {
    acc += hist.get(k)
    if (acc >= total / 2) return k
  }
  return keys[keys.length - 1] || 0
}

/**
 * PDF 无 outline 标题检测（纯函数）。
 * @param {{height?:number, lines:object[]}[]} pageLines 清洗后的逐页行表
 * @returns {{accepted:boolean, headings:{page:number,title:string,role:string}[], reason:string}}
 */
export function detectHeadings(pageLines) {
  const pages = Array.isArray(pageLines) ? pageLines : []
  const bodyFs = bodyFontSize(pages)
  const out = []
  const seen = new Set()
  for (let pi = 0; pi < pages.length; pi++) {
    const p = pages[pi] || {}
    if (isTocPage(p)) continue
    const height = Number(p.height) || 0
    const lines = (Array.isArray(p.lines) ? p.lines : []).filter((l) => l && norm(l.text))
    for (let li = 0; li < lines.length; li++) {
      const l = lines[li]
      const text = norm(l.text)
      if (!looksLikeHeading(text)) continue
      // 页边 ±10%（页眉/页脚带页码的 running header 常在这里）不参与标题候选
      const cy = (Number(l.y) || 0) + (Number(l.h ?? l.fontSize) || 0) / 2
      if (height > 0 && (cy >= height * 0.9 || cy <= height * 0.1)) continue
      const fs = Number(l.fontSize ?? l.h) || 0
      const ratio = bodyFs > 0 ? fs / bodyFs : 1
      const strong = ratio >= HEADING_FONT_STRONG
      const weak = ratio >= HEADING_FONT_WEAK
      const namedHit = isNamedHeading(text)
      const numberedHit = NUMBERED_HEADING_RE.test(text)
      const matter = classifyTitle(text) !== 'body'
      // 页顶：行序 ≤2 或在页面上方 25%（pdfjs y 轴向上）
      const top = li <= 1 || (height > 0 && (Number(l.y) || 0) >= height * 0.75)
      const ok = strong || (weak && (namedHit || numberedHit || matter)) || (namedHit && top)
      if (!ok) continue
      const key = text.toLowerCase()
      if (seen.has(key)) continue // 同文重复（页眉/书眉）只取首次
      seen.add(key)
      out.push({ page: pi + 1, title: text, role: classifyTitle(text), fontSize: fs })
    }
  }
  const pagesWith = new Set(out.map((h) => h.page)).size
  if (out.length < HEADING_MIN_COUNT) return { accepted: false, headings: [], reason: 'headings<2' }
  if (pagesWith < 2) return { accepted: false, headings: [], reason: 'pages<2' }
  if (out.length > pages.length) return { accepted: false, headings: [], reason: 'too-dense' }
  return {
    accepted: true,
    headings: out.map(({ page, title, role }) => ({ page, title, role })),
    reason: 'ok',
  }
}

/**
 * 按检出的标题切章（纯函数）。
 *   · 标题段落与标题同文 → 从正文剥离；同页段首含标题＋正文 → 余下文字留在章首段；
 *   · 标题前的内容 → Front matter（role front）；标题 role 走 classifyTitle；source 恒 'heading'；
 *   · 标题找不到对应段落 → 以该页段首为章起点（不丢内容）。
 * @param {{paragraphs?:string[]}[]} pages 已清洗 / 切段的页
 * @param {{page:number,title:string}[]} headings detectHeadings 的产物
 */
export function chaptersFromHeadings(pages, headings) {
  const list = Array.isArray(pages) ? pages : []
  const hs = (Array.isArray(headings) ? headings : [])
    .filter((h) => h && norm(h.title) && Number.isInteger(h.page) && h.page >= 1 && h.page <= list.length)
  const flat = []
  const pageStart = new Map()
  for (let i = 0; i < list.length; i++) {
    pageStart.set(i + 1, flat.length)
    for (const raw of Array.isArray(list[i] && list[i].paragraphs) ? list[i].paragraphs : []) {
      const t = norm(raw)
      if (t) flat.push(t)
    }
  }
  const marks = []
  for (const h of hs) {
    const title = norm(h.title)
    const hl = title.toLowerCase()
    const startIdx = pageStart.get(h.page) ?? flat.length
    const endIdx = h.page < list.length ? (pageStart.get(h.page + 1) ?? flat.length) : flat.length
    let found = -1
    let rest = ''
    for (let i = startIdx; i < endIdx; i++) {
      const t = flat[i]
      const tl = t.toLowerCase()
      if (tl === hl) { found = i; break }
      if (tl.startsWith(hl) && /^[\s:：.—–-]/.test(t.slice(title.length))) {
        found = i
        rest = t.slice(title.length).replace(/^[\s:：.—–-]+/, '').trim()
        break
      }
    }
    if (found < 0) found = startIdx // 标题行不在段落里 → 该页段首起头
    if (marks.length && found <= marks[marks.length - 1].paraIdx) continue
    marks.push({ paraIdx: found, rest, title })
  }
  if (!marks.length) return []
  const chapters = []
  const pre = flat.slice(0, marks[0].paraIdx)
  if (pre.length) chapters.push({ title: 'Front matter', role: 'front', source: 'heading', paragraphs: pre })
  for (let mi = 0; mi < marks.length; mi++) {
    const m = marks[mi]
    const end = mi + 1 < marks.length ? marks[mi + 1].paraIdx : flat.length
    const paras = []
    if (m.rest) paras.push(m.rest)
    for (let i = m.paraIdx + 1; i < end; i++) paras.push(flat[i])
    if (!paras.length) continue
    const role = looksLikeContentsChapter(paras) ? 'front' : classifyTitle(m.title)
    chapters.push({ title: m.title, role, source: 'heading', paragraphs: paras })
  }
  return chapters
}
