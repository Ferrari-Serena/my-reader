/**
 * 细案 v3 · B1 可分离匹配（verify-phrasesep）：pattern 出厂 enabled=false、
 * gap=词 token 数、引号/括号/分号停标点、重叠消解、parts 形状、sentenceForToken 同规则。
 * 不依赖浏览器、不触网。运行目录：reader/。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  buildMatchIndex,
  scanParagraphText,
  sentenceForToken,
  sentenceContextForToken,
  phraseAnchor,
  resolvePhraseSense,
  spanContainsToken,
  resolveSpanCandidates,
  separablePatternFor,
  endsSentence,
  stripEdgeQuotes,
  SEPARABLE_MAX_GAP,
  SEPARABLE_STOP,
} from './src/utils/phraseSolve.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const phrases = JSON.parse(readFileSync(join(__dirname, 'public/data/phrases.json'), 'utf8'))

let pass = 0
let fail = 0
function t(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`  ok ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

const SEP_PATTERN = (entry, enabled = true) => ({
  type: 'separable',
  verb: entry.verb,
  particle: entry.particle,
  maxGap: SEPARABLE_MAX_GAP,
  stop: [...SEPARABLE_STOP],
  enabled,
})
const withSep = (base, enabled = true) => ({ ...phrases[base], pattern: SEP_PATTERN(phrases[base], enabled) })
const tokenIdxOf = (text, word, nth = 0) => {
  const tokens = text.split(/(\s+)/)
  let seen = 0
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').toLowerCase() === word) {
      if (seen === nth) return i
      seen++
    }
  }
  return -1
}
const scan = (text, entries, opts = {}) => {
  const built = buildMatchIndex(entries)
  return scanParagraphText(text, built.matchIndex, built.maxPhraseWords, opts.noSep ? null : built.separableIndex)
}

// ═══ 1. 出厂 pattern 默认关 ═══
console.log('\n[出厂 enabled / buildMatchIndex]')
{
  const vp = Object.entries(phrases).filter(([, e]) => e.verb && e.particle)
  t('verb+particle 398 条全部生成 separable pattern', vp.every(([, e]) => {
    const p = separablePatternFor(e)
    return p && p.type === 'separable' && p.maxGap === 5 && p.stop.join('') === '.!?;'
  }), `实得 ${vp.length}`)
  t('出厂 pattern.enabled 全部为 false', vp.every(([, e]) => separablePatternFor(e).enabled === false))
  const real = buildMatchIndex(phrases)
  t('出厂 separableIndex 为空（enabled=0 不高亮可分离）', real.separableIndex.size === 0, `size=${real.separableIndex.size}`)
  const spans = scanParagraphText('Please look it up.', real.matchIndex, real.maxPhraseWords, real.separableIndex)
  t('出厂 phrases.json 下 look it up 不产生可分离 span', spans.length === 0, JSON.stringify(spans))
  const off = scan('Please look it up.', { 'look up': withSep('look up', false) })
  t('enabled:false 不命中', off.length === 0, JSON.stringify(off))
}

// ═══ 2. 正例（含屈折形） ═══
console.log('\n[可分离正例 · parts 形状]')
const POS_ENTRIES = {
  'look up': withSep('look up'),
  'put down': withSep('put down'),
  'give up': withSep('give up'),
  'account for': withSep('account for'),
}
{
  const text = 'Please look it up in the dictionary.'
  const spans = scan(text, POS_ENTRIES)
  t('look it up 命中一条', spans.length === 1 && spans[0].base === 'look up', JSON.stringify(spans))
  const s = spans[0]
  const lookI = tokenIdxOf(text, 'look')
  const itI = tokenIdxOf(text, 'it')
  const upI = tokenIdxOf(text, 'up')
  t('span 形状：parts 两段／split=true／match=separable／整体 start..end 含 gap',
    s.match === 'separable' && s.split === true &&
    s.parts.length === 2 &&
    s.parts[0].start === lookI && s.parts[0].end === lookI &&
    s.parts[1].start === upI && s.parts[1].end === upI &&
    s.start === lookI && s.end === upI, JSON.stringify(s))
  t('gap 宾语不标 phrase：spanContainsToken(verb)=true / (gap)=false / (particle)=true',
    spanContainsToken(s, lookI) && !spanContainsToken(s, itI) && spanContainsToken(s, upI))
  t('defs 沿用条目', Array.isArray(s.defs) && s.defs.length > 0)
}
for (const [label, text, base] of [
  ['look it up（gap=1）', 'I will look it up.', 'look up'],
  ['looked it up（屈折形）', 'He looked it up yesterday.', 'look up'],
  ['put the heavy book down（gap=3）', 'She put the heavy book down.', 'put down'],
  ['puts it down（屈折形）', 'He puts it down.', 'put down'],
  ['gave it up（屈折形）', 'He gave it up.', 'give up'],
  ['giving it up（屈折形）', 'She was giving it up.', 'give up'],
  ['looked closely up?（gap 内副词）', 'He looked slowly up.', 'look up'],
]) {
  const spans = scan(text, POS_ENTRIES)
  t(`正例 ${label}`, spans.length === 1 && spans[0].base === base && spans[0].match === 'separable', JSON.stringify(spans.map(s => s.base)))
}
{
  const text = 'They accounted for the cost.'
  const spans = scan(text, POS_ENTRIES)
  t('accounted for 连续命中优先（match=contiguous，split=false，parts 单段）',
    spans.length === 1 && spans[0].base === 'account for' && spans[0].match === 'contiguous' &&
    spans[0].split === false && spans[0].parts.length === 1, JSON.stringify(spans))
}

// ═══ 3. gap 与停标点边界 ═══
console.log('\n[gap=5/6 · 停标点 · 引号/括号]')
{
  const gap5 = 'look one two three four five up'
  t('gap=5 命中', scan(`Please ${gap5}.`, POS_ENTRIES).length === 1)
  const gap6 = 'look one two three four five six up'
  t('gap=6 不命中', scan(`Please ${gap6}.`, POS_ENTRIES).length === 0)
  t('look at … 不命中（无此 pattern）', scan('He looked at the book.', POS_ENTRIES).length === 0)
  t('跨句号停：looked. … up', scan('He looked. Then he went up.', POS_ENTRIES).length === 0)
  t('跨叹号停：looked! … up', scan('He looked! She went up.', POS_ENTRIES).length === 0)
  t('跨问号停：looked? … up', scan('Did he look? She went up.', POS_ENTRIES).length === 0)
  t('分号停：looked it; … up', scan('He looked it; she went up.', POS_ENTRIES).length === 0)
  const semi = 'He looked it up; she left.'
  const semiSpans = scan(semi, POS_ENTRIES)
  t('particle 带分号 up; 仍算命中', semiSpans.length === 1 && semiSpans[0].base === 'look up', JSON.stringify(semiSpans))
  const quote = 'He looked it up."'
  const qSpans = scan(quote, POS_ENTRIES)
  t('up." 引号收尾仍命中', qSpans.length === 1 && qSpans[0].base === 'look up' && qSpans[0].parts[1].end === tokenIdxOf(quote, 'up'))
  const paren = 'He looked it up.)'
  const pSpans = scan(paren, POS_ENTRIES)
  t('up.) 括号收尾仍命中', pSpans.length === 1 && pSpans[0].base === 'look up')
  t('stripEdgeQuotes/endsSentence 单测',
    stripEdgeQuotes('up."') === 'up.' && endsSentence('up."') && endsSentence('up.)') &&
    endsSentence('up;') && !endsSentence('up,') && !endsSentence('up'))
  t('gap 内 token 带句末标点即停', scan('He looked hard; up the hill.', POS_ENTRIES).length === 0)
}

// ═══ 4. 重叠消解 ═══
console.log('\n[重叠消解：连续优先 → 长者优先 → 先到先得]')
{
  // 连续优先于可分离：自定义连续词组 look it 占住 verb，look up 可分离冲突即弃
  const entries = {
    'look it': { defs: ['看看它'], forms: [] },
    'look up': withSep('look up'),
  }
  const spans = scan('Please look it up.', entries)
  t('连续优先于可分离（look it 胜）',
    spans.length === 1 && spans[0].base === 'look it' && spans[0].match === 'contiguous', JSON.stringify(spans))
}
{
  const entries = {
    'look it': { defs: ['看看它'], forms: [] },
    'look it up': { defs: ['查阅'], forms: [] },
  }
  const spans = scan('Please look it up.', entries)
  t('连续匹配长者优先（look it up 胜 look it）',
    spans.length === 1 && spans[0].base === 'look it up', JSON.stringify(spans))
}
{
  const accepted = resolveSpanCandidates([
    { start: 4, end: 8, priority: 0, base: 'late' },
    { start: 0, end: 4, priority: 0, base: 'early' },
  ])
  t('同优先同长：先到先得（起点早者胜）', accepted.length === 1 && accepted[0].base === 'early', JSON.stringify(accepted))
  const longer = resolveSpanCandidates([
    { start: 2, end: 6, priority: 0, base: 'short' },
    { start: 0, end: 8, priority: 0, base: 'long' },
  ])
  t('同优先：长者优先（end-start 大者胜）', longer.length === 1 && longer[0].base === 'long', JSON.stringify(longer))
  const prio = resolveSpanCandidates([
    { start: 0, end: 6, priority: 1, base: 'sep' },
    { start: 2, end: 4, priority: 0, base: 'contig' },
  ])
  t('连续优先于可分离（与长度无关）', prio.length === 1 && prio[0].base === 'contig', JSON.stringify(prio))
}
{
  const entries = {
    'look up': withSep('look up'),
    'put down': withSep('put down'),
  }
  const spans = scan('Look it up and put the heavy book down.', entries)
  t('同段多命中按位置排序、互不重叠',
    spans.length === 2 && spans[0].base === 'look up' && spans[1].base === 'put down' && spans[0].start < spans[1].start,
    JSON.stringify(spans.map(s => s.base)))
}

// ═══ 5. sentenceForToken 同规则 ═══
console.log('\n[sentenceForToken：; 与引号/括号]')
{
  const semi = 'He looked it up; she went up the hill.'
  const s = sentenceForToken(semi, tokenIdxOf(semi, 'up', 0))
  t('不在分号处跨句', s === 'He looked it up;', s)
  const quoted = 'He said "stop." Then he left.'
  const s2 = sentenceForToken(quoted, tokenIdxOf(quoted, 'then'))
  t('引号收尾的句末仍分句', s2 === 'Then he left.', s2)
  const paren = 'It ended here.) Next one.'
  const s3 = sentenceForToken(paren, tokenIdxOf(paren, 'next'))
  t('括号收尾的句末仍分句', s3 === 'Next one.' || s3.startsWith('Next'), s3)
  const multi = 'He looked it up. She ran.'
  t('句号分句不变', sentenceForToken(multi, tokenIdxOf(multi, 'looked')) === 'He looked it up.')
}

// ═══ 6. ReaderView 来源级：parts 高亮 + 点击命中函数 ═══
console.log('\n[ReaderView 接线]')
{
  const rv = readFileSync(join(__dirname, 'src/views/ReaderView.vue'), 'utf8')
  t('高亮按 s.parts 循环标 phrase（不再 start..end 整段标）',
    /for \(const s of phraseSpans\) \{\s*for \(const part of s\.parts\)/.test(rv) && !/for \(let i = s\.start; i <= s\.end/.test(rv))
  t('点击命中用 spanContainsToken（点 gap 词落回普通查词）',
    /const span = \(paraPhraseSpans\.value\[paraId\] \|\| \[\]\)\s*\.find\(s => spanContainsToken\(s, tokenIdx\)\)/.test(rv))
  t('词组扫描按章缓存一份（paraWordTags 与 paraPhraseSpans 复用）',
    /const chapterPhraseSpans = computed/.test(rv) &&
    /const paraPhraseSpans = computed\(\(\) => chapterPhraseSpans\.value\)/.test(rv) &&
    !/phrases\.scanParagraph\(para\.text\)[\s\S]{0,200}paraPhraseSpans/.test(rv.replace(/const chapterPhraseSpans[\s\S]*?\n\}\)/, '')))
  t('P1 自动外发开（PHRASE_CLOUD_AUTO_ENABLED=true；LG 复核通过 2026-12-25）', /const PHRASE_CLOUD_AUTO_ENABLED = true/.test(rv))
}

// ═══ 6.5 span 锚定（2026-12-25 P0 修复：同句多处同词组只认被点那一处） ═══
console.log('\n[span 锚定]')
{
  const putOn = phrases['put on']
  const text = 'He put on his coat and later the band put on a play.'
  const toks = text.split(/(\s+)/)
  const iFirst = toks.indexOf('put')
  const iSecond = toks.findIndex((x, i) => x === 'put' && i > iFirst + 2)
  const ctx1 = sentenceContextForToken(text, iFirst)
  t('sentenceContextForToken 与 sentenceForToken 同句', ctx1.sentence === sentenceForToken(text, iFirst))
  const a1 = phraseAnchor(ctx1, { start: iFirst, end: iFirst + 2 })
  t('phraseAnchor 取到被点词组的句内字符区间（put on）',
    a1 && ctx1.sentence.slice(a1.start, a1.end) === 'put on')
  t('点第一处 put on（coat）→ fallback（不再被后文的 play 抢成 unique rank3）',
    resolvePhraseSense(putOn, ctx1.sentence, { phrase: 'put on', anchor: a1 }).state === 'fallback' &&
    resolvePhraseSense(putOn, ctx1.sentence, { phrase: 'put on', anchor: a1 }).rank === 1)
  const ctx2 = sentenceContextForToken(text, iSecond)
  const a2 = phraseAnchor(ctx2, { start: iSecond, end: iSecond + 2 })
  t('点第二处 put on（play）→ unique rank3',
    resolvePhraseSense(putOn, ctx2.sentence, { phrase: 'put on', anchor: a2 }).state === 'unique' &&
    resolvePhraseSense(putOn, ctx2.sentence, { phrase: 'put on', anchor: a2 }).rank === 3)
  t('不传锚定仍保持旧行为（调用方兼容）',
    resolvePhraseSense(putOn, ctx1.sentence).state === 'unique' &&
    resolvePhraseSense(putOn, ctx1.sentence).rank === 3)
  t('单处句子锚定后行为不变（put on the light → unique rank2）',
    (() => {
      const s = 'She put on the light.'
      const c = sentenceContextForToken(s, 1)
      const a = phraseAnchor(c, { start: 1, end: 3 })
      const r = resolvePhraseSense(putOn, c.sentence, { phrase: 'put on', anchor: a })
      return r.state === 'unique' && r.rank === 2
    })())
}

// ═══ 7. 性能：400 词段落 ≤2ms ═══
console.log('\n[性能]')
{
  const words = []
  for (let i = 0; i < 20; i++) words.push('the quick brown fox jumps over lazy dogs and cats while readers look it up again and often put the heavy book down')
  const text = words.join(' ')
  const entries = POS_ENTRIES
  const built = buildMatchIndex(entries)
  // warmup
  for (let i = 0; i < 20; i++) scanParagraphText(text, built.matchIndex, built.maxPhraseWords, built.separableIndex)
  const N = 200
  const start = process.hrtime.bigint()
  for (let i = 0; i < N; i++) scanParagraphText(text, built.matchIndex, built.maxPhraseWords, built.separableIndex)
  const avgMs = Number(process.hrtime.bigint() - start) / 1e6 / N
  const spans = scanParagraphText(text, built.matchIndex, built.maxPhraseWords, built.separableIndex)
  t(`400 词段落扫描均值 ≤2ms（实测 ${avgMs.toFixed(3)}ms，命中 ${spans.length}）`, avgMs <= 2 && spans.length > 0)
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
