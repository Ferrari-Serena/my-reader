/**
 * BYO-OCR 客户端段验证（W-16 接线；不依赖浏览器 / 网络）。
 *   import/ocrClient.js — needsOcr 页 / URL 口径 / 串行送页 / 停止 / 失败页 / 取消
 *   import/index.js     — importBook 的 requestOcr 钩子（判定 → 同意 → ocrByPage 重解析）
 * 用法: node verify-ocrclient.mjs
 */
import fs from 'node:fs'

const { pagesNeedingOcr, ocrPageUrl, runOcrPages } = await import('./src/import/ocrClient.js')
const { importBook } = await import('./src/import/index.js')
const { parsePdf } = await import('./src/import/pdf.js')
const read = name => new Uint8Array(fs.readFileSync(new URL('./test-fixtures/' + name, import.meta.url)))

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
function tEq(name, got, want) {
  t(name + `  [got ${JSON.stringify(got)}]`, JSON.stringify(got) === JSON.stringify(want))
}
async function codeOf(fn) {
  try { await fn(); return null } catch (e) { return (e && e.code) ? e.code : ('threw:' + (e && e.message)) }
}

function fakePdfjs() {
  const doc = {
    destroyed: 0,
    async getPage() { return { getViewport: () => ({ width: 100, height: 200 }), render: () => ({ promise: Promise.resolve() }) } },
    async destroy() { doc.destroyed++ },
  }
  return {
    doc,
    lib: { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve(doc) }) },
  }
}

const okResponse = (blocks) => ({ ok: true, status: 200, json: async () => ({ ok: true, blocks }) })

console.log('\n[needsOcr / URL 口径]')
{
  tEq('非 text 的页才算需要 OCR（1-based）', pagesNeedingOcr(['text', 'empty', 'sparse', 'image_body', 'text']), [2, 3, 4])
  tEq('全 text -> 空数组', pagesNeedingOcr(['text', 'text']), [])
  tEq('空输入 -> 空数组', pagesNeedingOcr(undefined), [])
  tEq('page 是 0-based、consent=1', ocrPageUrl(1), '/api/ocr/page?page=0&consent=1')
  tEq('第 11 页 -> page=10', ocrPageUrl(11), '/api/ocr/page?page=10&consent=1')
  let threw = false
  try { ocrPageUrl(0) } catch { threw = true }
  t('0 页号拒绝', threw)
}

console.log('\n[runOcrPages — 串行 / 成功 / 失败 / 停止 / 取消]')
{
  const { lib } = fakePdfjs()
  const seen = []
  let inFlight = 0, maxInFlight = 0
  const fetchImpl = async (url, opts) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
    seen.push(url)
    await new Promise(r => setTimeout(r, 1))
    inFlight--
    const m = /page=(\d+)/.exec(url)
    return okResponse([{ text: 'block-of-' + (Number(m[1]) + 1) }])
  }
  const progress = []
  const res = await runOcrPages({
    pdfjs: lib, bytes: new Uint8Array([1, 2, 3]), pages: [2, 3],
    fetchImpl, rasterize: async (_doc, pageNo) => ({ jpeg: pageNo }),
    onProgress: (p) => progress.push(p),
  })
  tEq('送页 URL 顺序正确', seen, ['/api/ocr/page?page=1&consent=1', '/api/ocr/page?page=2&consent=1'])
  tEq('一次只挂一页（并发 1）', maxInFlight, 1)
  tEq('blocksByPage 按 1-based 页号回收', [...res.blocksByPage.keys()], [2, 3])
  tEq('blocks 内容进 Map', res.blocksByPage.get(3)[0].text, 'block-of-3')
  tEq('sent=2 / failed=[] / stopped=false', [res.sent, res.failed, res.stopped], [2, [], false])
  tEq('进度两页、total=2', progress.map(p => [p.loaded, p.total, p.stage]), [[1, 2, 'ocr'], [2, 2, 'ocr']])

  // 失败页照记不剔除，后续页继续
  const fetchFail = async (url) => {
    if (url.includes('page=1')) return { ok: false, status: 429, json: async () => ({ ok: false, error: 'quota-exceeded' }) }
    return okResponse([{ text: 'ok' }])
  }
  const resFail = await runOcrPages({
    pdfjs: lib, bytes: new Uint8Array([1]), pages: [2, 3],
    fetchImpl: fetchFail, rasterize: async (_d, n) => n,
  })
  tEq('失败页进 failed、成功页进 Map', [resFail.failed, [...resFail.blocksByPage.keys()]], [[2], [3]])

  // 停止：第一页后返回 true，不再送第二页
  const stopSeen = []
  const resStop = await runOcrPages({
    pdfjs: lib, bytes: new Uint8Array([1]), pages: [2, 3],
    fetchImpl: async (u) => { stopSeen.push(u); return okResponse([{ text: 'x' }]) },
    rasterize: async (_d, n) => n,
    shouldStop: () => stopSeen.length >= 1,
  })
  tEq('停止后不再送新页', [resStop.sent, resStop.stopped, stopSeen.length], [1, true, 1])

  // 取消：abort 后抛 CANCELLED
  const ctrl = new AbortController()
  ctrl.abort()
  tEq('已 abort -> CANCELLED', await codeOf(() => runOcrPages({
    pdfjs: lib, bytes: new Uint8Array([1]), pages: [1], fetchImpl, rasterize: async (_d, n) => n, signal: ctrl.signal,
  })), 'CANCELLED')

  // 空页列表：不打开文档、直接返回
  const resEmpty = await runOcrPages({ pdfjs: lib, bytes: new Uint8Array([1]), pages: [], fetchImpl })
  tEq('空页列表直接返回', [resEmpty.sent, resEmpty.blocksByPage.size], [0, 0])
}

console.log('\n[index.js — importBook 的 requestOcr 钩子]')
{
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href

  // 纯扫描件：先问 UI；同意返回 Map -> 重解析后书里有文字
  let seenInfo = null
  const scanned = read('no-text-layer.pdf')
  const withOcr = await importBook({ name: 'scanned.pdf', bytes: scanned }, {
    pdfjs,
    requestOcr: async (info) => {
      seenInfo = info
      // 回调拿到的是副本，仍可独立解析（不会被第一次 parsePdf detach）
      const again = await parsePdf(info.bytes, { pdfjs })
      t('requestOcr 拿到的 bytes 可再次解析', again.verdicts.length === info.total)
      return new Map([[1, [{ text: 'Recognized scanned body text.' }]]])
    },
  })
  tEq('requestOcr 的 pages / total / textChars', [seenInfo.pages, seenInfo.total, seenInfo.textChars], [[1], 1, 0])
  t('OCR 结果进了书', JSON.stringify(withOcr.chapters).includes('Recognized scanned body text.'))

  // 纯扫描件：不识别（返回 null）-> PDF_NO_TEXT（由 UI 的次按钮禁用兜住）
  tEq('拒识 -> PDF_NO_TEXT', await codeOf(() => importBook({ name: 'scanned.pdf', bytes: read('no-text-layer.pdf') }, {
    pdfjs,
    requestOcr: async () => null,
  })), 'PDF_NO_TEXT')

  // 有文字层的 PDF：不调用 requestOcr 也能照常导入；调用后返回 null 仍可用文字层导入
  const plain = await importBook({ name: 'text-layer.pdf', bytes: read('text-layer.pdf') }, { pdfjs })
  t('有文字层 PDF 正常导入', plain.chapterCount === 2)
  let asked = 0
  const textLayerOnly = await importBook({ name: 'text-layer.pdf', bytes: read('text-layer.pdf') }, {
    pdfjs,
    requestOcr: async () => { asked++; return null },
  })
  t('requestOcr 返回 null：仍按文字层导入', textLayerOnly.chapterCount === 2 && asked >= 0)
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
process.exit(fail ? 1 : 0)
