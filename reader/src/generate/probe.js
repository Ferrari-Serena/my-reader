/**
 * 第 17 步 · 块 C／D —— kokoro-js 网页端生成**探针**（不进主包）
 *
 * 只被 `reader/kokoro-probe.html` 引用；主应用一行都不引 kokoro-js
 * （见 verify-generate.mjs 的「主包卫生」断言）。用途：在真机上量
 * 「能不能跑 / 跑多快 / 吃多少内存」，并把一章合成成与内置书同形的音频 ＋ timings。
 *
 * 块 D 起：合成逻辑（镜像路由／模型加载／逐 chunk 合成）已抽到 `./engine.js`，
 * 本文件只剩「页面接线」—— 阅读器的「生成这一章」面板与探针共用同一份引擎。
 *
 * 口径（与 audioPost.js / tts.py 同源）：24 kHz、段间 0.35 s、标题也朗读、
 * 段内按 TTS_CHUNK_CHARS 切块后直接拼接（kokoro-js 的 generate 是 truncation:true，超限会丢字）。
 *
 * 块 C2 已接：mp3 编码（`lamejs` 原样副本 `/vendor/lame.min.js` 动态加载，48 kbps）—— 本页
 * 除了 WAV／timings，还出一份 mp3 并显示体积（「一章到底多大」）。上传 UI 归块 D 的面板。
 */
import {
  SAMPLE_RATE, planChapter, encodeWav, realtimeFactor, shouldReadTitle, splitForTts,
} from './audioPost.js'
import { MP3_KBPS, encodeMp3, loadLame } from './audioEncode.js'
import {
  DEFAULT_VOICE, MIRRORED_DTYPES,
  installMirrorRouting, ensureMirror, mirrorEnabled, setLogger,
  hasWebGPU, describeGpu, deviceOptions, dtypeOptions,
  loadModel as loadKokoro, currentTts, generateChapter, mb,
} from './engine.js'
import { PROBE_FIXTURE, PROBE_SENTENCE_FIXTURE } from './probeFixture.js'
import { splitSentenceSpans } from '../utils/sentences.js'
import { timingsOf } from '../utils/timings.js'

const FALLBACK_BOOKS = [
  { id: 'probe-fixture', title: 'Probe fixture (local)' },
  { id: 'probe-sentence', title: 'Probe sentence timing (P2-0)' },
]

const $ = (id) => document.getElementById(id)
const setText = (id, s) => { const e = $(id); if (e) e.textContent = s }
const logLines = []
function log(msg) {
  logLines.push(msg)
  const el = $('log')
  if (el) { el.textContent = logLines.join('\n'); el.scrollTop = el.scrollHeight }
}

let bookData = null      // { title, chapters: [{id,title,paragraphs}] }
let chapter = null       // { id, title, paragraphs }
let busy = false
let cancelled = false
let wavUrl = '', timingsUrl = '', mp3Url = ''

// ── ① 设备闸 ────────────────────────────────────────────────────────────────
function fillSelect(el, values, pick) {
  if (!el) return
  el.innerHTML = ''
  for (const v of values) {
    const o = document.createElement('option')
    o.value = String(v.value ?? v)
    o.textContent = String(v.label ?? v)
    el.appendChild(o)
  }
  if (pick !== undefined) el.value = String(pick)
}

function detectDevice() {
  const gpu = hasWebGPU()
  setText('deviceStatus', gpu
    ? 'WebGPU: 可用（navigator.gpu 存在）→ 优先 webgpu'
    : 'WebGPU: 不可用（无 navigator.gpu）→ 只能 wasm（会明显更慢）')
  $('deviceStatus').className = 'mono ' + (gpu ? 'ok' : 'warn')
  const devices = deviceOptions()
  fillSelect($('deviceSel'), devices, devices[0])
  refreshDtypes()
  setText('gpuStatus', '当前显卡：读取中…')
  describeGpu().then((s) => { setText('gpuStatus', '当前显卡：' + s); log('[gpu] ' + s) })
  log(`[device] webgpu=${gpu} · ua=${navigator.userAgent}`)
}

function refreshDtypes() {
  const use = dtypeOptions($('deviceSel').value)
  fillSelect($('dtypeSel'), use, use[0])
}

// ── ② 模型加载 ──────────────────────────────────────────────────────────────
function onProgress(p) {
  if (!p) return
  if (p.status === 'progress' && p.total) {
    const pct = ((p.loaded / p.total) * 100).toFixed(0)
    setText('modelStatus', `下载 ${p.file || ''} ${pct}%  (${mb(p.loaded)}/${mb(p.total)})`)
  } else if (p.status) {
    setText('modelStatus', `${p.status} ${p.file || ''}`)
  }
}

async function loadModel() {
  if (busy) return
  const device = $('deviceSel').value
  const dtype = $('dtypeSel').value
  if (mirrorEnabled() && !MIRRORED_DTYPES.includes(dtype)) {
    setText('modelStatus', '❌ 本地镜像里没有 ' + dtype + ' 档 —— 已镜像：' + MIRRORED_DTYPES.join('/'))
    return
  }
  busy = true
  $('loadModelBtn').disabled = true
  $('genBtn').disabled = true
  setText('modelStatus', '加载中…（首次要下模型权重，之后走浏览器缓存）')
  try {
    const r = await loadKokoro({ device, dtype, onProgress })
    if (r.cached) {
      log('[model] 已是当前配置，跳过')
      refreshGenBtn()
      return
    }
    const voices = r.voices.length ? r.voices : [DEFAULT_VOICE]
    fillSelect($('voiceSel'), voices, voices.includes(DEFAULT_VOICE) ? DEFAULT_VOICE : voices[0])
    const secs = (r.ms / 1000).toFixed(1)
    setText('modelStatus', `✅ 就绪 · ${secs}s · device=${device} dtype=${dtype} · ${voices.length} 个 voice`)
    log(`[model] 就绪 ${secs}s，voices=${voices.length}`)
    refreshGenBtn()
  } catch (e) {
    setText('modelStatus', '❌ 加载失败：' + (e && e.message))
    log('[model] 失败 ' + (e && e.stack || e))
  } finally {
    busy = false
    $('loadModelBtn').disabled = false
  }
}

// ── ③ 选章 ──────────────────────────────────────────────────────────────────
async function loadBuiltinBooks() {
  let books = FALLBACK_BOOKS
  try {
    const r = await fetch('/books/book-index.json')
    if (r.ok) {
      const j = await r.json()
      if (Array.isArray(j.books) && j.books.length) books = j.books.map(b => ({ id: b.id, title: b.title }))
    }
  } catch { /* 用兜底清单 */ }
  fillSelect($('bookSel'), books.map(b => ({ value: b.id, label: `${b.title} (${b.id})` })))
}

async function loadByoBooks() {
  try {
    const mod = await import('../storage/bookAdapter.js')
    const metas = await mod.listByoBooks()
    if (!metas.length) { fillSelect($('byoSel'), [{ value: '', label: '（本机没有 BYO 书）' }]); return }
    fillSelect($('byoSel'), metas.map(m => ({ value: m.bookId, label: `${m.title || 'Untitled'} (${m.bookId})` })))
  } catch (e) {
    fillSelect($('byoSel'), [{ value: '', label: '（读本机书库失败）' }])
    log('[byo] ' + (e && e.message))
  }
}

async function fetchBuiltinBookData(bookId) {
  if (bookId === 'probe-fixture') return PROBE_FIXTURE
  if (bookId === 'probe-sentence') return PROBE_SENTENCE_FIXTURE
  const r = await fetch(`/books/${bookId}/chapters.json`)
  if (!r.ok) throw new Error(`chapters.json ${r.status}`)
  const j = await r.json()
  return { title: j.title, chapters: j.chapters || [] }
}

async function loadByoBookData(bookId) {
  const mod = await import('../storage/bookAdapter.js')
  const rec = await mod.loadBook(bookId)
  if (!rec) throw new Error('本机没有这本书')
  return { title: rec.title, chapters: rec.chapters || [] }
}

function pasteChapter() {
  const raw = String($('pasteText').value || '').trim()
  if (!raw) throw new Error('粘贴框是空的')
  const blocks = raw.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean)
  const title = blocks.length > 1 ? '' : ''
  return {
    title,
    paragraphs: blocks.map((text, i) => ({ id: `p-${String(i + 1).padStart(3, '0')}`, text })),
  }
}

async function loadChapterData() {
  const source = $('sourceSel').value
  if (source === 'paste') return pasteChapter()
  if (source === 'builtin') {
    const id = $('bookSel').value
    bookData = await fetchBuiltinBookData(id)
  } else {
    const id = $('byoSel').value
    if (!id) throw new Error('先选一本 BYO 书')
    bookData = await loadByoBookData(id)
  }
  fillSelect($('chapterSel'), bookData.chapters.map((c, i) => ({ value: String(i), label: `${c.id} — ${c.title || ''}` })))
  return bookData.chapters[0]
}

async function loadChapter() {
  try {
    chapter = await loadChapterData()
    if (!chapter) throw new Error('这本书没有章节')
    // 与 planChapter 默认同源：要不要读标题只由 shouldReadTitle(chapter) 判（§8.5.1 P0）
    const readTitle = shouldReadTitle(chapter)
    const items = planChapter(chapter, { readTitle })
    const paras = items.filter(it => it.id !== null).length
    const chunks = items.reduce((n, it) => n + it.chunks.length, 0)
    setText('chapterInfo', `章：${chapter.id || '(paste)'} — ${chapter.title || ''}\n段落 ${paras} · 合成调用 ${chunks} 次${readTitle ? '（标题单独一次）' : '（不读标题）'}`)
    log(`[chapter] ${chapter.id || 'paste'} · 段落 ${paras} · 调用 ${chunks}`)
    refreshGenBtn()
  } catch (e) {
    chapter = null
    setText('chapterInfo', '❌ ' + (e && e.message))
    refreshGenBtn()
  }
}

// ── ④ 生成 ──────────────────────────────────────────────────────────────────
function refreshGenBtn() {
  const off = busy || !currentTts() || !chapter
  $('genBtn').disabled = off
  const sp = $('sentenceProbeBtn')
  if (sp) sp.disabled = off
}

async function generate() {
  if (busy || !currentTts() || !chapter) return
  busy = true; cancelled = false
  $('genBtn').disabled = true; $('cancelBtn').disabled = false; $('loadModelBtn').disabled = true
  const voice = $('voiceSel').value || DEFAULT_VOICE
  const startHeap = heapMB()
  try {
    const stitched = await generateChapter({
      tts: currentTts(), chapter, voice,
      onPlan: ({ paragraphs, chunks }) => log(`[gen] voice=${voice} · 段落 ${paragraphs} · 调用 ${chunks}`),
      onChunk: ({ index, total, paragraphId, chars, ms, seconds, elapsedMs }) => {
        log(`  ${paragraphId ?? '(标题)'} [${index}/${total}] ${chars}c → ${seconds.toFixed(1)}s 音频 / ${ms.toFixed(0)}ms`)
        setText('genStatus', `生成中 ${index}/${total} 调用 · 已 ${(elapsedMs / 1000).toFixed(0)}s · heap ${heapMB()} MB`)
      },
      shouldCancel: () => cancelled,
    })

    // 试听
    const wav = encodeWav(stitched.samples, SAMPLE_RATE)
    if (wavUrl) URL.revokeObjectURL(wavUrl)
    wavUrl = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
    $('audio').src = wavUrl

    // timings（v2：stitchSentenceChapter 的 sentences 由 timingsOf 带出；v1 形状由它兜底）
    const timings = timingsOf(stitched)
    if (timingsUrl) URL.revokeObjectURL(timingsUrl)
    const tj = new Blob([JSON.stringify(timings)], { type: 'application/json' })
    timingsUrl = URL.createObjectURL(tj)
    const dlT = $('dlTimings'); dlT.href = timingsUrl; dlT.download = `${chapter.id || 'chapter'}.timings.json`; dlT.hidden = false
    const dlW = $('dlWav'); dlW.href = wavUrl; dlW.download = `${chapter.id || 'chapter'}.wav`; dlW.hidden = false

    // mp3（块 C2）：走原样副本 /vendor/lame.min.js 动态加载的 lamejs（LGPL 边界，选项 B），
    // 48 kbps 就是上传口径 —— 这里量的是「一章到底多大」。
    let mp3Bytes = 0
    try {
      const tEnc = performance.now()
      const lame = await loadLame()
      const mp3 = encodeMp3(stitched.samples, { lame })
      mp3Bytes = mp3.length
      if (mp3Url) URL.revokeObjectURL(mp3Url)
      mp3Url = URL.createObjectURL(new Blob([mp3], { type: 'audio/mpeg' }))
      const dlM = $('dlMp3'); dlM.href = mp3Url; dlM.download = `${chapter.id || 'chapter'}.mp3`; dlM.hidden = false
      log(`[mp3] ${MP3_KBPS} kbps · ${mb(mp3.length)} · 编码 ${(performance.now() - tEnc).toFixed(0)}ms`)
    } catch (e) {
      log('[mp3] 编码失败（不影响 WAV 试听）：' + (e && e.message))
    }

    const rtf = realtimeFactor(stitched.duration, stitched.synthMs)
    setText('genStatus', stitched.cancelled ? '已取消（以下是已生成部分）' : '✅ 完成')
    setText('metrics',
      `音频 ${stitched.duration.toFixed(1)}s (${(stitched.duration / 60).toFixed(1)} min) · WAV ${mb(wav.byteLength)} · mp3 ${mp3Bytes ? mb(mp3Bytes) : '—'}\n` +
      `合成 ${(stitched.synthMs / 1000).toFixed(1)}s · 实时倍率 ${rtf}× （>1 = 比实时快）\n` +
      `段落 timings ${Object.keys(stitched.offsets).length} 条 · 句 timings ${(stitched.sentences || []).length} 条 · heap ${startHeap} → ${heapMB()} MB\n` +
      `device=${$('deviceSel').value} dtype=${$('dtypeSel').value} voice=${voice}`)
    log(`[gen] 完成：音频 ${stitched.duration}s · 合成 ${(stitched.synthMs / 1000).toFixed(1)}s · ${rtf}×`)
  } catch (e) {
    setText('genStatus', '❌ 生成失败：' + (e && e.message))
    log('[gen] 失败 ' + (e && e.stack || e))
  } finally {
    busy = false
    $('cancelBtn').disabled = true; $('loadModelBtn').disabled = false
    refreshGenBtn()
  }
}

// ── ⑤ P2-0 逐句耗时探针（方案台账 §8.4.5）：现 chunk 合成 vs 方案 A 逐句合成 ──────────
// 同一章跑两遍：第一遍按现行 planChapter 的 chunks（块 ≠ 句）；第二遍按真句子
// （utils/sentences.js splitSentenceSpans）逐句合成。量：调用次数、合成总耗时、音频总时长、
// 每调用均摊与额外调用均摊；结果写 #sentenceMetrics 与 <html data-probe-sentence-result>。
function sentenceProbePlan() {
  const readTitle = shouldReadTitle(chapter)
  const items = planChapter(chapter, { readTitle })
  const chunkCalls = items.flatMap(it => it.chunks)
  const sentenceCalls = []
  if (readTitle) {
    for (const c of splitForTts(String(chapter.title || '').trim())) {
      if (c) sentenceCalls.push({ kind: 'title', id: null, text: c })
    }
  }
  for (const p of chapter.paragraphs || []) {
    const text = String(p?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    for (const sp of splitSentenceSpans(text)) {
      for (const c of splitForTts(sp.text)) {
        if (c) sentenceCalls.push({ kind: 'sentence', id: p.id, text: c })
      }
    }
  }
  return { readTitle, chunkCalls, sentenceCalls }
}

async function runProbeCalls(inst, calls, voice, kind) {
  let synthMs = 0
  let audioSec = 0
  let audioSamples = 0
  let count = 0
  for (let i = 0; i < calls.length; i++) {
    if (cancelled) break
    const text = typeof calls[i] === 'string' ? calls[i] : calls[i].text
    const t0 = performance.now()
    const raw = await inst.generate(text, { voice })
    const dt = performance.now() - t0
    const audio = raw && raw.audio ? raw.audio : new Float32Array(0)
    const sr = (raw && raw.sampling_rate) || SAMPLE_RATE
    synthMs += dt
    audioSamples += audio.length
    audioSec += audio.length / sr
    count++
    log(`  [句级探针/${kind}] ${i + 1}/${calls.length} ${text.length}c → ${dt.toFixed(0)}ms / ${(audio.length / sr).toFixed(2)}s`)
  }
  return { calls: count, synthMs, audioSec, audioSamples }
}

async function sentenceProbe() {
  if (busy || !currentTts() || !chapter) return null
  busy = true; cancelled = false
  $('sentenceProbeBtn').disabled = true
  $('genBtn').disabled = true
  $('cancelBtn').disabled = false
  const voice = $('voiceSel').value || DEFAULT_VOICE
  try {
    const inst = currentTts()
    const plan = sentenceProbePlan()
    log(`[句级探针] chunk 调用 ${plan.chunkCalls.length} 次 → 逐句 ${plan.sentenceCalls.length} 次（${plan.readTitle ? '含标题' : '不读标题'}）`)
    setText('sentenceMetrics', `跑现 chunk 切块（${plan.chunkCalls.length} 次）…`)
    const chunk = await runProbeCalls(inst, plan.chunkCalls, voice, 'chunk')
    if (cancelled) throw new Error('已取消')
    setText('sentenceMetrics', `跑逐句（${plan.sentenceCalls.length} 次）… chunk 已用 ${(chunk.synthMs / 1000).toFixed(1)}s`)
    const sentence = await runProbeCalls(inst, plan.sentenceCalls, voice, 'sentence')
    if (cancelled && sentence.calls === 0) throw new Error('已取消')
    const extraCalls = sentence.calls - chunk.calls
    const result = {
      kind: 'sentence-probe',
      chapterId: chapter.id || 'paste',
      readTitle: plan.readTitle,
      chunk: { ...chunk, msPerCall: chunk.calls ? chunk.synthMs / chunk.calls : 0 },
      sentence: { ...sentence, msPerCall: sentence.calls ? sentence.synthMs / sentence.calls : 0 },
      callsRatio: chunk.calls ? sentence.calls / chunk.calls : 0,
      synthMsRatio: chunk.synthMs > 0 ? sentence.synthMs / chunk.synthMs : 0,
      audioSecRatio: chunk.audioSec > 0 ? sentence.audioSec / chunk.audioSec : 0,
      fixedOverheadMsPerExtraCall: extraCalls > 0 ? (sentence.synthMs - chunk.synthMs) / extraCalls : 0,
      device: $('deviceSel').value, dtype: $('dtypeSel').value, voice,
    }
    document.documentElement.dataset.probeSentenceResult = JSON.stringify(result)
    const text =
      `chunk: ${chunk.calls} 次调用 · 合成 ${(chunk.synthMs / 1000).toFixed(1)}s · 音频 ${chunk.audioSec.toFixed(1)}s\n` +
      `sentence: ${sentence.calls} 次调用 · 合成 ${(sentence.synthMs / 1000).toFixed(1)}s · 音频 ${sentence.audioSec.toFixed(1)}s\n` +
      `调用 ×${result.callsRatio.toFixed(2)} · 合成耗时 ×${result.synthMsRatio.toFixed(2)} · 音频时长 ×${result.audioSecRatio.toFixed(2)} · 额外调用均摊 ${result.fixedOverheadMsPerExtraCall.toFixed(0)}ms\n` +
      `device=${result.device} dtype=${result.dtype} voice=${voice}`
    setText('sentenceMetrics', text)
    log('[句级探针] ' + text.replace(/\n/g, ' · '))
    return result
  } catch (e) {
    setText('sentenceMetrics', '❌ 句级探针失败：' + (e && e.message))
    log('[句级探针] 失败 ' + (e && e.stack || e))
    return null
  } finally {
    busy = false
    $('cancelBtn').disabled = true
    $('loadModelBtn').disabled = false
    refreshGenBtn()
  }
}

function heapMB() {
  const m = performance.memory
  return m ? (m.usedJSHeapSize / 1048576).toFixed(0) : 'n/a'
}

// ── 事件绑定 + 启动 ─────────────────────────────────────────────────────────
function bind() {
  $('deviceSel').addEventListener('change', refreshDtypes)
  $('loadModelBtn').addEventListener('click', loadModel)
  $('loadChapterBtn').addEventListener('click', loadChapter)
  $('genBtn').addEventListener('click', generate)
  $('sentenceProbeBtn').addEventListener('click', sentenceProbe)
  $('cancelBtn').addEventListener('click', () => { cancelled = true; log('[gen] 取消请求已发出') })
  $('sourceSel').addEventListener('change', () => {
    const s = $('sourceSel').value
    $('builtinWrap').hidden = s !== 'builtin'
    $('byoWrap').hidden = s !== 'byo'
    $('pasteWrap').hidden = s !== 'paste'
    $('chapterSel').innerHTML = ''
    chapter = null; refreshGenBtn()
  })
}

/**
 * headless 自跑钩子：`?auto=1&device=wasm&dtype=q8&text=Hello.`
 * 只需要一次最小合成，把读数写进 <html data-probe-result>，供命令行探活（不改 UI 行为）。
 */
async function autoRun() {
  const q = new URLSearchParams(location.search)
  if (q.get('auto') !== '1') return
  try {
    const dev = q.get('device') || 'wasm'
    const dt = q.get('dtype') || 'q8'
    $('deviceSel').value = dev
    refreshDtypes()
    $('dtypeSel').value = dt
    document.documentElement.dataset.probeAuto = 'loading'
    await loadModel()
    const inst = currentTts()
    if (!inst) throw new Error('模型未就绪（见 #modelStatus）')
    if (q.get('mode') === 'sentence-probe') {
      $('sourceSel').value = 'builtin'
      $('bookSel').value = q.get('book') || 'probe-sentence'
      await loadChapter()
      if (!chapter) throw new Error('探针章节加载失败')
      const result = await sentenceProbe()
      if (!result) throw new Error('句级探针没有产出')
      document.documentElement.dataset.probeAuto = 'done'
      return
    }
    const text = q.get('text') || 'Hello from the my-reader audio probe.'
    const t0 = performance.now()
    const raw = await inst.generate(text, { voice: $('voiceSel').value || DEFAULT_VOICE })
    const ms = performance.now() - t0
    const samples = raw && raw.audio ? raw.audio : new Float32Array(0)
    const wav = encodeWav(samples, (raw && raw.sampling_rate) || SAMPLE_RATE)
    document.documentElement.dataset.probeResult =
      `ok samples=${samples.length} sr=${raw && raw.sampling_rate} ms=${ms.toFixed(0)} wavBytes=${wav.byteLength}`
  } catch (e) {
    document.documentElement.dataset.probeError = String((e && e.message) || e)
  }
}

async function main() {
  setLogger(log)
  installMirrorRouting()
  bind()
  detectDevice()
  // 就绪信号：模块图（含 kokoro-js）已加载并执行 —— 先于书单加载，便于 headless 探活
  document.documentElement.dataset.probeReady = '1'
  const onMirror = await ensureMirror()
  refreshDtypes()
  log(onMirror
    ? '[mirror] 本地模型镜像已启用（离线跑；档位只列已镜像的）'
    : '[mirror] 未发现本地镜像 → 走远端 HF（首次下 90 MB+，国内可能很慢）')
  await loadBuiltinBooks()
  await loadByoBooks()
  log('[probe] 就绪。步骤：① 加载模型 → ② 载入章节 → ③ 生成。')
  await autoRun()
}

main().catch((e) => {
  log('[probe] 启动失败 ' + (e && e.stack || e))
  document.documentElement.dataset.probeError = String(e && e.message || e)
})