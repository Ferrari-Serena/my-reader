#!/usr/bin/env node
/**
 * 阅读器 v2 · P2-0 前置统计（方案台账 §8.4.5）—— 段落长度 / 句数 / chunk 数分布 ＋ 方案 A 调用量估算。
 *
 * 数据源（默认全量；可 --book 追加 JSON chapters 文件）：
 *   · 内置书：取 git 历史 e42b09c^（W-13 移出 public/books 之前的 dr-jekyll-and-mr-hyde / sat-practice）
 *   · 语料：generator/corpus/*.txt（44 本公版书，剥 Gutenberg 头尾，空行分段）
 *   · 探针夹具：src/generate/probeFixture.js
 * 口径：句子 = src/utils/sentences.js splitSentenceSpans（真句子）；chunk = audioPost.splitForTts（现行切块）。
 * 用法：
 *   node tools/p2-0-stats.mjs            # 人读报告
 *   node tools/p2-0-stats.mjs --json     # 机器可读
 *   可选：--book path/to/chapters.json （加一本；可用于 BYO 导出的 chapters 文件）
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitForTts, TTS_CHUNK_CHARS } from '../src/generate/audioPost.js'
import { splitSentenceSpans } from '../src/utils/sentences.js'
import { PROBE_FIXTURE, PROBE_SENTENCE_FIXTURE } from '../src/generate/probeFixture.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')
const CORPUS_DIR = join(REPO_ROOT, 'generator/corpus')
// 语速参考：2026-10-07 WebGPU fp16 实测 2,370 字符 → 146.3 s 音频（≈16.2 字符/秒）
// 用来把多句 chunk 的字符长度折成「B 方案纯估算一块要蒙多久」的量级（不是真值）。
const SPEECH_CHARS_PER_SEC = 2370 / 146.3
const HIST_REF = 'e42b09c'
const HIST_PATHS = {
  'builtin:dr-jekyll': `reader/public/books/dr-jekyll-and-mr-hyde/chapters.json`,
  'builtin:sat-practice': `reader/public/books/sat-practice/chapters.json`,
}

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const extraBooks = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--book' && args[i + 1]) extraBooks.push(args[++i])
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d
const pct = (n, d) => (d > 0 ? round((n / d) * 100, 1) : 0)

function distribution(values) {
  const s = values.slice().sort((a, b) => a - b)
  const sum = s.reduce((n, x) => n + x, 0)
  return {
    n: s.length,
    mean: round(sum / (s.length || 1), 1),
    p50: round(percentile(s, 0.5), 1),
    p75: round(percentile(s, 0.75), 1),
    p90: round(percentile(s, 0.9), 1),
    p95: round(percentile(s, 0.95), 1),
    p99: round(percentile(s, 0.99), 1),
    max: s.length ? s[s.length - 1] : 0,
  }
}

/**
 * 统计一组段落（每段 {text}）。句子用 splitSentenceSpans，块用 splitForTts。
 * @returns {object}
 */
export function statsForParagraphs(paragraphs) {
  const paraLens = []
  const sentCounts = []
  const chunkCounts = []
  const sentLens = []
  let totalChars = 0
  let totalSentences = 0
  let totalChunks = 0
  let totalSentenceCalls = 0
  let multiSentenceParas = 0
  let multiChunkParas = 0
  let chunksWithMultiSentence = 0
  let multiSentenceChunkMaxSents = 0
  const multiSentenceChunkSents = []
  const multiSentenceChunkChars = []
  let longSentences = 0
  let emptySentences = 0
  let paraOver400 = 0
  let paraOver800 = 0
  let maxParaLen = 0

  for (const p of paragraphs) {
    const text = String(p?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const len = text.length
    totalChars += len
    paraLens.push(len)
    maxParaLen = Math.max(maxParaLen, len)
    if (len > TTS_CHUNK_CHARS) paraOver400++
    if (len > TTS_CHUNK_CHARS * 2) paraOver800++

    const spans = splitSentenceSpans(text)
    const sc = spans.length
    sentCounts.push(sc)
    totalSentences += sc
    if (sc > 1) multiSentenceParas++
    if (sc === 0) emptySentences++

    for (const sp of spans) {
      sentLens.push(sp.text.length)
      const calls = splitForTts(sp.text).length
      totalSentenceCalls += calls
      if (calls > 1) longSentences++
    }

    const chunks = splitForTts(text)
    const cc = chunks.length
    chunkCounts.push(cc)
    totalChunks += cc
    if (cc > 1) multiChunkParas++
    for (const ch of chunks) {
      const inside = splitSentenceSpans(ch).length
      if (inside > 1) {
        chunksWithMultiSentence++
        multiSentenceChunkSents.push(inside)
        multiSentenceChunkChars.push(ch.length)
        multiSentenceChunkMaxSents = Math.max(multiSentenceChunkMaxSents, inside)
      }
    }
  }

  return {
    paragraphs: paraLens.length,
    totalChars,
    maxParaLen,
    paraChars: distribution(paraLens),
    paraOver400,
    paraOver400Pct: pct(paraOver400, paraLens.length),
    paraOver800,
    sentencesPerPara: distribution(sentCounts),
    totalSentences,
    multiSentenceParas,
    multiSentencePct: pct(multiSentenceParas, paraLens.length),
    sentenceChars: distribution(sentLens),
    longSentences, // 单句 > 400 字符需切块（splitForTts 硬切）
    emptySentences,
    chunksPerPara: distribution(chunkCounts),
    totalChunks,
    multiChunkParas,
    multiChunkPct: pct(multiChunkParas, paraLens.length),
    chunksWithMultiSentence,
    chunksWithMultiSentencePct: pct(chunksWithMultiSentence, totalChunks),
    multiSentenceChunkSents: distribution(multiSentenceChunkSents),
    multiSentenceChunkMaxSents,
    multiSentenceChunkAudioSec: {
      mean: round((multiSentenceChunkChars.reduce((n, x) => n + x, 0) / (multiSentenceChunkChars.length || 1)) / SPEECH_CHARS_PER_SEC, 1),
      max: round((multiSentenceChunkChars.length ? Math.max(...multiSentenceChunkChars) : 0) / SPEECH_CHARS_PER_SEC, 1),
    },
    // 方案 A（逐句合成）的调用量 vs 现行 chunk 调用量（均不含标题那 1 次／章）
    planACalls: totalSentenceCalls,
    planAVsChunkRatio: totalChunks > 0 ? round(totalSentenceCalls / totalChunks, 2) : 0,
    planAExtraCalls: totalSentenceCalls - totalChunks,
  }
}

function gitShow(ref) {
  return execFileSync('git', ['show', ref], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function paragraphsFromChaptersJson(raw) {
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw
  const chapters = Array.isArray(j.chapters) ? j.chapters : []
  const paras = []
  for (const ch of chapters) for (const p of (ch.paragraphs || [])) paras.push({ text: typeof p === 'string' ? p : p.text })
  return { title: j.title || '', chapters: chapters.length, paragraphs: paras }
}

function stripGutenberg(raw) {
  let s = raw
  const start = s.search(/\*\*\*\s*START OF[^\n]*\n/i)
  if (start >= 0) s = s.slice(s.indexOf('\n', start) + 1)
  const end = s.search(/\*\*\*\s*END OF/i)
  if (end >= 0) s = s.slice(0, end)
  return s
}

function paragraphsFromCorpusTxt(raw) {
  const body = stripGutenberg(String(raw).replace(/\r\n?/g, '\n'))
  const blocks = body.split(/\n\s*\n/).map(b => b.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim())
  return blocks.filter(b => b.length >= 20 && /[.!?。！？"'”’)]$|[A-Za-z0-9\u4e00-\u9fff]$/.test(b))
}

const datasets = []
const errors = []

for (const [label, rel] of Object.entries(HIST_PATHS)) {
  try {
    const raw = gitShow(`${HIST_REF}^:${rel}`)
    const { title, chapters, paragraphs } = paragraphsFromChaptersJson(raw)
    datasets.push({ label, kind: 'builtin', title, chapters, ...statsForParagraphs(paragraphs) })
  } catch (e) {
    errors.push(`${label}: ${e.message}`)
  }
}

if (existsSync(CORPUS_DIR)) {
  const files = readdirSync(CORPUS_DIR).filter(f => f.endsWith('.txt')).sort()
  const allParas = []
  const perBook = []
  for (const f of files) {
    try {
      const paras = paragraphsFromCorpusTxt(readFileSync(join(CORPUS_DIR, f), 'utf8'))
      for (const p of paras) allParas.push({ text: p })
      const st = statsForParagraphs(paras.map(t => ({ text: t })))
      perBook.push({ file: f, paragraphs: st.paragraphs, totalChars: st.totalChars, paraP50: st.paraChars.p50, planARatio: st.planAVsChunkRatio })
    } catch { /* 跳过坏文件 */ }
  }
  datasets.push({
    label: `corpus:gutenberg(${files.length})`, kind: 'corpus',
    chapters: files.length, title: 'Gutenberg corpus', perBook,
    ...statsForParagraphs(allParas),
  })
}

for (const f of extraBooks) {
  try {
    const { title, chapters, paragraphs } = paragraphsFromChaptersJson(readFileSync(f, 'utf8'))
    datasets.push({ label: `book:${basename(f)}`, kind: 'book', title, chapters, ...statsForParagraphs(paragraphs) })
  } catch (e) { errors.push(`${f}: ${e.message}`) }
}

{
  const paras = []
  for (const ch of PROBE_FIXTURE.chapters) for (const p of ch.paragraphs) paras.push({ text: p.text })
  datasets.push({ label: 'fixture:probe-fixture', kind: 'fixture', chapters: PROBE_FIXTURE.chapters.length, ...statsForParagraphs(paras) })
  const paras2 = []
  for (const ch of PROBE_SENTENCE_FIXTURE.chapters) for (const p of ch.paragraphs) paras2.push({ text: p.text })
  datasets.push({ label: 'fixture:probe-sentence', kind: 'fixture', chapters: PROBE_SENTENCE_FIXTURE.chapters.length, ...statsForParagraphs(paras2) })
}

if (asJson) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), histRef: HIST_REF, datasets, errors }, null, 2))
  process.exit(0)
}

function row(label, v) {
  console.log(`  ${label.padEnd(22)} ${v}`)
}
console.log('P2-0 统计（段落 / 句子 / chunk；句子切分 = utils/sentences.js，chunk = audioPost.splitForTts ≤400）')
if (errors.length) console.log('⚠ 数据源告警：' + errors.join('；'))
for (const d of datasets) {
  console.log(`\n── ${d.label}${d.title ? `（${d.title}）` : ''}`)
  row('章 / 段 / 字符', `${d.chapters ?? '—'} / ${d.paragraphs} / ${d.totalChars}`)
  row('段长 mean/p50/p90/p99/max', `${d.paraChars.mean} / ${d.paraChars.p50} / ${d.paraChars.p90} / ${d.paraChars.p99} / ${d.paraChars.max}`)
  row('>400 / >800 字段', `${d.paraOver400}（${d.paraOver400Pct}%）/ ${d.paraOver800}`)
  row('每段句数 mean/p50/p90/max', `${d.sentencesPerPara.mean} / ${d.sentencesPerPara.p50} / ${d.sentencesPerPara.p90} / ${d.sentencesPerPara.max}`)
  row('多句段', `${d.multiSentenceParas}（${d.multiSentencePct}%）`)
  row('句长 mean/p50/p90/p99/max', `${d.sentenceChars.mean} / ${d.sentenceChars.p50} / ${d.sentenceChars.p90} / ${d.sentenceChars.p99} / ${d.sentenceChars.max}`)
  row('单句 >400 字符', `${d.longSentences}`)
  row('每段 chunk mean/p90/max', `${d.chunksPerPara.mean} / ${d.chunksPerPara.p90} / ${d.chunksPerPara.max}`)
  row('多 chunk 段', `${d.multiChunkParas}（${d.multiChunkPct}%）`)
  row('含多句的 chunk', `${d.chunksWithMultiSentence}/${d.totalChunks}（${d.chunksWithMultiSentencePct}%）`)
  row('多句 chunk 句数 mean/p90/max', `${d.multiSentenceChunkSents.mean} / ${d.multiSentenceChunkSents.p90} / ${d.multiSentenceChunkMaxSents}`)
  row('多句 chunk 估音频秒 mean/max', `${d.multiSentenceChunkAudioSec.mean} / ${d.multiSentenceChunkAudioSec.max}（B 纯估算误差量级）`)
  row('调用量 chunk → A', `${d.totalChunks} → ${d.planACalls}（×${d.planAVsChunkRatio}，+${d.planAExtraCalls} 次）`)
  if (d.kind === 'corpus' && d.perBook?.length) {
    const ratio = d.perBook.map(b => b.planARatio).filter(Number.isFinite).sort((a, b) => a - b)
    const p50 = ratio[Math.floor(ratio.length / 2)] ?? 0
    row('逐本 A/chunk 比 p50', `${p50}（${ratio[0]}–${ratio[ratio.length - 1]}）`)
  }
}
console.log('\n口径：方案 A 调用量按「每句一次（单句 >400 仍按 splitForTts 硬切）」计；不含章标题那 1 次。')
