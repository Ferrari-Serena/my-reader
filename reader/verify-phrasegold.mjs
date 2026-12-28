/**
 * 词组「本句义 ★」held-out 金标 v1 自检（verify-phrasegold）：
 * 结构、计数、分层覆盖、每短语至多 1 句、与 seed/既有例句不重叠、G0 负例确实不命中、标注字段。
 * 不依赖浏览器、不触网。运行目录：reader/。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildMatchIndex, scanParagraphText } from './src/utils/phraseSolve.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(__dirname, rel), 'utf8')
const gold = JSON.parse(read('gold/phrase-sense-gold-heldout.v1.json'))
const seed = JSON.parse(read('gold/phrase-sense-gold.v1.json'))
const phrases = JSON.parse(read('public/data/phrases.json'))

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

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()
const items = Array.isArray(gold.items) ? gold.items : []
const gplus = items.filter((i) => i.expected_show === true)
const g0 = items.filter((i) => i.expected_show === false)
const neg = g0.filter((i) => i.expect_no_hit === true)
const noFit = g0.filter((i) => i.expect_no_hit !== true)

console.log('\n[held-out gold v1 · 结构]')
t('held_out=true 且 status=heldout-v1', gold.held_out === true && gold.status === 'heldout-v1')
t('条目数 ≥150（155）', items.length === 155 && items.length >= 150, `实得 ${items.length}`)
t('G+ 98／G0 57（负例 35＋无对应义项 22）',
  gplus.length === 98 && g0.length === 57 && neg.length === 35 && noFit.length === 22,
  `G+=${gplus.length} G0=${g0.length} neg=${neg.length} noFit=${noFit.length}`)
t('|G0| ≥35（DA 门）', g0.length >= 35)

{
  const ids = new Set()
  const phraseSeen = new Set()
  const bad = []
  const seedSents = new Set((seed.items || []).map((i) => norm(i.sentence)))
  for (const it of items) {
    if (ids.has(it.id)) bad.push(`${it.id}: id 重复`)
    ids.add(it.id)
    const e = phrases[it.phrase_key]
    if (!e) { bad.push(`${it.id}: 短语不存在 ${it.phrase_key}`); continue }
    if (typeof it.sentence !== 'string' || it.sentence.trim().length < 20) bad.push(`${it.id}: 句太短`)
    if (!it.held_out) bad.push(`${it.id}: held_out 非 true`)
    if (!/^gutenberg:\d+$/.test(it.source_book || '') || /:(863|5200)$/.test(it.source_book)) bad.push(`${it.id}: book`)
    if (typeof it.attribution !== 'string' || !it.attribution.includes('《')) bad.push(`${it.id}: attribution`)
    if (seedSents.has(norm(it.sentence))) bad.push(`${it.id}: 与 seed v1 同句`)
    if (it.expected_show === true) {
      if (phraseSeen.has(it.phrase_key)) bad.push(`${it.id}: 短语重复出现（每短语至多 1 句）`)
      phraseSeen.add(it.phrase_key)
      const ranks = new Set(e.senses.map((s) => s.rank))
      if (!Array.isArray(it.acceptable_ranks) || !it.acceptable_ranks.length) bad.push(`${it.id}: acceptable_ranks 空`)
      else if (it.acceptable_ranks.some((r) => !ranks.has(r))) bad.push(`${it.id}: acceptable_ranks 非法 rank`)
      if (!it.annotator_a || !it.annotator_b) bad.push(`${it.id}: 缺 annotator 字段`)
    } else {
      if (it.acceptable_ranks !== null) bad.push(`${it.id}: G0 acceptable_ranks 应为 null`)
      if (it.expect_no_hit === true && !it.g0_type) bad.push(`${it.id}: G0 缺 g0_type`)
    }
  }
  t('字段/短语存在/rank 合法/署名/每短语至多 1 句/与 seed 不重叠', bad.length === 0, bad.slice(0, 5).join(' | '))
}

console.log('\n[held-out gold v1 · 覆盖]')
{
  const c = gold.counts || {}
  t('覆盖 curated＋new（95／60）', c.curated === 95 && c.new === 60, `${c.curated}/${c.new}`)
  t('覆盖 separable＋continuous（113／42）', c.separable === 113 && c.continuous === 42, `${c.separable}/${c.continuous}`)
  t('G+ 覆盖 multi＋single（61／37）', c.gplus_multi === 61 && c.gplus_single === 37, `${c.gplus_multi}/${c.gplus_single}`)
  const m = gold.method || {}
  t('双标 κ≥0.80（0.847）', m.agreement_accept_none && m.agreement_accept_none.kappa >= 0.8,
    `κ=${m.agreement_accept_none && m.agreement_accept_none.kappa}`)
  t('裁决条数＝分歧条数 7', m.adjudicated === 7 && (m.adjudicated_ids || []).length === 7)
}

console.log('\n[held-out gold v1 · 负例不命中]')
{
  const { matchIndex, maxPhraseWords } = buildMatchIndex(phrases)
  const bad = []
  for (const it of neg) {
    const spans = scanParagraphText(it.sentence, matchIndex, maxPhraseWords, null)
    if (spans.some((sp) => sp.base === it.phrase_key)) bad.push(it.id)
  }
  t('35 条 expect_no_hit 负例：匹配引擎不产出该短语 span', bad.length === 0, bad.slice(0, 5).join(','))
  const missing = noFit.filter((it) => !phrases[it.phrase_key])
  t('22 条 no_fit 实测句：短语条目存在（走显示门但不应显示本句义）', missing.length === 0)
}

// ═══ 2. dev v1（调参用；非 held-out） ═══
console.log('\n[dev gold v1 · 结构/排除/负例]')
{
  const dev = JSON.parse(read('gold/phrase-sense-dev.v1.json'))
  const dItems = dev.items || []
  const dGp = dItems.filter((i) => i.expected_show === true)
  const dG0 = dItems.filter((i) => i.expected_show === false)
  const dNeg = dG0.filter((i) => i.expect_no_hit === true)
  const dNoFit = dG0.filter((i) => i.expect_no_hit !== true)
  t('dev：held_out=false／status=dev-v1', dev.held_out === false && dev.status === 'dev-v1')
  t('dev：140 条＝G+ 80（curated 40／new 40）＋G0 60（no_fit 20＋负例 40）',
    dItems.length === 140 && dGp.length === 80 && dG0.length === 60 && dNoFit.length === 20 && dNeg.length === 40,
    `${dItems.length}/${dGp.length}/${dG0.length}/${dNoFit.length}/${dNeg.length}`)
  t('dev：curated 40／new 40（G+）',
    dGp.filter((i) => i.stratum.group === 'curated').length === 40 &&
    dGp.filter((i) => i.stratum.group === 'new').length === 40)
  const dMethod = dev.method || {}
  t('dev：双标 κ≥0.80（0.94）＋裁决 5 条', dMethod.agreement_accept_none && dMethod.agreement_accept_none.kappa >= 0.8 && dMethod.adjudicated === 5)
  const excl = new Set()
  for (const i of (seed.items || [])) excl.add(norm(i.sentence))
  for (const i of items) excl.add(norm(i.sentence))
  for (const [, e] of Object.entries(phrases)) for (const s of e.senses || []) for (const ex of s.examples || []) excl.add(norm(ex.text))
  const heldP = new Set(items.map((i) => i.phrase_key))
  const { matchIndex, maxPhraseWords } = buildMatchIndex(phrases)
  const bad = []
  const seenP = new Set()
  for (const it of dItems) {
    const e = phrases[it.phrase_key]
    if (!e) { bad.push(`${it.id}: 短语不存在`); continue }
    if (excl.has(norm(it.sentence))) bad.push(`${it.id}: 与 seed/held-out/例句重叠`)
    if (heldP.has(it.phrase_key)) bad.push(`${it.id}: 复用 held-out 短语`)
    if (it.held_out !== false) bad.push(`${it.id}: held_out 非 false`)
    if (!/^gutenberg:\d+$/.test(it.source_book || '') || /:(863|5200)$/.test(it.source_book)) bad.push(`${it.id}: book`)
    if (it.expected_show === true) {
      if (seenP.has(it.phrase_key)) bad.push(`${it.id}: 短语重复（每短语至多 1 句）`)
      seenP.add(it.phrase_key)
      const ranks = new Set(e.senses.map((s) => s.rank))
      if (!Array.isArray(it.acceptable_ranks) || !it.acceptable_ranks.length) bad.push(`${it.id}: acceptable_ranks`)
      else if (it.acceptable_ranks.some((r) => !Number.isInteger(r) || !ranks.has(r))) bad.push(`${it.id}: 非法 rank`)
      if (!it.annotator_a || !it.annotator_b) bad.push(`${it.id}: 缺 annotator`)
    } else if (it.acceptable_ranks !== null) bad.push(`${it.id}: G0 acceptable_ranks 应为 null`)
  }
  t('dev：字段/短语存在/rank 合法/署名/每短语≤1/排除 seed+held-out+例句与 held-out 短语', bad.length === 0, bad.slice(0, 5).join(' | '))
  const negHit = []
  for (const it of dNeg) {
    const spans = scanParagraphText(it.sentence, matchIndex, maxPhraseWords, null)
    if (spans.some((sp) => sp.base === it.phrase_key)) negHit.push(it.id)
  }
  t('dev：40 条负例不命中目标短语', negHit.length === 0, negHit.slice(0, 5).join(','))
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
