/**
 * 第 17 步 · 块 C —— 生成后处理纯逻辑验证（不依赖浏览器）
 *   audioPost.js — 段内切块 / 段间静音拼接 / timings / WAV 编码
 *   audioEncode.js — WAV(PCM) → mp3 48 kbps（lamejs 原样副本 ＋ 动态加载，选项 B）
 *   audioUpload.js — mp3／timings／索引三次 PUT（接块 B 的 /api/book/ 契约）
 * 口径唯一权威 = generator/pipeline/tts.py（24 kHz、段间 0.35 s、标题朗读、秒数两位小数）。
 * 用法: node verify-generate.mjs
 */

import {
  SAMPLE_RATE, PARAGRAPH_SILENCE_SEC, TTS_CHUNK_CHARS, SENTENCE_SILENCE_SEC,
  splitForTts, concatF32, stitchChapter, planChapter, encodeWav, realtimeFactor, round2,
  shouldReadTitle, planSentenceChapter, countSentencePlanCalls, stitchSentenceChapter,
} from './src/generate/audioPost.js'
import {
  MP3_KBPS, LAME_VENDOR_PATH, FRAME_SAMPLES, encodeMp3, toInt16, loadLame, isMp3Header,
} from './src/generate/audioEncode.js'
import {
  AUDIO_ROUTE, chapterAudioPath, bookIndexPath, timingsOf, mergeAudioIndex, uploadChapterAudio,
} from './src/generate/audioUpload.js'
import {
  detectWebGPU, shouldOfferGeneration, GEN_REASON_HINT, GEN_NOTES, GEN_SCOPE_NOTE,
  GEN_ESTIMATE_NOTE, GEN_ESTIMATE_MINUTES, chapterToken, staleReply, pendingCheckUrl,
  stillPending, estimateRemainingMs, formatEta,
} from './src/generate/audioGenGate.js'
import { generateChapterAudio } from './src/generate/chapterGen.js'
import { splitSentenceSpans, splitSentences, buildSentenceSegments } from './src/utils/sentences.js'
import {
  normalizeTimings, hasSentenceTimings, sentenceIndexAt, sentenceAt, sentenceKeyOf,
} from './src/utils/timings.js'
import { PROBE_SENTENCE_FIXTURE, PROBE_SENTENCE_LONG_PARAGRAPH } from './src/generate/probeFixture.js'
import { chapterHasAudio } from './src/utils/audioIndex.js'
import { readdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const in_dir = 'src/generate/'

let pass = 0, fail = 0
function t(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ═══ 常量（与 tts.py 对齐）═══
console.log('\n[audioPost — 常量与 tts.py 同源]')
t('采样率 = 24000', SAMPLE_RATE === 24000)
t('段间静音 = 0.35 s', PARAGRAPH_SILENCE_SEC === 0.35)
t('段内切块预算 = 400 字符（510 token 上限留余量）', TTS_CHUNK_CHARS === 400)
t('round2 两位小数', round2(12.344) === 12.34 && round2(12.346) === 12.35 && round2(2.5) === 2.5)

// ═══ splitForTts ═══
console.log('\n[audioPost — splitForTts：段内切块（超 510 token 会被 kokoro-js 静默截断）]')
t('空串 → []', eq(splitForTts('', 20), []))
t('短文本整段一块', eq(splitForTts('Hello world.', 20), ['Hello world.']))
{
  const src = 'Alpha bravo charlie delta echo. Foxtrot golf hotel india. Juliett kilo lima mike.'
  const chunks = splitForTts(src, 40)
  t('按句归并：三句各成一块（合并会超预算）', chunks.length === 3)
  t('每块不超预算', chunks.every(c => c.length <= 40))
  t('拼回来不丢词（按空白归一）', chunks.join(' ') === src)
}
{
  const src = 'z'.repeat(200) + '.'
  const chunks = splitForTts(src, 40)
  t('无标点长句 → 硬切，每块 ≤ 40 且 ≥ 5 块', chunks.every(c => c.length <= 40) && chunks.length >= 5)
  t('硬切按字符精确，拼回原文一字不差', chunks.join('') === src)
}
{
  // 单句超预算 → 退到逗号断；仍超 → 硬切
  const one = 'a'.repeat(50) + ', ' + 'b'.repeat(50) + ', ' + 'c'.repeat(50) + '.'
  const chunks = splitForTts(one, 60)
  t('单句超预算 → 拆到逗号处', chunks.length >= 3 && chunks.every(c => c.length <= 60))
  t('逗号处的片段被保留', chunks.join(' ').includes('b'.repeat(50)))
}
{
  const src = 'x'.repeat(1000) + '.'
  const chunks = splitForTts(src, 100)
  t('无标点长串 → 硬切且每块 ≤ 100', chunks.every(c => c.length <= 100) && chunks.length >= 10)
}
t('预算下限 40 生效（传 5 也按 40）', splitForTts('y'.repeat(200) + '.', 5).every(c => c.length <= 40))
{
  const chunks = splitForTts('  多  空  白\t换行\n也要归一 ', 400)
  t('空白归一成单空格', chunks.length === 1 && chunks[0] === '多 空 白 换行 也要归一')
}

// ═══ concatF32 ═══
console.log('\n[audioPost — concatF32：段内直接拼接（不插静音）]')
{
  const out = concatF32([new Float32Array([1, 2]), null, new Float32Array([3])])
  t('拼成长度 = 各段之和', out.length === 3)
  t('顺序保留', eq([...out], [1, 2, 3]))
  t('空输入 → 长度 0', concatF32([]).length === 0 && concatF32(null).length === 0)
}

// ═══ stitchChapter ═══
console.log('\n[audioPost — stitchChapter：段间插静音、标题不记 timings]')
{
  const A = (n, v = 0) => new Float32Array(n).fill(v)
  const r = stitchChapter([
    { id: null, audio: A(100) },   // 标题
    { id: 'p1', audio: A(200) },
    { id: 'p2', audio: A(50) },
  ], { sampleRate: 1000, gapSec: 0.35 })

  t('总长 = 100 + 350 + 200 + 350 + 50', r.samples.length === 1050)
  t('标题不产生 timings 项', !('null' in r.offsets) && Object.keys(r.offsets).length === 2)
  t('p1 起点 = 插静音后（0.45 s）', r.offsets.p1 === 0.45)
  t('p2 起点 = 1 s', r.offsets.p2 === 1)
  t('duration = 1050/1000 = 1.05', r.duration === 1.05)
  t('静音段确实是 0（未把音频写进静音位）', r.samples[100] === 0 && r.samples[449] === 0)
  t('p1 音频从 450 开始', r.samples[450] === 200 - 200) // A(200) 填 0
}
{
  const A = (n, v) => new Float32Array(n).fill(v)
  const r = stitchChapter([{ id: 'only', audio: A(24000, 1) }], { sampleRate: 24000, gapSec: 0.35 })
  t('单段不插静音', r.samples.length === 24000 && r.offsets.only === 0)
  t('duration 两位小数', r.duration === 1)
}
t('空章 → 长度 0、duration 0', (() => { const r = stitchChapter([], { sampleRate: 1000 }); return r.samples.length === 0 && r.duration === 0 })())

// ═══ planChapter ═══
console.log('\n[audioPost — planChapter：标题在前、空段跳过]')
{
  const items = planChapter({
    title: 'Story Of The Door',
    paragraphs: [
      { id: 'p-01-001', text: 'hello world' },
      { id: 'p-01-002', text: '   ' },
      { id: 'p-01-003', text: 'second.' },
    ],
  })
  t('标题是第一条且 id=null', items.length === 3 && items[0].id === null && items[0].text === 'Story Of The Door')
  t('空段被跳过', !items.some(it => it.id === 'p-01-002'))
  t('每条都切好 chunks', items.every(it => Array.isArray(it.chunks) && it.chunks.length >= 1))
  t('readTitle=false → 不朗读标题', planChapter({ title: 'T', paragraphs: [{ id: 'p', text: 'x' }] }, { readTitle: false }).length === 1)
}

// ═══ 阅读器 v2 P0：shouldReadTitle（方案台账 §8.5.1）═══
console.log('\n[audioPost — shouldReadTitle：标题朗读唯一口径（P0）]')
{
  const table = [
    [{ title: 'Chapter 1' }, true, '旧书无 role/source 的真标题照读'],
    [{ title: 'Chapter 1', role: 'body', source: 'outline' }, true, '正文真标题'],
    [{ title: 'Prologue', role: 'front', source: 'outline' }, false, '前置页不读'],
    [{ title: 'Epilogue', role: 'back', source: 'outline' }, false, '后置页不读'],
    [{ title: 'Chapter 1', role: 'body', source: 'fallback' }, false, '兜底分章不读'],
    [{ title: 'Page 12' }, false, '旧书 Page N 假章不读'],
    [{ title: 'page 3', role: 'body', source: 'txt' }, false, '小写 page N 不读'],
    [{ title: 'Front matter' }, false, '旧书 Front matter 不读'],
    [{ title: '   ' }, false, '空标题不读'],
    [{}, false, '无标题不读'],
  ]
  for (const [ch, want, label] of table) t(`shouldReadTitle：${label}`, shouldReadTitle(ch) === want)
  const fromUtil = await import('./src/utils/chapterTitle.js')
  t('audioPost 再导出的与 utils/chapterTitle.js 是同一个函数对象（生成侧/主包同源）',
    shouldReadTitle === fromUtil.shouldReadTitle)
  t('planChapter 默认按 shouldReadTitle：Page N 不读标题',
    planChapter({ title: 'Page 9', paragraphs: [{ id: 'p-1', text: 'x' }] }).every(it => it.id !== null))
  t('planChapter 默认按 shouldReadTitle：前置页不读标题',
    planChapter({ title: 'Preface', role: 'front', paragraphs: [{ id: 'p-1', text: 'x' }] }).every(it => it.id !== null))
  t('planChapter 默认按 shouldReadTitle：正文真标题照读（第 0 项 id=null）',
    planChapter({ title: 'Chapter 1', paragraphs: [{ id: 'p-1', text: 'x' }] })[0]?.id === null)
  const probeSrc = readFileSync(join(__dirname, 'src/generate/probe.js'), 'utf8')
  t('probe.js 同源调 shouldReadTitle（不再写死 readTitle: true）',
    probeSrc.includes('shouldReadTitle(chapter)') && !probeSrc.includes('readTitle: true'))
  const viewSrc = readFileSync(join(__dirname, 'src/views/ReaderView.vue'), 'utf8')
  t('ReaderView.chapterSpeech 同源调 shouldReadTitle（三处同源防漂）',
    /const chapterSpeech = computed[\s\S]{0,1200}shouldReadTitle\(currentChapter\.value\)/.test(viewSrc))
  const engSrc = readFileSync(join(__dirname, 'src/generate/engine.js'), 'utf8')
  t('engine.generateChapter 不再写死 readTitle=true（缺省交回 planChapter）', !/readTitle = true/.test(engSrc))
}

// ═══ 阅读器 v2 P2-0：句子切分（方案 A 逐句合成用的真句子；§8.4.5）═══
console.log('\n[sentences — splitSentenceSpans（P2-0 统计＋探针）]')
{
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  t('无标点 → 整段一句', eq(splitSentences('No punctuation here'), ['No punctuation here']))
  t('空串/纯空白 → []', eq(splitSentences(''), []) && eq(splitSentences('   '), []))
  t('缩写不断句（Mr./Dr.）',
    eq(splitSentences('Mr. Utterson met Dr. Jekyll at noon. Then he left.'), ['Mr. Utterson met Dr. Jekyll at noon.', 'Then he left.']))
  t('姓名首字母不断句（J. R. R.）',
    eq(splitSentences('J. R. R. Tolkien wrote it. U.S.A. is big.'), ['J. R. R. Tolkien wrote it.', 'U.S.A. is big.']))
  t('小数不断句（3.14）',
    eq(splitSentences('Pi is 3.14 roughly. That is fine.'), ['Pi is 3.14 roughly.', 'That is fine.']))
  t('点分缩写不断句（e.g./i.e.）',
    eq(splitSentences('Use a tool, e.g. this one; i.e. it works. Done.'), ['Use a tool, e.g. this one; i.e. it works.', 'Done.']))
  t('句末引号/括号跟着上一句（“Hello.”）',
    eq(splitSentences('He said, “Hello.” Then left! Did he?'), ['He said, “Hello.”', 'Then left!', 'Did he?']))
  t('中文标点句末切分', eq(splitSentences('中文句子。第二句！第三句？'), ['中文句子。', '第二句！', '第三句？']))
  t('省略号算句末', eq(splitSentences('Wait... What? Yes.'), ['Wait...', 'What?', 'Yes.']))
  t('首尾空白不入口（charStart/charEnd 已去空白）', (() => {
    const src = '  leading and trailing.   '
    const [s] = splitSentenceSpans(src)
    return s.charStart === 2 && s.charEnd === 23 && s.text === 'leading and trailing.'
  })())
  // 不变量：text === 原文 slice；charStart 单调递增、不重叠；span 间空隙全是空白（覆盖全部非空白）
  {
    const samples = [
      'Mr. Utterson the lawyer was a man. He was cold.',
      'He said, “Hello.” Then left! Did he?',
      '中文句子。第二句！第三句？',
      '  a  b.   c?   ',
      'Pi is 3.14 roughly. That is fine.',
      'One long sentence without any end punctuation at all',
    ]
    let ok = true
    for (const src of samples) {
      const spans = splitSentenceSpans(src)
      let prevEnd = 0
      for (const s of spans) {
        if (s.text !== src.slice(s.charStart, s.charEnd)) ok = false
        if (s.charStart < prevEnd || s.charEnd <= s.charStart) ok = false
        for (const ch of src.slice(prevEnd, s.charStart)) if (!/\s/.test(ch)) ok = false
        prevEnd = s.charEnd
      }
      for (const ch of src.slice(prevEnd)) if (!/\s/.test(ch)) ok = false
    }
    t('不变量：text===slice、单调不重叠、覆盖全部非空白字符', ok)
  }
  // P2-0 探针夹具：长段 >400 字符且 ≥6 句（chunk 合成只 2 次 vs 逐句 ~7 次）
  t('P2-0 夹具：长段 >400 字符且 ≥6 句', PROBE_SENTENCE_LONG_PARAGRAPH.length > 400 &&
    splitSentences(PROBE_SENTENCE_LONG_PARAGRAPH).length >= 6)
  t('P2-0 夹具：段落并入 PROBE_SENTENCE_FIXTURE（原 3 段＋长段）',
    PROBE_SENTENCE_FIXTURE.chapters[0].paragraphs.length === 4 &&
    PROBE_SENTENCE_FIXTURE.chapters[0].paragraphs[3].text === PROBE_SENTENCE_LONG_PARAGRAPH)
  const probeSrc2 = readFileSync(join(__dirname, 'src/generate/probe.js'), 'utf8')
  t('probe.js 接句级耗时探针（runProbeCalls / sentenceProbe / dataset.probeSentenceResult）',
    probeSrc2.includes('function sentenceProbePlan()') && probeSrc2.includes('async function sentenceProbe()') &&
    probeSrc2.includes('dataset.probeSentenceResult') && probeSrc2.includes('function runProbeCalls('))
  t('probe.js 支持 headless 模式 mode=sentence-probe',
    probeSrc2.includes("q.get('mode') === 'sentence-probe'"))
  const probeHtml = readFileSync(join(__dirname, 'kokoro-probe.html'), 'utf8')
  t('探针页有句级探针按钮与读数区', probeHtml.includes('id="sentenceProbeBtn"') && probeHtml.includes('id="sentenceMetrics"'))
}

// ═══ 阅读器 v2 P2：方案 A 逐句生成计划 ＋ 拼接 ＋ timings v2（§8.4.2／§8.5.4）═══
console.log('\n[audioPost — P2 方案 A：planSentenceChapter / stitchSentenceChapter / timings v2]')
{
  const eqJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const ch = {
    title: 'Chapter 1',
    paragraphs: [
      { id: 'p-1', text: 'Mr. Utterson met Dr. Jekyll. They talked! Then left?' },
      { id: 'p-2', text: '  Second paragraph only.  ' },
      { id: 'p-3', text: '   ' },
    ],
  }
  const plan = planSentenceChapter(ch)
  t('P2 计划：标题组在前（kind=title, id=null）', plan[0]?.kind === 'title' && plan[0]?.id === null && plan[0]?.chunks.length === 1)
  const p1 = plan.find(g => g.id === 'p-1')
  t('P2 计划：按真句子切（Mr./Dr. 不断句）→ p-1 三句', p1 && p1.sentences.length === 3)
  t('P2 计划：空段不进计划', !plan.some(g => g.id === 'p-3'))
  t('P2 计划：charStart/charEnd 是原文偏移（slice === 句文本）',
    p1.sentences.every(s => ch.paragraphs[0].text.slice(s.charStart, s.charEnd) === s.text))
  t('P2 计划：句区间单调不重叠', (() => {
    let prev = 0
    for (const s of p1.sentences) { if (s.charStart < prev || s.charEnd <= s.charStart) return false; prev = s.charEnd }
    return true
  })())
  t('P2 计划：句子区间吸附词边界（不切碎 token）', (() => {
    const text = ch.paragraphs[0].text
    const parts = text.split(/(\s+)/)
    const bounds = new Set(); let pos = 0
    for (const w of parts) { bounds.add(pos); pos += w.length; bounds.add(pos) }
    return p1.sentences.every(s => bounds.has(s.charStart) && bounds.has(s.charEnd))
  })())
  t('P2 计划：覆盖全部非空白正文', (() => {
    const text = ch.paragraphs[0].text
    let covered = ''
    let prev = 0
    for (const s of p1.sentences) { covered += text.slice(prev, s.charStart) + s.text; prev = s.charEnd }
    covered += text.slice(prev)
    return covered.replace(/\s+/g, '') === text.replace(/\s+/g, '')
  })())
  t('P2 计划：countSentencePlanCalls = 各句 chunks 总和＋标题', (() => {
    let want = 0
    for (const g of plan) { if (g.chunks) want += g.chunks.length; for (const s of g.sentences || []) want += s.chunks.length }
    return countSentencePlanCalls(plan) === want && want === 1 + 3 + 1
  })())
  // 单句 >400 字 → 句内 splitForTts 切块（不把句子拆成两条 timings）
  {
    const longSentence = ('word '.repeat(100)).trim() + '.'
    const p2 = planSentenceChapter({ title: 'T', paragraphs: [{ id: 'pl', text: longSentence }] }, { readTitle: false })
    t('单句 >400 字 → 句内多块但 timings 仍是一条句区间',
      p2.length === 1 && p2[0].sentences.length === 1 && p2[0].sentences[0].chunks.length >= 2)
  }
  // stitchSentenceChapter：确定性样本数 → start === 累计样本数 / sr
  {
    const A = (n) => new Float32Array(n).fill(0.5)
    const stitched = stitchSentenceChapter([
      { id: null, kind: 'title', audio: A(100) }, // 0..100
      { id: 'p-1', sentences: [
        { charStart: 0, charEnd: 4, audio: A(200) }, // p1: gap350 → 450..650
        { charStart: 5, charEnd: 9, audio: A(50) },  // +sentenceGap150 → 800..850
      ] },
      { id: 'p-2', sentences: [
        { charStart: 0, charEnd: 5, audio: A(100) }, // +gap350 → 1200..1300
      ] },
    ], { sampleRate: 1000, gapSec: 0.35, sentenceGapSec: 0.15 })
    const total = 100 + 350 + 200 + 150 + 50 + 350 + 100
    t('stitchSentenceChapter：总长按 标题+gap+句+句gap+… 累加', stitched.samples.length === total && total === 1300)
    t('SENTENCE_SILENCE_SEC = 0.15（P2 定稿句间静音）', SENTENCE_SILENCE_SEC === 0.15 && stitched.duration === 1.3)
    t('段落 offsets：p-1 段首（过段间静音后）= 0.45；p-2 = 1.2',
      stitched.offsets['p-1'] === 0.45 && stitched.offsets['p-2'] === 1.2)
    t('标题不写 sentences、不写 offsets', stitched.sentences.every(s => s.paraId === 'p-1' || s.paraId === 'p-2') && !('null' in stitched.offsets))
    t('句 start === 累计样本数 / 24000 公式（sampleRate=1000：450/1000、800/1000、1200/1000）',
      stitched.sentences[0].start === 450 / 1000 && stitched.sentences[0].end === 650 / 1000 &&
      stitched.sentences[1].start === 800 / 1000 && stitched.sentences[1].end === 850 / 1000 &&
      stitched.sentences[2].start === 1200 / 1000 && stitched.sentences[2].end === 1300 / 1000)
    t('句区间单调、不重叠（按 start 升序）', (() => {
      for (let i = 1; i < stitched.sentences.length; i++) {
        if (stitched.sentences[i].start < stitched.sentences[i - 1].end) return false
      }
      return true
    })())
    t('句间静音/段间静音处样本确为 0（边界校验）',
      stitched.samples[200] === 0 && stitched.samples[300] === 0 && // 标题后段间静音
      stitched.samples[700] === 0 && // 句间静音 650..800
      stitched.samples[1000] === 0 && stitched.samples[1150] === 0) // 段间静音 850..1200
    t('句起点样本处是句音频（非静音）',
      stitched.samples[450] !== 0 && stitched.samples[800] !== 0 && stitched.samples[1200] !== 0)
    // timingsOf → v2 JSON 形状
    const timings = timingsOf(stitched)
    t('timingsOf：有 sentences → v2 { version:2, duration, paragraphs, sentences }',
      timings.version === 2 && timings.duration === 1.3 && eqJson(timings.paragraphs, { 'p-1': 0.45, 'p-2': 1.2 }) &&
      timings.sentences.length === 3 && eqJson(timings.sentences[0], { paraId: 'p-1', charStart: 0, charEnd: 4, start: 0.45, end: 0.65 }))
    t('timingsOf：v1（无 sentences）形状不变（旧测试/旧客户端）',
      eqJson(timingsOf({ duration: 1, offsets: { a: 0 } }), { duration: 1, paragraphs: { a: 0 } }))
    t('timingsOf 不带 samples', !('samples' in timings) && !('offsets' in timings))
    // normalizeTimings：v2 round-trip / v1 补空 sentences / 坏输入 null
    const norm = normalizeTimings(timings)
    t('normalizeTimings v2：round-trip 保 version/sentences', norm.version === 2 && norm.sentences.length === 3 &&
      eqJson(norm.sentences[0], timings.sentences[0]))
    const v1 = normalizeTimings({ duration: 2, paragraphs: { p: 0 } })
    t('normalizeTimings v1：version=1、sentences=[]', v1.version === 1 && v1.sentences.length === 0 && v1.paragraphs.p === 0)
    t('normalizeTimings：坏输入 → null；坏句条被丢', normalizeTimings(null) === null && normalizeTimings([1]) === null &&
      normalizeTimings({ version: 2, sentences: [{ paraId: 'p', charStart: 5, charEnd: 5, start: 0, end: 1 }, { paraId: '', charStart: 0, charEnd: 1, start: 0, end: 1 }, { paraId: 'p', charStart: 0, charEnd: 3, start: 0, end: 1 }] }).sentences.length === 1)
    t('hasSentenceTimings：v2 true / v1 false', hasSentenceTimings(norm) === true && hasSentenceTimings(v1) === false)
    // 查句（二分）与线性一致；静音间隙保持上一句
    const sents = norm.sentences
    t('sentenceAt：time<首句 → null；首句起点 → 第 0 句', sentenceAt(norm, 0.44) === null && sentenceAt(norm, 0.45) === sents[0])
    t('sentenceAt：句区间内/静音间隙 → 上一句；下一句起点 → 下一句',
      sentenceAt(norm, 0.5) === sents[0] && sentenceAt(norm, 0.7) === sents[0] && sentenceAt(norm, 0.8) === sents[1])
    t('sentenceAt：末句之后 → 最后一句；负数/NaN → null',
      sentenceAt(norm, 10) === sents[2] && sentenceAt(norm, -1) === null && sentenceAt(norm, NaN) === null)
    t('sentenceIndexAt 二分与线性扫描一致（P2 映射）', (() => {
      const times = [0, 0.44, 0.45, 0.46, 0.65, 0.7, 0.8, 0.85, 1.19, 1.2, 1.3, 2]
      for (const tt of times) {
        let want = -1
        for (let i = 0; i < sents.length; i++) if (sents[i].start <= tt) want = i
        if (sentenceIndexAt(sents, tt) !== want) return false
      }
      return sentenceIndexAt([], 1) === -1 && sentenceIndexAt(norm, 0) === -1
    })())
    t('sentenceKeyOf 稳定键', sentenceKeyOf(sents[0]) === 'p-1:0:4' && sentenceKeyOf(null) === '')
  }
  // 渲染段：token/wi 与旧模板 split 完全同序；DOM 文本不变量（textContent === para.text）
  {
    const src = 'Mr. Utterson met Dr. Jekyll. They talked!  Then left?'
    const spans = splitSentenceSpans(src)
    const segs = buildSentenceSegments(src, spans)
    const flatTokens = segs.flatMap(s => s.tokens)
    const oldTokens = src.split(/(\s+)/).map((word, wi) => ({ word, wi }))
    t('buildSentenceSegments：token 顺序/word/wi 与旧 split 完全一致',
      eqJson(flatTokens.map(tok => [tok.word, tok.wi]), oldTokens.map(tok => [tok.word, tok.wi])))
    t('buildSentenceSegments：拼接 textContent === para.text（DOM 文本不变量）',
      segs.map(s => s.tokens.map(tok => tok.word).join('')).join('') === src)
    t('buildSentenceSegments：按句分段（≥3 段）且每 token 只出现一次',
      segs.length >= 3 && new Set(flatTokens.map(tok => tok.wi)).size === flatTokens.length)
    t('buildSentenceSegments：句段 charStart/charEnd 与 timings 句区间对齐',
      segs.filter(s => !s.key.startsWith('gap-')).map(s => `${s.charStart}:${s.charEnd}`).join(',') ===
      spans.map(s => `${s.charStart}:${s.charEnd}`).join(','))
    t('buildSentenceSegments：v1 兜底（无 timings 区间）→ 本地切句仍成段',
      buildSentenceSegments('One. Two.', []).filter(s => !s.key.startsWith('gap-')).length === 2)
    t('buildSentenceSegments：每段 tokens 非空、wi 单调', (() => {
      let last = -1
      for (const s of segs) { if (!s.tokens.length) return false; for (const tok of s.tokens) { if (tok.wi <= last) return false; last = tok.wi } }
      return true
    })())
  }
  // 引擎来源级：P2 用逐句 plan/stitch（不 import engine，避免加载 kokoro-js）
  const engineSrc = readFileSync(join(__dirname, 'src/generate/engine.js'), 'utf8')
  t('engine 走方案 A（planSentenceChapter／stitchSentenceChapter／countSentencePlanCalls）',
    engineSrc.includes('planSentenceChapter(') && engineSrc.includes('stitchSentenceChapter(') &&
    engineSrc.includes('countSentencePlanCalls(') && !engineSrc.includes('planChapter('))
  t('engine 返回 sentences（timings v2 来源）', /sentences:\s*stitched\.sentences/.test(engineSrc))
  const chapGenSrc = readFileSync(join(__dirname, 'src/generate/chapterGen.js'), 'utf8')
  t('chapterGen 的 timings 走 timingsOf（v2 自动带出）', chapGenSrc.includes('timingsOf(stitched)'))
  const probeSrc3 = readFileSync(join(__dirname, 'src/generate/probe.js'), 'utf8')
  t('probe 下载的 timings 也走 timingsOf（v2）', probeSrc3.includes('const timings = timingsOf(stitched)'))
}

// ═══ encodeWav ═══
console.log('\n[audioPost — encodeWav：24 kHz 单声道 16-bit PCM]')
{
  const samples = new Float32Array([0, 1, -1, 0.5])
  const buf = encodeWav(samples, 24000)
  const dv = new DataView(buf)
  const str = (o, n) => String.fromCharCode(...new Uint8Array(buf, o, n))
  t('头 = RIFF/WAVE/fmt /data', str(0, 4) === 'RIFF' && str(8, 4) === 'WAVE' && str(12, 4) === 'fmt ' && str(36, 4) === 'data')
  t('字节数 = 44 + 2×样本数', buf.byteLength === 44 + 8)
  t('RIFF 大小 = 36 + data 大小', dv.getUint32(4, true) === 36 + 8 && dv.getUint32(40, true) === 8)
  t('fmt：PCM=1 / 声道=1 / 采样率=24000', dv.getUint16(20, true) === 1 && dv.getUint16(22, true) === 1 && dv.getUint32(24, true) === 24000)
  t('byteRate=48000 / blockAlign=2 / bits=16', dv.getUint32(28, true) === 48000 && dv.getUint16(32, true) === 2 && dv.getUint16(34, true) === 16)
  const s = i => dv.getInt16(44 + i * 2, true)
  t('0 → 0；+1 → 32767；-1 → -32768', s(0) === 0 && s(1) === 32767 && s(2) === -32768)
  t('0.5 → 16383（正半幅）', s(3) === 16383)
  t('越界样本被夹住（不溢出）', (() => { const b = new DataView(encodeWav(new Float32Array([2, -2]), 24000)); return b.getInt16(44, true) === 32767 && b.getInt16(46, true) === -32768 })())
}

// ═══ realtimeFactor ═══
console.log('\n[audioPost — realtimeFactor]')
t('60 s 音频 / 30 s 合成 = 2×', realtimeFactor(60, 30000) === 2)
t('30 s 音频 / 60 s 合成 = 0.5×', realtimeFactor(30, 60000) === 0.5)
t('0 耗时 → 0（不除零）', realtimeFactor(10, 0) === 0)

// ═══ audioEncode — lamejs 原样副本（LGPL 边界，选项 B）═══
console.log('\n[audioEncode — lamejs 独立未改动副本（选项 B）]')
{
  const vendor = join(__dirname, 'public/vendor/lame.min.js')
  const upstream = join(__dirname, 'node_modules/lamejs/lame.min.js')
  t('副本已入库 public/vendor/lame.min.js', existsSync(vendor))
  t('上游件在（npm install 可复原）', existsSync(upstream))
  const a = existsSync(vendor) ? readFileSync(vendor) : Buffer.alloc(0)
  const b = existsSync(upstream) ? readFileSync(upstream) : Buffer.alloc(1)
  // 跨平台按行尾归一比较：Windows checkout 会把 vendor 的 LF 换成 CRLF，
  // 这只是工作区换行，不是内容改动（否则这条在 Windows 上必红）。
  const norm = (buf) => buf.toString('utf8').replace(/\r\n/g, '\n')
  t('与 node_modules/lamejs/lame.min.js 相同（未改动；行尾归一）', a.length > 0 && norm(a) === norm(b))
  t('LAME_VENDOR_PATH = /vendor/lame.min.js', LAME_VENDOR_PATH === '/vendor/lame.min.js')
  t('MP3_KBPS = 48 ／ FRAME_SAMPLES = 1152（与 tts.py 同档）', MP3_KBPS === 48 && FRAME_SAMPLES === 1152)
}

// ═══ audioEncode — encodeMp3（24 kHz 单声道 48 kbps）═══
console.log('\n[audioEncode — encodeMp3：24 kHz 单声道 48 kbps]')
{
  // ⚠️ npm 包的 main（src/js/index.js）在 node 下必炸：src/js/Lame.js 引用全局 MPEGMode
  //    却没 require 它（ReferenceError: MPEGMode is not defined，2026-10-07 实测）——
  //    能跑的只有合并后的 lame.min.js／lame.all.js。所以这里也照浏览器那样，从原样副本取实现。
  const code = readFileSync(join(__dirname, 'node_modules/lamejs/lame.min.js'), 'utf8')
  const L = new Function(code + '\nreturn lamejs;')()
  t('原样副本能取到 Mp3Encoder（不 import 那个包）', typeof L.Mp3Encoder === 'function')

  t('loadLame 在 node（无 document）下拒绝，不挂起',
    await loadLame().then(() => false, (e) => /document/.test(String(e && e.message))))
  t('没实现就抛（不静默出空文件）',
    (() => { try { encodeMp3(new Float32Array(10)); return false } catch { return true } })())

  const n = 24000
  const s = new Float32Array(n)
  for (let i = 0; i < n; i++) s[i] = Math.sin(2 * Math.PI * 440 * i / 24000) * 0.5
  const mp3 = encodeMp3(s, { lame: L })
  t('产出非空 mp3（Uint8Array）', mp3 instanceof Uint8Array && mp3.length > 0)
  t('帧同步头 0xFF Ex', isMp3Header(mp3))
  t('MPEG-2（24 kHz 家族）＋ Layer III', ((mp3[1] >> 3) & 3) === 2 && ((mp3[1] >> 1) & 3) === 1)
  t('采样率索引 1 = 24000 Hz', ((mp3[2] >> 2) & 3) === 1)
  t('bitrate 索引 6 = MPEG-2/L3 的 48 kbps', ((mp3[2] >> 4) & 15) === 6)
  t('声道模式 3 = 单声道', ((mp3[3] >> 6) & 3) === 3)
  const wavBytes = 44 + n * 2
  t('比 WAV 小 7 倍以上（48 kbps vs 384 kbps 原始 PCM；' + mp3.length + ' vs ' + wavBytes + '）', mp3.length * 7 < wavBytes)
  t('落在 48 kbps 量级（1 s → 4.5–8 KB）', mp3.length > 4500 && mp3.length < 8000)
  t('空样本不抛（回合法空流）', encodeMp3(new Float32Array(0), { lame: L }).length >= 0)
  // 时长换算：mp3 字节 / (kbps*1000/8) ≈ 秒（±帧边界）
  const estSec = mp3.length / (MP3_KBPS * 1000 / 8)
  t('按 48 kbps 反算时长落在 1 s 附近（' + estSec.toFixed(2) + ' s）', estSec > 0.9 && estSec < 1.25)
}
{
  // 夹幅口径必须与 encodeWav 一致，否则试听（WAV）与上传（mp3）响度不同
  const s = new Float32Array([0, 1, -1, 2, -2, 0.5, -0.5])
  const dv = new DataView(encodeWav(s, 24000))
  const wavVals = []
  for (let i = 0; i < s.length; i++) wavVals.push(dv.getInt16(44 + i * 2, true))
  t('toInt16 与 encodeWav 逐样本同口径（含越界夹幅）', eq([...toInt16(s)], wavVals))
}

// ═══ audioUpload — 路径与纯函数 ═══
console.log('\n[audioUpload — 路径 ＋ timings ＋ 索引合并]')
{
  t('AUDIO_ROUTE 与块 B 的 ROUTE_PREFIX 同源', AUDIO_ROUTE === '/api/book/')
  t('mp3 / timings 路径', chapterAudioPath('bk_0011223344556677', 'ch-01.mp3') === '/api/book/bk_0011223344556677/audio/ch-01.mp3'
    && chapterAudioPath('bk_1', 'ch-01.timings.json') === '/api/book/bk_1/audio/ch-01.timings.json')
  t('路径对参数编码（bookId 里的斜杠不进路径）', chapterAudioPath('a/b', 'c.mp3') === '/api/book/a%2Fb/audio/c.mp3')
  t('索引路径', bookIndexPath('bk_1') === '/api/book/bk_1/audio-index.json')
}
{
  const st = { duration: 12.34, offsets: { 'p-02-001': 0, 'p-02-002': 5.5 }, samples: new Float32Array(9) }
  t('timingsOf 取出 duration ＋ paragraphs', eq(timingsOf(st), { duration: 12.34, paragraphs: { 'p-02-001': 0, 'p-02-002': 5.5 } }))
  t('timingsOf 不带 samples（不把 PCM 塞进 JSON）', !('samples' in timingsOf(st)))
  t('timingsOf 空输入 → duration 0 / 空段落', eq(timingsOf(null), { duration: 0, paragraphs: {} }))
}
{
  t('索引缺失 → 新建一份', eq(mergeAudioIndex(null, 'ch-01', 'bk_1'), { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
  const cur = { book: 'bk_1', withAudio: ['ch-01'], missing: { 'ch-02': 'unrecorded' } }
  t('追加新章 ＋ 保留旧章与 missing 原因', eq(mergeAudioIndex(cur, 'ch-03', 'bk_1'),
    { book: 'bk_1', withAudio: ['ch-01', 'ch-03'], missing: { 'ch-02': 'unrecorded' } }))
  t('同一章重复生成 → 去重', eq(mergeAudioIndex(cur, 'ch-01', 'bk_1').withAudio, ['ch-01']))
  t('并入时把该章从 missing 删掉', !('ch-02' in mergeAudioIndex(cur, 'ch-02', 'bk_1').missing))
  t('纯函数：不动入参', eq(cur.withAudio, ['ch-01']) && eq(Object.keys(cur.missing), ['ch-02']))
  t('形状坏（数组）→ 不妄断、建新的', eq(mergeAudioIndex([1, 2], 'ch-01', 'bk_2'), { book: 'bk_2', withAudio: ['ch-01'], missing: {} }))
  t('缺 book 字段 → 用实参补', mergeAudioIndex({ withAudio: [] }, 'ch-01', 'bk_9').book === 'bk_9')
}

// ═══ audioUpload — 三次请求的顺序与短路（假 fetch）═══
console.log('\n[audioUpload — 上传顺序：索引必须最后写、失败不越过]')
const mkRes = (status = 200, body = null) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    const method = init.method || 'GET'
    calls.push({ url, method, body: init.body })
    const h = routes[method + ' ' + url]
    if (h === undefined) return mkRes(404, { error: 'not found' })
    return typeof h === 'function' ? h() : h
  }
  impl.calls = calls
  return impl
}
const chapPath = (b, ch, file) => chapterAudioPath(b, ch + '.' + file)
{
  const f = fakeFetch({
    ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(200, { ok: true }),
    ['PUT ' + chapPath('bk_1', 'ch-01', 'timings.json')]: mkRes(200, { ok: true }),
    ['GET ' + bookIndexPath('bk_1')]: mkRes(404, { error: 'not found' }),
    ['PUT ' + bookIndexPath('bk_1')]: mkRes(200, { ok: true }),
  })
  const r = await uploadChapterAudio({
    bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(2048),
    timings: { duration: 1, paragraphs: {} }, fetchImpl: f,
  })
  t('成功 → ok:true / step:done', r.ok === true && r.step === 'done')
  t('顺序 = mp3 → timings → GET 索引 → PUT 索引', eq(f.calls.map((c) => c.method + ' ' + c.url), [
    'PUT ' + chapPath('bk_1', 'ch-01', 'mp3'),
    'PUT ' + chapPath('bk_1', 'ch-01', 'timings.json'),
    'GET ' + bookIndexPath('bk_1'),
    'PUT ' + bookIndexPath('bk_1'),
  ]))
  t('mp3 体是二进制原样（不被 JSON 包一层）', f.calls[0].body instanceof Uint8Array && f.calls[0].body.byteLength === 2048)
  t('timings 体是 JSON 文本', typeof f.calls[1].body === 'string' && JSON.parse(f.calls[1].body).duration === 1)
  t('索引体 = 合并后的清单（新章进 withAudio）', eq(JSON.parse(f.calls[3].body), { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
  t('返回值带合并后的索引', eq(r.index, { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
}
{
  const f = fakeFetch({
    ['PUT ' + chapPath('bk_1', 'ch-02', 'mp3')]: mkRes(200),
    ['PUT ' + chapPath('bk_1', 'ch-02', 'timings.json')]: mkRes(200),
    ['GET ' + bookIndexPath('bk_1')]: mkRes(200, { book: 'bk_1', withAudio: ['ch-01'], missing: { 'ch-09': 'unrecorded' } }),
    ['PUT ' + bookIndexPath('bk_1')]: mkRes(200),
  })
  await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-02', mp3: new Uint8Array(10), timings: {}, fetchImpl: f })
  const body = JSON.parse(f.calls[3].body)
  t('索引是「读-改-写」：不会把已就绪的 ch-01 抹掉', eq(body.withAudio, ['ch-01', 'ch-02']))
  t('missing 原样保留', eq(body.missing, { 'ch-09': 'unrecorded' }))
}
{
  const f = fakeFetch({ ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(413, { error: 'file too large' }) })
  const r = await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(10), timings: {}, fetchImpl: f })
  t('mp3 413 → step:mp3 / status 413', r.ok === false && r.step === 'mp3' && r.status === 413)
  t('短路：后面一发都不发', f.calls.length === 1)
}
{
  const f = fakeFetch({
    ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(200),
    ['PUT ' + chapPath('bk_1', 'ch-01', 'timings.json')]: mkRes(429),
  })
  const r = await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(10), timings: {}, fetchImpl: f })
  t('timings 429 → step:timings（调用方按 Retry-After 重试）', r.ok === false && r.step === 'timings' && r.status === 429)
  t('索引没写：pending 不误翻成「就绪」', !f.calls.some((c) => c.method === 'PUT' && c.url === bookIndexPath('bk_1')))
}
{
  const f = fakeFetch({
    ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(200),
    ['PUT ' + chapPath('bk_1', 'ch-01', 'timings.json')]: mkRes(200),
    ['GET ' + bookIndexPath('bk_1')]: mkRes(500),
  })
  const r = await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(10), timings: {}, fetchImpl: f })
  t('读索引 500 → step:read-index，且**不发**那记覆盖写（否则抹掉别的章）', r.step === 'read-index' && r.status === 500)
  t('确实没发 PUT 索引', !f.calls.some((c) => c.method === 'PUT' && c.url === bookIndexPath('bk_1')))
}
{
  const f = async () => { const e = new Error('boom'); e.name = 'AbortError'; throw e }
  const r = await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(10), timings: {}, fetchImpl: f })
  t('超时/网络错 → 恒不抛，回 status 0 ＋ reason', r.ok === false && r.status === 0 && r.reason === 'timeout')
}
{
  const f = fakeFetch({})
  t('缺 bookId/章 → bad-input，一发不发',
    (await uploadChapterAudio({ bookId: '', chapterId: 'ch-01', mp3: new Uint8Array(1), fetchImpl: f })).reason === 'bad-input' && f.calls.length === 0)
  t('空音频 → empty-audio',
    (await uploadChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', mp3: new Uint8Array(0), fetchImpl: f })).reason === 'empty-audio')
}
// ═══ 设备闸 / pending 轮询 / 进度与文案（块 D，纯逻辑）═══
console.log('\n[生成器 — 设备闸（判据 6：无 WebGPU 只给看说明，不给按钮）]')
t('navigator.gpu 在 → 算有 WebGPU', detectWebGPU({ gpu: {} }) === true)
t('navigator.gpu 不在 → 不算', detectWebGPU({}) === false)
t('没有 navigator → 不算（服务端/测试环境别报错）', detectWebGPU(null) === false)
{
  t('闸顺序：非 BYO 优先于未登录/无 GPU/已就绪', eq(shouldOfferGeneration({ isByo: false, loggedIn: false, hasWebGPU: false, alreadyReady: true }), { show: false, offer: false, reason: 'not-byo' }))
  t('不是 BYO 书 → 面板都不挂', eq(shouldOfferGeneration({ isByo: false, loggedIn: true, hasWebGPU: true, alreadyReady: false }), { show: false, offer: false, reason: 'not-byo' }))
  t('未登录 → 面板都不挂', eq(shouldOfferGeneration({ isByo: true, loggedIn: false, hasWebGPU: true, alreadyReady: false }), { show: false, offer: false, reason: 'not-logged-in' }))
  t('这章已就绪 → 不挂面板（没有活干）', eq(shouldOfferGeneration({ isByo: true, loggedIn: true, hasWebGPU: true, alreadyReady: true }), { show: false, offer: false, reason: 'already-ready' }))
  const g = shouldOfferGeneration({ isByo: true, loggedIn: true, hasWebGPU: false, alreadyReady: false })
  t('无 WebGPU → **面板照挂**（只给看说明）、按钮不给', g.show === true && g.offer === false && g.reason === 'no-webgpu')
  const ok = shouldOfferGeneration({ isByo: true, loggedIn: true, hasWebGPU: true, alreadyReady: false })
  t('四项齐 → 给按钮，reason 空', ok.show === true && ok.offer === true && ok.reason === '')
  t('空参数 → 不挂（默认全拦，不默认给）', shouldOfferGeneration().show === false)
}
t('每个非空 reason 都有文案（面板不留空白说明）',
  ['not-byo', 'not-logged-in', 'no-webgpu', 'already-ready'].every(r => typeof GEN_REASON_HINT[r] === 'string' && GEN_REASON_HINT[r].length > 10))

console.log('\n[生成器 — pending 轮询（过期答复不许写回 UI）]')
t('chapterToken 拼法', chapterToken('bk_1', 'ch-02') === 'bk_1/ch-02')
t('同一目标 → 不过期', staleReply('bk_1/ch-02', 'bk_1/ch-02') === false)
t('用户切了章 → 过期', staleReply('bk_1/ch-02', 'bk_1/ch-03') === true)
t('用户换了书 → 过期', staleReply('bk_1/ch-02', 'bk_2/ch-02') === true)
t('没给 token（不是轮询来的）→ 不算过期', staleReply('', 'bk_1/ch-02') === false)
t('轮询目标 = 索引路径', pendingCheckUrl('bk_1') === bookIndexPath('bk_1') && pendingCheckUrl('bk_1') === '/api/book/bk_1/audio-index.json')
t('bookId 里的怪字符要编码（别拼出第二条路径）', pendingCheckUrl('a/b?c') === '/api/book/a%2Fb%3Fc/audio-index.json')
{
  const idx = { book: 'bk_1', withAudio: ['ch-01'], missing: { 'ch-09': 'unrecorded' } }
  t('清单还没拿到（404/null）→ 仍在等', stillPending(null, 'ch-01') === true && stillPending(undefined, 'ch-01') === true)
  t('清单里点了名 → 就绪，停轮询', stillPending(idx, 'ch-01') === false)
  t('清单里没有 → 仍在等', stillPending(idx, 'ch-02') === true)
  t('missing 里点名 → 别空转（已判定没有）', stillPending(idx, 'ch-09') === false)
  t('形状不认识（没有 withAudio 数组）→ 仍在等（不误报就绪）', stillPending({ book: 'bk_1' }, 'ch-01') === true)
  t('数组形状坏（withAudio 不是数组）→ 仍在等', stillPending({ withAudio: 'ch-01' }, 'ch-01') === true)
  t('章号是数字也要认（id 一律比字符串）', stillPending({ withAudio: [2] }, 2) === false)
  t('没给章号 → false（没有目标就没得等）', stillPending(idx, '') === false)
  t('与 chapterHasAudio 的唯一关系：它判「没音频」的章，这边也不等',
    chapterHasAudio(idx, 'ch-09') === false && stillPending(idx, 'ch-09') === false)
  t('两者**故意不同**：withAudio 里没有的章，播放器按「能播」兜底、轮询按「还在等」',
    chapterHasAudio(idx, 'ch-02') === true && stillPending(idx, 'ch-02') === true)
}

console.log('\n[生成器 — 进度外推与文案（§13.7 六条 ＋ D20）]')
t('还没跑完第一次调用 → 不外推（0 = 面板显示「估算中」）', estimateRemainingMs(0, 4, 5000) === 0)
t('跑完了 → 0', estimateRemainingMs(4, 4, 5000) === 0)
t('1/4 用了 1000ms → 剩 3000ms（按实测速度外推）', estimateRemainingMs(1, 4, 1000) === 3000)
t('2/5 用了 10000ms → 剩 15000ms', estimateRemainingMs(2, 5, 10000) === 15000)
t('耗时 0 → 不外推', estimateRemainingMs(1, 4, 0) === 0)
t('进度超界不打负数', estimateRemainingMs(9, 4, 1000) === 0)
t('ETA 文案：不足 1 分钟', formatEta(0) === '不到 1 分钟' && formatEta(30000) === '不到 1 分钟')
t('ETA 文案：分钟', formatEta(90000) === '约 2 分钟')
t('ETA 文案：整小时不带 0 分', formatEta(3600000) === '约 1 小时')
t('ETA 文案：小时＋分', formatEta(5400000) === '约 1 小时 30 分钟')
t('六条说明，id 唯一、文案非空（§13.7 原样六条）',
  GEN_NOTES.length === 6 &&
  new Set(GEN_NOTES.map(n => n.id)).size === 6 &&
  GEN_NOTES.every(n => typeof n.text === 'string' && n.text.trim().length > 20) &&
  eq(GEN_NOTES.map(n => n.id), ['desktop', 'first-download', 'foreground', 'mobile', 'scope', 'personal']))
t('个人使用口径必须在（合规句，不许漏）', GEN_NOTES.some(n => /不用于分发/.test(n.text)))
t('粒度（D20）与时长预期都在，且与 15–20 分钟同口径',
  GEN_SCOPE_NOTE.includes('当前打开的这一章') &&
  GEN_ESTIMATE_MINUTES.min === 15 && GEN_ESTIMATE_MINUTES.max === 20 &&
  GEN_ESTIMATE_NOTE.includes('15') && GEN_ESTIMATE_NOTE.includes('20'))

// ═══ chapterGen — 编排：合成 → mp3 → 上传（重活全注入，不加载 kokoro-js）═══
console.log('\n[chapterGen — 编排与失败分流（不加载 kokoro-js）]')
{
  const fakeStitched = (n = 2400) => ({
    samples: new Float32Array(n), offsets: { p1: 0, p2: 1.2 }, duration: 3.5,
    synthMs: 7000, chunks: 3, totalChunks: 3, cancelled: false,
  })
  const okRoutes = (b, ch) => ({
    ['PUT ' + chapPath(b, ch, 'mp3')]: mkRes(200, { ok: true }),
    ['PUT ' + chapPath(b, ch, 'timings.json')]: mkRes(200, { ok: true }),
    ['GET ' + bookIndexPath(b)]: mkRes(404, { error: 'not found' }),
    ['PUT ' + bookIndexPath(b)]: mkRes(200, { ok: true }),
  })
  const CH = { id: 'ch-01', title: 'Chapter 1', paragraphs: [] }

  {
    const stages = []
    const r = await generateChapterAudio({ bookId: '', chapterId: 'ch-01', chapter: CH, onStage: (x) => stages.push(x) })
    t('缺 bookId → input/bad-input，且一个阶段都不进', r.ok === false && r.step === 'input' && r.reason === 'bad-input' && stages.length === 0)
    const r2 = await generateChapterAudio({ bookId: 'bk_1', chapterId: 'ch-01', chapter: null })
    t('缺章节 → 同样拦在 input', r2.step === 'input' && r2.reason === 'bad-input')
  }

  {
    const stages = []
    let genArgs = null
    let encArg = null
    const f = fakeFetch(okRoutes('bk_1', 'ch-01'))
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH,
      loadModelFn: async () => ({ tts: { fake: true } }),
      generateChapterFn: async (a) => { genArgs = a; return fakeStitched() },
      encodeFn: async (x) => { encArg = x; return new Uint8Array(4096) },
      fetchImpl: f, onStage: (x) => stages.push(x),
    })
    t('全绿 → ok:true / step:done', r.ok === true && r.step === 'done' && r.status === 200)
    t('阶段顺序 = model → synth → encode → upload', eq(stages, ['model', 'synth', 'encode', 'upload']))
    t('回执带 index（合并后的就绪清单，面板据此热切）', !!r.index && Array.isArray(r.index.withAudio) && r.index.withAudio.includes('ch-01'))
    t('回执带 duration / mp3Bytes / rtf', r.duration === 3.5 && r.mp3Bytes === 4096 && r.rtf === round2(3.5 / 7))
    t('回执带进度读数（totalChunks / synthMs）', r.totalChunks === 3 && r.synthMs === 7000)
    t('编码拿到的就是合成的 samples（中间没被换过）', encArg instanceof Float32Array && encArg.length === 2400)
    t('voice 没给 → 不往 engine 传 voice 键（音色常量只有一份）', !!genArgs && !('voice' in genArgs))
    t('tts 实例原样传给 engine（不包一层）', genArgs.tts && genArgs.tts.fake === true)
    t('上传顺序 mp3 → timings → GET 索引 → PUT 索引', eq(f.calls.map((c) => c.method + ' ' + c.url), [
      'PUT ' + chapPath('bk_1', 'ch-01', 'mp3'),
      'PUT ' + chapPath('bk_1', 'ch-01', 'timings.json'),
      'GET ' + bookIndexPath('bk_1'),
      'PUT ' + bookIndexPath('bk_1'),
    ]))
    t('timings 体与内置书同形（duration ＋ paragraphs）',
      (() => { const b = JSON.parse(f.calls[1].body); return b.duration === 3.5 && eq(b.paragraphs, { p1: 0, p2: 1.2 }) })())
    t('mp3 体是二进制原样（不被 JSON 包一层）', f.calls[0].body instanceof Uint8Array)
  }

  {
    const stages = []
    let loadCalls = 0
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: { fake: true },
      loadModelFn: async () => { loadCalls++; return { tts: {} } },
      generateChapterFn: async () => fakeStitched(),
      encodeFn: async () => new Uint8Array(100),
      fetchImpl: fakeFetch(okRoutes('bk_1', 'ch-01')),
      onStage: (x) => stages.push(x),
    })
    t('给了 tts 实例 → 不装模型，阶段从 synth 起', r.ok === true && loadCalls === 0 && eq(stages, ['synth', 'encode', 'upload']))
  }

  {
    const stages = []
    const f = fakeFetch({})
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH,
      loadModelFn: async () => { throw new Error('WebGPU 没适配器') },
      generateChapterFn: async () => fakeStitched(),
      encodeFn: async () => new Uint8Array(1),
      fetchImpl: f, onStage: (x) => stages.push(x),
    })
    t('模型炸 → step:model / model-failed ＋ 原话', r.ok === false && r.step === 'model' && r.reason === 'model-failed' && r.message === 'WebGPU 没适配器')
    t('模型炸 → 不合成、不编码、一字节都不发', eq(stages, ['model']) && f.calls.length === 0)
  }

  {
    const f = fakeFetch({})
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: {},
      generateChapterFn: async () => ({ ...fakeStitched(), cancelled: true }),
      encodeFn: async () => new Uint8Array(1), fetchImpl: f,
    })
    t('用户取消 → step:cancelled，且不发任何请求', r.ok === false && r.step === 'cancelled' && f.calls.length === 0)
  }

  {
    // 真中断（2026-10-07 裁「3＋1」）：面板点取消 → abort 信号一路传到这里 →
    // 底下的下载是被 abort 撕掉的，回执必须是 cancelled（**不是** model-failed）
    const stages = []
    const f = fakeFetch({})
    const ctrl = new AbortController()
    let sawSignal = null
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH,
      loadModelFn: async (o2) => { sawSignal = o2.signal; ctrl.abort(); throw new Error('The operation was aborted.') },
      generateChapterFn: async () => fakeStitched(),
      encodeFn: async () => new Uint8Array(1),
      fetchImpl: f, onStage: (x) => stages.push(x), signal: ctrl.signal,
    })
    t('loadModel 拿得到信号（引擎据此在 fetch 层注入）', sawSignal === ctrl.signal)
    t('模型阶段被取消 → step:cancelled，不是 model-failed',
      r.ok === false && r.step === 'cancelled' && r.reason === 'cancelled', JSON.stringify(r))
    t('取消 → 不合成、不编码、一字节都不发', eq(stages, ['model']) && f.calls.length === 0)
  }

  {
    // 下载恰好卡在取消前后：模型装完了但旗子已举 → 一块都不合成
    const stages = []
    const f = fakeFetch({})
    const ctrl = new AbortController()
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH,
      loadModelFn: async () => { ctrl.abort(); return { tts: { fake: true } } },
      generateChapterFn: async () => { stages.push('synth-called'); return fakeStitched() },
      encodeFn: async () => new Uint8Array(1),
      fetchImpl: f, onStage: (x) => stages.push(x), signal: ctrl.signal,
    })
    t('模型装完才发现已取消 → 按 cancelled 收，合成一次都不进',
      r.step === 'cancelled' && eq(stages, ['model']), JSON.stringify(stages))
  }

  {
    const f = fakeFetch({})
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: {},
      generateChapterFn: async () => ({ samples: new Float32Array(0), offsets: {}, duration: 0, synthMs: 1, cancelled: false }),
      encodeFn: async () => new Uint8Array(1), fetchImpl: f,
    })
    t('合成出空音频 → empty-audio，不上传', r.step === 'synth' && r.reason === 'empty-audio' && f.calls.length === 0)
  }
  {
    const f = fakeFetch({})
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: {},
      generateChapterFn: async () => fakeStitched(),
      encodeFn: async () => { throw new Error('lamejs 没了') }, fetchImpl: f,
    })
    t('编码炸 → step:encode / encode-failed ＋ 原话', r.step === 'encode' && r.reason === 'encode-failed' && r.message === 'lamejs 没了')
    t('编码炸 → 不上传', f.calls.length === 0)
  }

  {
    const f = fakeFetch({ ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(403, { error: 'quota' }) })
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: {},
      generateChapterFn: async () => fakeStitched(), encodeFn: async () => new Uint8Array(2048), fetchImpl: f,
    })
    t('上传 403 → step:upload / status 403 / substep:mp3（面板据此退回浏览器 TTS）', r.ok === false && r.step === 'upload' && r.status === 403 && r.substep === 'mp3')
    t('403 只发了一发（短路在 audioUpload 里）', f.calls.length === 1)
  }
  {
    const f = fakeFetch({
      ['PUT ' + chapPath('bk_1', 'ch-01', 'mp3')]: mkRes(200),
      ['PUT ' + chapPath('bk_1', 'ch-01', 'timings.json')]: mkRes(429, {}),
    })
    const r = await generateChapterAudio({
      bookId: 'bk_1', chapterId: 'ch-01', chapter: CH, tts: {},
      generateChapterFn: async () => fakeStitched(), encodeFn: async () => new Uint8Array(2048), fetchImpl: f,
    })
    t('timings 429 → 原样透出 substep:timings / status 429（调用方按 Retry-After 重试）', r.step === 'upload' && r.status === 429 && r.substep === 'timings')
    t('429 时索引没写（pending 不误翻成就绪）', !f.calls.some((c) => c.method === 'PUT' && c.url === bookIndexPath('bk_1')))
  }

  {
    const src = readFileSync(join(__dirname, 'src/generate/chapterGen.js'), 'utf8')
    t('chapterGen 不静态引 engine.js／kokoro-js（重活只在真要合成时才拉）',
      !/from\s+['"][^'"]*engine\.js['"]/.test(src) && !src.includes("'kokoro-js'"))
    t('chapterGen 的 engine 走动态 import', /await import\(['"][^'"]*engine\.js['"]\)/.test(src))
    const eng = readFileSync(join(__dirname, 'src/generate/engine.js'), 'utf8')
    t('engine 有单槽的「本次加载信号」（取消要能掉断正在飞的下载）',
      /let activeModelSignal = null/.test(eng) && /activeModelSignal = signal \|\| null/.test(eng))
    t('engine 收工必清信号（finally），不影响别人',
      /finally \{\s*activeModelSignal = null\s*\}/.test(eng))
    t('只给模型那一坨请求挂信号（别的请求一律不动）',
      /if \(activeModelSignal && isModelUrl\(url\)\)/.test(eng) && /export function isModelUrl/.test(eng))
    t('信号合并有 AbortSignal.any 缺失时的兜底',
      /AbortSignal\.any/.test(eng) && /addEventListener\('abort'/.test(eng))
    t('fetch 路由装在 ensureMirror（面板与探针共用一条路；此前面板那条漏装）',
      /installMirrorRouting\(\)\s+if \(!mirrorPromise\)/.test(eng))
  }
}

// ═══ 主包卫生：kokoro-js 一律不得进主包（§13.3 硬要求）═══
console.log('\n[生成器 — 主包卫生（kokoro-js / onnx / lamejs 不得进主包）]')
{
  const BANNED = ['kokoro-js', '@huggingface/transformers', 'onnxruntime-web', 'lamejs', 'phonemizer']
  // 只拦**静态**引：副作用式 `import '…'`／`import x from '…'`／`export … from '…'`。
  // 动态 `import('…')` 不在内 —— 它正是懒加载 chunk 的入口，也就是要**放行**的那条。
  const STATIC_GEN_RE = new RegExp([
    String.raw`^\s*import\s+['"][^'"]*generate\/`,
    String.raw`^\s*import\s[^;]*?from\s+['"][^'"]*generate\/`,
    String.raw`^\s*export\s[^;]*?from\s+['"][^'"]*generate\/`,
  ].join('|'), 'm')
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = join(dir, d.name)
    if (d.isDirectory()) return d.name === 'generate' ? [] : walk(full)  // 生成器目录本身豁免
    return /\.(js|mjs|vue)$/.test(d.name) ? [full] : []
  })
  const files = walk(join(__dirname, 'src'))
  const hits = []
  for (const f of files) {
    const txt = readFileSync(f, 'utf8')
    const rel = relative(__dirname, f)
    for (const m of BANNED) {
      if (txt.includes(`'${m}`) || txt.includes(`"${m}`)) hits.push(`${rel} → ${m}`)
    }
    // 「禁静态、放行动态」（2026-10-07 Ferrari 裁 A）：三条正则都以 `import`／`export`
    // **紧跟空白**开头，所以 `import(` 天然不命中 —— 这就是放行口。
    if (STATIC_GEN_RE.test(txt)) hits.push(`${rel} → 静态引了 src/generate/`)
  }
  t(`主包源码（除 src/generate/）与生成器**静态**零耦合（动态 import 放行；扫了 ${files.length} 个文件）`, hits.length === 0, hits.join('; '))

  // 正控（2026-10-08 第 17 步块 D-1 改）：面板撤出阅读器后，主包**再没有**任何一处 import 进
  // generate/ 了 —— 原来那条「放行口在用」的正控盯的就是 ReaderView 里那句动态 import，锚没了。
  // 改成**咬自己**（AGENTS.md：闸必须能咬自己）：把两类样本直接喂给 STATIC_GEN_RE ——
  // 静态引该红、动态 import 该放行。闸的形状对得上，上面那条「零耦合」才不是空跑。
  t('闸咬自己 — 静态引 generate/ 的三种写法都抓得住',
    STATIC_GEN_RE.test(`import { hasWebGPU } from '../generate/engine.js'`) &&
    STATIC_GEN_RE.test(`import x from '../generate/audioEncode.js'`) &&
    STATIC_GEN_RE.test(`export { a } from '../generate/audioGenGate.js'`))
  t('闸咬自己 — 动态 import 照旧放行（赋值里的 import( 不算静态引）',
    !STATIC_GEN_RE.test(`const P = defineAsyncComponent(() => import('../generate/GenAudioPanel.vue'))`) &&
    !STATIC_GEN_RE.test(`const m = await import('./generate/chapterGen.js')`))
  t('生成面板住在 src/generate/ 下（与闸／编排同一个卫生豁免区）',
    readdirSync(join(__dirname, in_dir)).includes('GenAudioPanel.vue'))

  const html = readFileSync(join(__dirname, 'index.html'), 'utf8')
  t('主入口 index.html 不引探针页', !html.includes('kokoro-probe'))
  t('探针页自身确实在 src/generate/ 下', readdirSync(join(__dirname, in_dir)).some(n => n === 'probe.js'))
  t('块 C2 的编码／上传模块也在 src/generate/ 下（卫生豁免区）',
    ['audioEncode.js', 'audioUpload.js'].every((n) => readdirSync(join(__dirname, in_dir)).includes(n)))
  const probeHtml = readFileSync(join(__dirname, 'kokoro-probe.html'), 'utf8')
  t('探针页只引 src/generate/probe.js（kokoro-js 不进主包）', probeHtml.includes('/src/generate/probe.js'))
}

// ═══ 主包卫生 · 构建级：entry chunk 里不许出现生成器（含面板本身）═══
// 来源级那条只证明「没人静态 import」；这一条证明**产物**里真的没有 —— 从入口出发的静态图
// 才是打包器认的图，构造函数、别名、间接 re-export 都绕不过它。
console.log('\n[生成器 — 构建级卫生（entry chunk 不许带生成器：kokoro／lamejs／面板文案）]')
{
  const OUT_APP = '.verify-dist'
  const OUT_PROBE = '.verify-dist-probe'
  const outApp = join(__dirname, OUT_APP)
  const outProbe = join(__dirname, OUT_PROBE)
  const drop = () => {
    for (const d of [outApp, outProbe]) {
      try { rmSync(d, { recursive: true, force: true }) } catch { /* 没建起来就算了 */ }
    }
  }
  const viteBin = join(__dirname, 'node_modules', 'vite', 'bin', 'vite.js')
  const build = (entry, out) => {
    try {
      execFileSync(process.execPath, [viteBin, 'build', '--config', 'vite.verify.config.mjs', '--logLevel', 'warn'],
        { cwd: __dirname, stdio: 'pipe', env: { ...process.env, VERIFY_ENTRY: entry, VERIFY_OUT: out } })
      return null
    } catch (e) { return e }
  }
  const why = (e) => String((e.stdout || '') + (e.stderr || '') || e.message || '').trim().slice(0, 400)
  drop()
  // **两次**构建。不能合并成「一次构建、两个 HTML 入口」：实测那样两个入口会**共享 chunk**
  // （kokoro 被塞进 probe chunk，而 app 入口静态 `import` 了它 ⇒ app 白下 2.2 MB）。
  const errApp = build('index.html', OUT_APP)
  const errProbe = build('kokoro-probe.html', OUT_PROBE)
  t('构建成功：app 入口（构建闸的前提；这条失败时下面几条不作数）', !errApp, errApp ? why(errApp) : '')
  t('构建成功：对照入口 kokoro-probe.html（正控的前提）', !errProbe, errProbe ? why(errProbe) : '')
  const readManifest = (outPath) => {
    const q = [join(outPath, '.vite', 'manifest.json'), join(outPath, 'manifest.json')].find((x) => existsSync(x))
    return q ? JSON.parse(readFileSync(q, 'utf8')) : null
  }
  const mfApp = errApp ? null : readManifest(outApp)
  const mfProbe = errProbe ? null : readManifest(outProbe)
  t('两次构建都产出了 manifest（拿它找入口，不靠猜文件名）', !!mfApp && !!mfProbe)
  // 入口键：每次构建**恰好一个** `isEntry`（HTML 入口的键就是那个 html 路径）
  const entryKeyOf = (mf) => Object.keys(mf).filter((k) => mf[k].isEntry)
  const appKeys = mfApp ? entryKeyOf(mfApp) : []
  const probeKeys = mfProbe ? entryKeyOf(mfProbe) : []
  t('每次构建的 manifest 里恰好一个入口（app ／ 对照各一个）',
    appKeys.length === 1 && probeKeys.length === 1,
    JSON.stringify({ app: appKeys, probe: probeKeys }))
  // 沿 manifest 的 `imports`（**静态**依赖）走完整条链；`dynamicImports` 是懒加载口，不跟。
  // ⚠️ 光读「入口那一个文件」**会漏**：静态图里的模块会被拆进**共享 chunk**。2026-10-08 实测 ——
  // 给主包注入一条 `import {…} from '../generate/engine.js'` 之后，kokoro 落进 `_engine-*.js`，
  // app 入口那个文件本身一个字都不含 ⇒ 只读入口文件 = 假绿。这就是这条 walk 的来由。
  // `.html` 键跳过：HTML 入口不是谁 import 的模块（Rolldown 会把**别的** HTML 入口塞进 imports，实测过）。
  const staticFiles = (mf, key) => {
    const seen = new Set()
    const walk = (k, root) => {
      if (!k || seen.has(k) || !mf[k]) return
      if (!root && /\.html$/.test(k)) return // 别的 HTML 入口不是谁 import 的模块（实测 Rolldown 会写进来）
      seen.add(k)
      for (const dep of (mf[k].imports || [])) walk(dep, false)
    }
    walk(key, true)
    return [...seen].map((k) => mf[k].file)
  }
  // 针：engine.js 的 MODEL_ID 常量／audioEncode.js 的 vendor 路径／重库名／面板标题。
  // 都是**字符串字面量或属性名**，压缩后照旧活着 —— 不靠注释（注释会被剥掉）。
  const NEEDLES = ['Kokoro-82M', 'lame.min.js', 'onnxruntime', 'kokoro', 'lamejs', 'MPEGMode', '云端音色朗读']
  const readAll = (outPath) => (files) => files.map((f) => readFileSync(join(outPath, f), 'utf8')).join('\n')

  if (mfApp) {
    const appFiles = staticFiles(mfApp, appKeys[0])
    const hits = []
    for (const f of appFiles) {
      const txt = readFileSync(join(outApp, f), 'utf8')
      for (const n of NEEDLES) if (txt.includes(n)) hits.push(`${f} → ${n}`)
    }
    t(`app 入口的**静态图**（${appFiles.length} 个文件）不带生成器（kokoro／lamejs／面板都不在）`,
      hits.length === 0, hits.join('; '))
    t('app 入口的静态图里连面板标题串都没有（面板撤下之后没留尾巴）',
      !readAll(outApp)(appFiles).includes('云端音色朗读'))
  }
  if (mfProbe) {
    const probeFiles = staticFiles(mfProbe, probeKeys[0])
    // 正控（两条一起才有意义）：生成器**确实打得进产物** —— 否则上面那条是空跑（针全是哑针）
    t('对照入口的静态图里找得到引擎（正控：证明上面那几条抓到的是真货）',
      probeFiles.length >= 1 && readAll(outProbe)(probeFiles).includes('Kokoro-82M'))
    t('对照入口里 kokoro 那条链真的在（onnxruntime ＋ lamejs 同图）',
      readAll(outProbe)(probeFiles).includes('onnxruntime') && readAll(outProbe)(probeFiles).includes('lamejs'))
  }
  t('生成面板源文件仍在卫生豁免区（D21-k：保留代码、默认关）',
    readdirSync(join(__dirname, in_dir)).includes('GenAudioPanel.vue'))
  drop()
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)