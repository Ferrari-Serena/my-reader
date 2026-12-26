/**
 * 阅读器 v2 P1（方案台账 §8.5.2 / §8.4.1）—— 章节模型纯函数：
 *   · classifyTitle(title)      标题 → 'front' | 'body' | 'back'（词表＋正则；EPUB/PDF/TXT 共用）
 *   · splitFallbackChapters(pages)  无 outline 的 PDF 兜底分章（小书单章「正文」；大书按 ≈12,000 字符／60 段切「节」）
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
