/**
 * BYO-OCR 客户端段（W-16 端点 · b1/b2 接线）：
 *   页级判定（needsOcr）→ 200 DPI 栅格化成 JPEG → POST /api/ocr/page?page=N&consent=1
 *   → blocks -> ocrByPage Map（1-based 页号）交给 parsePdf 的 mergePage。
 *
 * 口径（W-16 规格 §3／§8；BYO-OCR S8 §10–§11）：
 *   · 一页一请求、**串行**（并发 1，一次只挂一页）；
 *   · 只送「正文可能不在文字层」的页（verdict !== 'text'），图像不送整本 PDF；
 *   · `page` 是 0-based；`consent=1` 必须带；
 *   · 停 = 不再送新页（在途页让它完成）；取消 = abort（CANCELLED）。
 * 本模块不碰 DOM 之外的 I/O 都在注入点（fetchImpl / rasterize），Node 里可单测。
 */
import { ImportError, throwIfAborted } from './errors.js'
import { loadPdfjs, PDF_OCR_LOAD_OPTIONS } from './pdf.js'

export const OCR_ROUTE = '/api/ocr/page'
export const OCR_DPI = 200
export const OCR_JPEG_QUALITY = 0.8

/** verdicts（parsePdf 的页级状态串）-> 需要 OCR 的 1-based 页号数组（§10.2 N 口径） */
export function pagesNeedingOcr(verdicts) {
  const list = Array.isArray(verdicts) ? verdicts : []
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== 'text') out.push(i + 1)
  }
  return out
}

/** 1-based 页号 -> 端点 URL（`page` 是 0-based；consent 必须字面 1） */
export function ocrPageUrl(pageNo1) {
  const n = Number(pageNo1)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('bad page number: ' + pageNo1)
  return `${OCR_ROUTE}?page=${n - 1}&consent=1`
}

function defaultCreateCanvas() {
  if (typeof document === 'undefined') throw new Error('canvas-unavailable')
  return document.createElement('canvas')
}

/**
 * 一页 PDF -> JPEG Blob（200 DPI 等效、quality 0.8）。
 * doc 是 pdfjs 的 PDFDocumentProxy；pageNo 1-based。createCanvas 可注入（测试）。
 */
export async function rasterizePage(doc, pageNo, { dpi = OCR_DPI, quality = OCR_JPEG_QUALITY, createCanvas } = {}) {
  const page = await doc.getPage(pageNo)
  const viewport = page.getViewport({ scale: dpi / 72 })
  const canvas = (createCanvas || defaultCreateCanvas)()
  canvas.width = Math.max(1, Math.floor(viewport.width))
  canvas.height = Math.max(1, Math.floor(viewport.height))
  const ctx = canvas.getContext ? canvas.getContext('2d') : null
  if (ctx) {
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  await page.render({ canvasContext: ctx, viewport }).promise
  if (typeof canvas.toBlob !== 'function') throw new Error('canvas-toBlob-unavailable')
  return await new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('canvas-toBlob-null'))), 'image/jpeg', quality)
  })
}

/** 一次 POST；成功回 blocks[]；失败抛带 code 的 Error（401/429/5xx 等） */
export async function requestOcrPage({ url, jpeg, signal, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: jpeg,
    credentials: 'same-origin',
    signal,
  })
  let body = null
  try { body = await res.json() } catch { body = null }
  if (!res.ok || !body || body.ok !== true) {
    const code = (body && body.error) || ('http-' + res.status)
    const err = new Error(code)
    err.code = code
    err.status = res.status
    throw err
  }
  return Array.isArray(body.blocks) ? body.blocks : []
}

/**
 * 串行跑需要 OCR 的页。
 * @param {object} o
 * @param {Uint8Array} o.bytes   PDF 原始字节（传副本——getDocument 会把它 detach）
 * @param {number[]} o.pages     pagesNeedingOcr() 的结果（1-based，升序）
 * @param {AbortSignal} [o.signal]
 * @param {() => boolean} [o.shouldStop]  「停止」：返回 true 就不再送新页（在途页完成）
 * @param {(p:{stage:'ocr',loaded:number,total:number,page:number})=>void} [o.onProgress]
 * @returns {Promise<{blocksByPage: Map<number, object[]>, sent:number, failed:number[], stopped:boolean}>}
 */
export async function runOcrPages({
  pdfjs,
  bytes,
  pages,
  signal,
  shouldStop,
  onProgress,
  fetchImpl = fetch,
  rasterize,
  loadOptions,
} = {}) {
  throwIfAborted(signal)
  const list = Array.isArray(pages) ? pages.slice() : []
  const blocksByPage = new Map()
  const failed = []
  let sent = 0
  let stopped = false
  if (!list.length) return { blocksByPage, sent, failed, stopped }

  const lib = await loadPdfjs(pdfjs)
  // getDocument 会把传入的 buffer 转给 worker（detach）；调用方的 bytes 还要留着重试/二次解析，先拷一份
  const data = (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).slice()
  let doc
  try {
    doc = await lib.getDocument({ data, ...(loadOptions || PDF_OCR_LOAD_OPTIONS) }).promise
  } catch (e) {
    throw new ImportError('PDF_INVALID', e && e.message ? e.message : String(e))
  }
  try {
    for (const pageNo of list) {
      throwIfAborted(signal)
      if (typeof shouldStop === 'function' && shouldStop()) { stopped = true; break }
      let jpeg
      try {
        jpeg = rasterize ? await rasterize(doc, pageNo) : await rasterizePage(doc, pageNo)
      } catch (e) {
        if (signal && signal.aborted) throw new ImportError('CANCELLED')
        failed.push(pageNo)
        if (typeof onProgress === 'function') onProgress({ stage: 'ocr', loaded: sent + failed.length, total: list.length, page: pageNo })
        continue
      }
      throwIfAborted(signal)
      if (typeof shouldStop === 'function' && shouldStop()) { stopped = true; break }
      sent += 1
      try {
        const blocks = await requestOcrPage({ url: ocrPageUrl(pageNo), jpeg, signal, fetchImpl })
        blocksByPage.set(pageNo, blocks)
      } catch (e) {
        if (signal && signal.aborted) throw new ImportError('CANCELLED')
        failed.push(pageNo)
      }
      if (typeof onProgress === 'function') onProgress({ stage: 'ocr', loaded: sent, total: list.length, page: pageNo })
    }
  } finally {
    try { await doc.destroy() } catch { /* 清理失败不影响结果 */ }
  }
  return { blocksByPage, sent, failed, stopped }
}
