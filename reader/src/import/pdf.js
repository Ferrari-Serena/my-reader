/**
 * PDF（有文本层）导入（第 5 步 5.1 / 5.4）。
 *
 * 只取文本，不渲染 —— 所以 disableFontFace，也不需要 standardFontDataUrl
 * （缺标准字体的告警只影响显示，不影响取字）。
 *
 * 分两层：
 *   · 纯函数（groupLines / cleanPageLines / isPageNumberLine / linesToParagraphs / pagesToChapters）
 *     —— 可在 Node 里直接单测；
 *   · parsePdf —— 壳，只负责调 pdfjs 把页取出来喂给上面几个，并逐页算三量。
 *     阅读器 v2 P0 起先做**两遍行级清洗**（cleanPageLines）：删孤立页码行与跨 ≥3 页页边重复行，
 *     再 linesToParagraphs。OCR 扫描版 PDF 没有文字层，本清洗只作用于文字层（OCR 块不走这里）。
 *
 * 逐页三量（BYO-OCR S8 §11.1.2，b2）：`vis`＝切段结果的可见码点合计（visOf 口径）；
 * `cov`＝非空文字项包围盒面积之和 / 页面面积；verdict 由 verdictOf 按 §11.1.4 判。
 * 有 OCR 结果（ocrByPage）时在 pagesToChapters 之前逐页走 mergePage（§11.2 三分支）。
 *
 * pdfjs 的取法有个坑（2026-10-05 实测）：非 legacy 版在 Node 里 import 就炸
 * （"hashOriginal.toHex is not a function"，它自己会提示用 legacy 构建）。
 * 所以这里 pdfjs 由调用方注入（测试注入 legacy 版），浏览器侧默认走正式构建。
 */
import { ImportError, throwIfAborted } from './errors.js'
import { collapse } from './book.js'
import { mergePage, visOf, verdictOf } from './ocrMerge.js'
import { classifyTitle, splitFallbackChapters, detectHeadings, chaptersFromHeadings, looksLikeContentsChapter } from './chapters.js'

/** 只取文本时的加载参数；verbosity:0 压掉「缺标准字体」这类与我们无关的告警 */
export const PDF_LOAD_OPTIONS = {
  useWorkerFetch: false,
  isEvalSupported: false,
  disableFontFace: true,
  verbosity: 0,
}

/** 页图栅格化（BYO-OCR 送页）：要真正渲染，所以不能 disableFontFace */
export const PDF_OCR_LOAD_OPTIONS = {
  useWorkerFetch: false,
  isEvalSupported: false,
  verbosity: 0,
}

export async function loadPdfjs(injected) {
  if (injected) return injected
  installPdfjsPolyfills()
  const mod = await import('pdfjs-dist')
  if (!mod.GlobalWorkerOptions.workerSrc) {
    // Vite 的 ?url：把 worker 当静态资源发出去，路径由构建产物决定
    const { default: url } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
    mod.GlobalWorkerOptions.workerSrc = url
  }
  return mod
}

export function pdfjsMissingApis() {
  const miss = []
  if (typeof Promise.withResolvers !== 'function') miss.push('Promise.withResolvers')
  if (typeof Promise.try !== 'function') miss.push('Promise.try')
  if (typeof Uint8Array.fromBase64 !== 'function') miss.push('Uint8Array.fromBase64')
  if (typeof Uint8Array.prototype.toBase64 !== 'function') miss.push('Uint8Array.prototype.toBase64')
  return miss
}
export function installPdfjsPolyfills() {
  if (typeof Promise.withResolvers !== 'function') {
    Promise.withResolvers = function () {
      let resolve, reject
      const promise = new this((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }
  }
  if (typeof Promise.try !== 'function') {
    Promise.try = function (fn, ...args) {
      return new this((resolve, reject) => { try { resolve(fn(...args)) } catch (e) { reject(e) } })
    }
  }
  if (typeof Uint8Array.fromBase64 !== 'function') {
    Uint8Array.fromBase64 = function (s) {
      const bin = atob(String(s)); const u = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
      return u
    }
  }
  if (typeof Uint8Array.prototype.toBase64 !== 'function') {
    Uint8Array.prototype.toBase64 = function () {
      let s = ''; for (let i = 0; i < this.length; i++) s += String.fromCharCode(this[i])
      return btoa(s)
    }
  }
}
function pdfLoadError(e) {
  const name = e && e.name
  if (name === 'PasswordException') return new ImportError('PDF_PASSWORD')
  const msg = String((e && e.message) || '')
  if (name === 'ReferenceError' || /withResolvers|Promise\.try|fromBase64|toBase64/.test(msg)) return new ImportError('PDF_BROWSER_OLD', msg)
  if (name === 'InvalidPDFException' || name === 'MissingPDFException') return new ImportError('PDF_INVALID', e.message)
  return new ImportError('PDF_INVALID', e && e.message ? e.message : String(e))
}

/**
 * 文本项 -> 行（纯函数）。
 * pdfjs 的 y 轴向上，所以按 y 降序 = 从上到下；同一行的判定用「y 差 <= 0.4 行高」。
 * 同一行内按 x 升序拼；词与词之间按 x 间距补空格（间距小就是同一个词被切断）。
 */
export function groupLines(items) {
  const rows = []
  for (const it of Array.isArray(items) ? items : []) {
    const str = it && it.str
    if (!str) continue
    const tr = it.transform || []
    const y = Number(tr[5]) || 0
    const x = Number(tr[4]) || 0
    const h = Number(it.height) || Math.abs(Number(tr[3]) || 0) || 10
    let row = rows.find(r => Math.abs(r.y - y) <= Math.max(1.5, 0.4 * h))
    if (!row) { row = { y, h, items: [] }; rows.push(row) }
    row.items.push({ x, str, width: Number(it.width) || 0 })
  }
  rows.sort((a, b) => b.y - a.y)
  return rows.map(r => {
    const parts = r.items.slice().sort((a, b) => a.x - b.x)
    let text = ''
    let prevEnd = null
    for (const p of parts) {
      if (prevEnd !== null && p.x - prevEnd > r.h * 0.3) text += ' '
      text += p.str
      prevEnd = p.x + p.width
    }
    const left = parts.length ? Math.min(...parts.map(p => p.x)) : 0
    const right = parts.length ? Math.max(...parts.map(p => p.x + p.width)) : 0
    // fontSize / x / width / y 一并带出（阅读器 v2 P0）：两遍行级清洗按 y/h 判页边区，
    // P1.5 的标题检测按 fontSize/x 判版式。right 与 h 旧字段保留，linesToParagraphs 照用。
    return {
      text: text.replace(/\s+/g, ' ').trim(),
      fontSize: r.h, x: left, width: right - left, y: r.y, h: r.h, right,
    }
  }).filter(l => l.text)
}

// ── 阅读器 v2 P0（方案台账 §8.5.1）：PDF 两遍行级清洗 ─────────────────────────
// 第一遍收集全页 lines（含 fontSize/x/width/y）→ 标记噪声行：
//   (a) 孤立纯页码行（纯数字 / 罗马数字 / Page N）
//   (b) 跨 ≥3 页在页边 ±10% 区重复出现的行（页眉／页脚／书名／章名）
// 第二遍删掉标记行再交给 linesToParagraphs。**不动句中数字**（只认整行）；OCR 扫描版 PDF
// 没有文字层，本清洗能力有限（OCR 块不走这里，见 ocrMerge）。
const ROMAN_NUMERAL_RE = /^m{0,4}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i
const MAX_ROMAN_LEN = 8

/** 这一行文字是不是「孤立页码」（整行只有它）：纯数字／Page N／罗马数字 */
export function isPageNumberLine(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return false
  if (/^\d{1,4}$/.test(t)) return true
  if (/^page\s+\d{1,4}$/i.test(t)) return true
  if (t.length <= MAX_ROMAN_LEN && ROMAN_NUMERAL_RE.test(t)) return true
  return false
}

// 「(page N)」页标：转写/重排过的 PDF 文字层常见——每跨一页就把 `(page N)` 写进正文（常在句子中间，
// 例如 "twisting her hands (page 2) together"），2026-12-27 真机书（Boy in the Striped Pajamas）215 个。
// 只认带括号的整词 page＋数字；`(see page 12)` 这种带上下文的引用不动。
const PAGE_MARKER_RE = /\(\s*page\s+\d{1,4}\s*\)/gi

/** 去掉文本里的 `(page N)` 页标（并收拢多余空格）；没有页标时原样返回（只收拢空白） */
export function stripPageMarkers(text) {
  return String(text ?? '').replace(PAGE_MARKER_RE, ' ').replace(/\s+/g, ' ').trim()
}

const normalizeLineKey = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** 行中心是否落在页边 ±10% 区（pdfjs y 轴向上：顶部 y 大、底部 y 小） */
function inMarginZone(line, pageHeight) {
  const h = Number(pageHeight) || 0
  if (!(h > 0) || !line) return false
  const cy = (Number(line.y) || 0) + (Number(line.h) || 0) / 2
  return cy >= h * 0.9 || cy <= h * 0.1
}

/**
 * 两遍行级清洗（纯函数）。
 * @param {{lines:object[], height?:number}[]} pages 每页：groupLines 的产物 ＋ 页高
 * @returns {{lines:object[]}[]} 与输入同序的清洗后行表
 */
export function cleanPageLines(pages) {
  const list = Array.isArray(pages) ? pages : []
  // 第一遍：统计「页边区重复文本」出现在哪些页（同一页多次只算一页）
  const seenPages = new Map()
  for (let pi = 0; pi < list.length; pi++) {
    const p = list[pi] || {}
    const height = Number(p.height) || 0
    for (const line of Array.isArray(p.lines) ? p.lines : []) {
      if (!line || !inMarginZone(line, height)) continue
      const key = normalizeLineKey(line.text)
      if (!key) continue
      if (!seenPages.has(key)) seenPages.set(key, new Set())
      seenPages.get(key).add(pi)
    }
  }
  // 第二遍：删页码行与页边重复行（≥3 页），并剥掉行内「(page N)」页标
  return list.map((p) => {
    const height = Number((p && p.height) || 0)
    const lines = (Array.isArray(p && p.lines) ? p.lines : []).filter((line) => {
      if (!line) return false
      if (isPageNumberLine(line.text)) return false
      if (inMarginZone(line, height)) {
        const key = normalizeLineKey(line.text)
        if (key && (seenPages.get(key)?.size || 0) >= 3) return false
      }
      return true
    }).map((line) => {
      const text = stripPageMarkers(line.text)
      return text ? { ...line, text } : null
    }).filter(Boolean)
    return { lines }
  })
}

/**
 * 行 -> 段落（纯函数，启发式）：
 *   · 行距明显大于一个行高（> 1.6x）-> 断段；
 *   · 上一行明显没排满（右端 < 本页最右的 85%）-> 断段（短行通常就是段末）。
 * 不做连字符还原：宁可留个断字，也不要把 well-known 这种合成词粘错。
 */
export function linesToParagraphs(lines) {
  const rows = Array.isArray(lines) ? lines : []
  const maxRight = rows.reduce((m, l) => Math.max(m, l.right || 0), 0)
  const out = []
  let cur = ''
  for (let i = 0; i < rows.length; i++) {
    const l = rows[i]
    const prev = rows[i - 1]
    if (cur && prev) {
      const gap = prev.y - l.y
      const bumps = gap > Math.max(prev.h || 0, l.h || 0) * 1.6
      const short = maxRight > 0 && (prev.right || 0) < maxRight * 0.85
      if (bumps || short) { out.push(cur); cur = '' }
      else if (!/\s$/.test(cur)) cur += ' '
    }
    cur += l.text
  }
  if (cur) out.push(cur)
  return out.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
}

/**
 * 页 -> 章（纯函数）。
 *   · 有目录（outline）：按目录切；目录第一条之前的页 → Front matter（role front）；
 *     每章按 `classifyTitle` 标 role（前置/后置/正文），source:'outline'。
 *   · 无目录（P1 §8.5.2／P1.5 §8.6）：**不再造 `Page N`** —— 若传了 `pageLines`（清洗后行表），
 *     先走 `detectHeadings` 标题检测（accepted 且切出 ≥2 章 → source:'heading'）；
 *     检测不成立或没传 → `splitFallbackChapters` 兜底
 *     （小书单章「正文」；大书按 ≈12,000 字符／60 段切「节」；source:'fallback'）。
 * 章标题与正文首段完全相同时，把那段去掉（避免标题在正文里重复一遍）。
 */
export function pagesToChapters(pages, outline, options = {}) {
  const list = Array.isArray(pages) ? pages : []
  const heads = (Array.isArray(outline) ? outline : [])
    .filter(h => h && Number.isFinite(h.page) && h.page >= 1)
    .slice()
    .sort((a, b) => a.page - b.page)

  const slice = (from, to) => {
    const paras = []
    for (let i = from; i <= to && i <= list.length; i++) paras.push(...((list[i - 1] && list[i - 1].paragraphs) || []))
    return paras
  }

  if (heads.length) {
    const chapters = []
    if (heads[0].page > 1) {
      const paras = slice(1, heads[0].page - 1)
      if (paras.length) chapters.push({ title: 'Front matter', role: 'front', source: 'outline', paragraphs: paras })
    }
    heads.forEach((h, i) => {
      const end = i + 1 < heads.length ? heads[i + 1].page - 1 : list.length
      const paras = slice(h.page, end)
      if (!paras.length) return
      const title = collapse(h.title) || ''
      const body = paras[0] === title ? paras.slice(1) : paras
      if (!body.length) return
      const finalTitle = title || `Chapter ${chapters.length + 1}`
      // 内容复核：正文其实是目录页（书签把 CONTENTS 页误立成「Chapter One」这类）→ 归前置
      const role = looksLikeContentsChapter(body) ? 'front' : classifyTitle(finalTitle)
      chapters.push({
        title: finalTitle,
        role,
        source: 'outline',
        paragraphs: body,
      })
    })
    // 目录页（按内容判出的 front）若在前部（≤5 章），它之前的章都是前置——
    // 书名页／版权页／出版说明这类书签没有可分类的标题，按位置归前置（2026-12-27 真机书）。
    // 放后面（如书末索引式目录）不触发，免得把正文误当前置。
    const tocAt = chapters.findIndex((c) => c.role === 'front' && looksLikeContentsChapter(c.paragraphs))
    if (tocAt > 0 && tocAt <= 5) {
      for (let i = 0; i < tocAt; i++) {
        if (chapters[i].role === 'body') chapters[i].role = 'front'
      }
    }
    if (chapters.length) return chapters
  }

  // 无 outline（或 outline 全空）：P1.5 标题检测（有版式行表时）→ 不成立再兜底分章，绝不造 Page N
  const pageLines = options && Array.isArray(options.pageLines) ? options.pageLines : null
  if (pageLines) {
    const det = detectHeadings(pageLines)
    if (det.accepted) {
      const chs = chaptersFromHeadings(list, det.headings)
      if (chs.length >= 2) return chs
    }
  }
  return splitFallbackChapters(list)
}

async function resolvePage(doc, dest) {
  try {
    const d = typeof dest === 'string' ? (await doc.getDestinations())[dest] : dest
    if (!d || !d.length) return null
    const ref = d[0]
    if (typeof ref === 'number') return ref + 1
    if (ref && typeof ref === 'object') return (await doc.getPageIndex(ref)) + 1
    return null
  } catch { return null }
}

/** 目录拍平（子项也算章）：深目录会切得细，但比整本一章强 */
async function readOutline(doc) {
  let raw = null
  try { raw = await doc.getOutline() } catch { raw = null }
  if (!Array.isArray(raw) || !raw.length) return []
  const out = []
  const walk = async (nodes) => {
    for (const n of nodes || []) {
      const page = await resolvePage(doc, n && n.dest)
      // 空标题不再伪造 `Page N` 假章（阅读器 v2 P1）：留空，由 makeBook 补 Chapter N / 分类器兜底
      if (page) out.push({ title: collapse(n && n.title), page })
      if (n && Array.isArray(n.items) && n.items.length) await walk(n.items)
    }
  }
  await walk(raw)
  return out.sort((a, b) => a.page - b.page)
}

async function readMeta(doc) {
  try {
    const m = await doc.getMetadata()
    const info = (m && m.info) || {}
    return { title: collapse(info.Title), author: collapse(info.Author) }
  } catch { return { title: '', author: '' } }
}

/**
 * 非空文字项的包围盒覆盖率（§11.1）。
 * 口径＝Σ 每个非空项的 width × height / 页面面积：重叠项会重复计面积，误差方向是
 * 把 cov 推高、偏保守（§四 风险 8）—— 规格接受这一口径，不做并集去重。
 * pdfjs 的 TextItem.width/height 与 transform 的平移同一套单位，页面面积用 getViewport({scale:1})。
 */
function itemCoverage(page, items) {
  let area = 0
  try {
    const vp = page.getViewport({ scale: 1 })
    area = Math.abs((Number(vp && vp.width) || 0) * (Number(vp && vp.height) || 0))
  } catch { area = 0 }
  let cover = 0
  for (const it of Array.isArray(items) ? items : []) {
    const str = it && it.str
    if (!str || !/\S/.test(str)) continue
    const tr = it.transform || []
    const w = Number(it.width) || 0
    const h = Number(it.height) || Math.abs(Number(tr[3]) || 0) || 0
    if (w > 0 && h > 0) cover += w * h
  }
  if (!(area > 0)) return 0
  const cov = cover / area
  return cov <= 0 ? 0 : cov >= 1 ? 1 : cov
}

function paragraphsVis(paragraphs) {
  let n = 0
  for (const p of paragraphs) n += visOf(p)
  return n
}

/**
 * 注意：pdfjs 的 getDocument 会把 data 的底层 ArrayBuffer 转给 worker，**调用后 bytes 可能已被 detach**。
 * 需要保留原始字节做指纹／二次读取的调用方，必须在本函数之前先处理完（bookId 已按此顺序修正）。
 */
export async function parsePdf(bytes, { pdfjs, onProgress, signal, title = '', ocrByPage } = {}) {
  const lib = await loadPdfjs(pdfjs)
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)

  let doc
  try {
    doc = await lib.getDocument({ data, ...PDF_LOAD_OPTIONS }).promise
  } catch (e) {
    throw pdfLoadError(e)
  }

  try {
    const pages = []
    const ocrMap = ocrByPage instanceof Map ? ocrByPage : null
    // 第一遍：逐页取文字项 → groupLines（含 fontSize/x/width/y）＋ 页高（行级清洗按 y/h 判页边区）
    const rawPages = []
    for (let i = 1; i <= doc.numPages; i++) {
      throwIfAborted(signal)
      const page = await doc.getPage(i)
      const tc = await page.getTextContent()
      const items = (tc && tc.items) || []
      let height = 0
      try {
        const vp = page.getViewport({ scale: 1 })
        height = Math.abs(Number(vp && vp.height) || 0)
      } catch { height = 0 }
      rawPages.push({ items, lines: groupLines(items), height, cov: itemCoverage(page, items) })
      if (typeof onProgress === 'function') onProgress({ stage: 'pdf', loaded: i, total: doc.numPages })
    }
    // 两遍行级清洗（§8.5.1 P0）：先跨页标记页码/页眉/页脚，再逐页切段
    const cleaned = cleanPageLines(rawPages.map(p => ({ lines: p.lines, height: p.height })))
    for (let i = 1; i <= rawPages.length; i++) {
      const rp = rawPages[i - 1]
      let paragraphs = linesToParagraphs(cleaned[i - 1].lines)
      const vis = paragraphsVis(paragraphs)
      const cov = rp.cov
      const verdict = verdictOf({ vis, cov }).state
      if (ocrMap && ocrMap.has(i)) {
        const merged = mergePage({ verdict, paragraphs, ocrBlocks: ocrMap.get(i), pageNo: i })
        if (merged.stats.verdictMismatch) {
          // 上游判 empty 但切段仍有可见原文：不整页替换，走 coverage 路径（§11.2.3 R2）
          console.warn(`[pdf] page ${i}: verdict=empty 但文字层仍有 ${vis} 个可见字符，OCR 结果只补进`)
        }
        paragraphs = merged.paragraphs
      }
      // 段落级再剥一次「(page N)」页标：OCR 合并回来的段落也带（扫描页图像里就印着 page 标记）
      paragraphs = paragraphs.map((p) => stripPageMarkers(p)).filter(Boolean)
      // vis/cov/verdict 记的是文字层口径（merge 输入），paragraphs 是合并后的最终段落
      pages.push({ paragraphs, vis, cov, verdict })
    }
    // 只有「一页都读不出来」才抛；PDF_NO_TEXT 降为兜底码 —— 扫描件走 UI 判态 2（§10.1）
    if (!pages.length) throw new ImportError('PDF_NO_TEXT', 'no pages')
    const outline = await readOutline(doc)
    const meta = await readMeta(doc)
    const textChars = pages.reduce((n, p) => n + paragraphsVis(p.paragraphs), 0)
    // P1.5：无 outline 时标题检测吃清洗后的行表＋页高（有 outline 时不走这条）
    const pageLines = rawPages.map((rp, i) => ({ height: rp.height, lines: cleaned[i].lines }))
    return {
      pages,
      verdicts: pages.map(p => p.verdict),
      textChars,
      title: meta.title || collapse(title),
      author: meta.author,
      chapters: pagesToChapters(pages, outline, { pageLines }),
    }
  } finally {
    try { await doc.destroy() } catch { /* 清理失败不影响结果 */ }
  }
}
