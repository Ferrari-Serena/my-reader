/**
 * 细案 v3 §5.4／§5.5 词组显示门（verify-phrasesenses）：数据 schema、闸 A/B 旗标、
 * 三分支弹窗模型、折叠区谓词、熟词僻义门、UI 源码用词。不依赖浏览器、不触网。
 * 运行目录：reader/。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  buildPopupModel,
  DEFAULT_DISPLAY_FLAGS,
  gateCurrentSense,
  shownSenses,
  foldModel,
  highlightPhrase,
  cloudNoteVisible,
  fallbackLineFor,
  missingSenseHint,
  PHRASE_FAIL_OFFLINE,
  PHRASE_FAIL_UNAVAILABLE,
  PHRASE_FAIL_RATE_LIMITED,
  PHRASE_FAIL_ABSTAIN,
  PHRASE_FAIL_INSUFFICIENT,
  PHRASE_FAIL_PARSE,
  PHRASE_MISSING_SENSE_HINT,
  senseSourceAllowed,
  PHRASE_ASSET_GATE_B_PASSED,
  PHRASE_EXISTING_SENSES_APPROVED,
  PHRASE_WORDNET_ATTRIBUTION_READY,
  PHRASE_FALLBACK_LINE,
  PHRASE_FOLD_TITLE,
  PHRASE_FOLD_PATTERN_LABEL,
  PHRASE_FOLD_EXAMPLES_LABEL,
  PHRASE_FOLD_EXPAND,
  PHRASE_FOLD_COLLAPSE,
} from './src/utils/phraseDisplay.js'
import { separablePatternFor, buildMatchIndex, resolvePhraseSense } from './src/utils/phraseSolve.js'
import { cloudNeeded } from './src/utils/phraseCloud.js'
import { GUTENBERG_BOOKS, gutenbergAttribution } from './src/utils/gutenbergAttribution.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(__dirname, rel), 'utf8')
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

// ═══ 1. 数据 schema ═══
console.log('\n[phrases.json schema]')
const entries = Object.entries(phrases)
const withSenses = entries.filter(([, e]) => Array.isArray(e.senses) && e.senses.length)
const vp = entries.filter(([, e]) => e.verb && e.particle)
let senseCount = 0
const bad = []
for (const [base, e] of withSenses) {
  const ranks = new Set()
  for (const s of e.senses) {
    senseCount++
    if (typeof s.id !== 'string' || !s.id.trim()) bad.push(`${base}#${s.rank}: id`)
    if (!Number.isInteger(s.rank) || ranks.has(s.rank)) bad.push(`${base}#${s.rank}: rank 非整数或重复`)
    ranks.add(s.rank)
    if (typeof s.zh !== 'string' || !s.zh.trim()) bad.push(`${base}#${s.rank}: zh`)
    if (typeof s.pattern !== 'string') bad.push(`${base}#${s.rank}: pattern 类型`)
    if (s.examples !== undefined && !Array.isArray(s.examples)) bad.push(`${base}#${s.rank}: examples 类型`)
    if (typeof s.src !== 'string') bad.push(`${base}#${s.rank}: src 缺失`)
  }
}
t('词组总数 3,297', entries.length === 3297, `实得 ${entries.length}`)
t('verb+particle 398 条', vp.length === 398, `实得 ${vp.length}`)
t('带 senses 3,297 条（320 既有＋2,977 新）', withSenses.length === 3297, `实得 ${withSenses.length}`)
t('义项总数 5,047（870 既有＋4,177 新）', senseCount === 5047, `实得 ${senseCount}`)
t('senses 必填 id/rank/zh、rank 唯一、pattern/examples 类型正确', bad.length === 0, bad.slice(0, 5).join(' | '))
{
  const wn = entries.flatMap(([, e]) => e.senses || []).filter(s => s.src === 'wn').length
  const drafted = entries.flatMap(([, e]) => e.senses || []).filter(s => s.src === 'drafted').length
  const ecdict = entries.flatMap(([, e]) => e.senses || []).filter(s => s.src === 'ecdict').length
  const legacy = entries.flatMap(([, e]) => e.senses || []).filter(s => s.src === 'legacy').length
  const withEx = entries.flatMap(([, e]) => e.senses || []).filter(s => Array.isArray(s.examples) && s.examples.length).length
  const restricted = entries.flatMap(([, e]) => e.senses || [])
    .flatMap(s => s.examples || [])
    .filter(ex => /^gutenberg:(863|5200)$/.test(ex.src || '')).length
  t('来源分布：wn 701／drafted 169／ecdict 4,086／legacy 91',
    wn === 701 && drafted === 169 && ecdict === 4086 && legacy === 91,
    `wn=${wn} drafted=${drafted} ecdict=${ecdict} legacy=${legacy}`)
  t('非空 examples 614 个义项（原 637 − 863/5200 受限 23）', withEx === 614, `实得 ${withEx}`)
  t('PG 863／5200 受限例句已停用（0 条）', restricted === 0, `实得 ${restricted}`)
  const allEx = entries.flatMap(([, e]) => e.senses || []).flatMap(s => s.examples || [])
  const missingAttr = allEx.filter(ex => !gutenbergAttribution(ex.src)).map(ex => ex.src || '(无 src)')
  t('每条例句都能解析出署名「《书名》· 作者」', allEx.length === 614 && missingAttr.length === 0,
    `例句 ${allEx.length} 条，缺署名 ${missingAttr.length} 条（${missingAttr.slice(0, 3).join(' | ')}）`)
  t('署名表 41 个 PG id（不收录受限 863／5200）',
    Object.keys(GUTENBERG_BOOKS).length === 41 && !('863' in GUTENBERG_BOOKS) && !('5200' in GUTENBERG_BOOKS))
  t('署名逐字样例：《Treasure Island》· Robert Louis Stevenson',
    gutenbergAttribution('gutenberg:120') === '《Treasure Island》 · Robert Louis Stevenson')
}

// ═══ 2. 出厂旗标与 enabled 默认关 ═══
console.log('\n[闸 A/B 出厂默认]')
t('闸 B 放行旗标 true（2026-12-25 例句署名已补）', PHRASE_ASSET_GATE_B_PASSED === true)
t('既有 senses 放行旗标 true（LG 复核通过 2026-12-25）', PHRASE_EXISTING_SENSES_APPROVED === true)
t('WordNet 署名声明旗标 true（legalDocs §七 已落）', PHRASE_WORDNET_ATTRIBUTION_READY === true)
t('398 条可分离 pattern 出厂 enabled=false', vp.every(([, e]) => separablePatternFor(e).enabled === false))
t('buildMatchIndex 出厂 separableIndex 为空', buildMatchIndex(phrases).separableIndex.size === 0)

// ═══ 3. 显示门（gateCurrentSense / shownSenses） ═══
console.log('\n[显示门]')
const SENSES = [
  { id: 'x#1', rank: 1, zh: '查阅', src: 'wn', pattern: 'look up + 词', examples: [{ text: 'Look it up.' }] },
  { id: 'x#2', rank: 2, zh: '抬头看', src: 'drafted', pattern: 'look up', examples: [] },
]
const OPEN = { wordnetAttributionReady: true, existingSensesApproved: true }
const CLOSED = { wordnetAttributionReady: false, existingSensesApproved: false }
const WN_ONLY = { wordnetAttributionReady: true, existingSensesApproved: false }
t('未放行：任何义项都不显示（shownSenses=[]）', shownSenses(SENSES, CLOSED).length === 0)
t('仅 wn 署名声明：只显示 wn，drafted 仍隐藏',
  shownSenses(SENSES, WN_ONLY).length === 1 && shownSenses(SENSES, WN_ONLY)[0].rank === 1)
t('source 规则：wn 看署名旗标、drafted 看既有放行旗标',
  senseSourceAllowed(SENSES[0], { wordnetAttributionReady: true, existingSensesApproved: false }) === true &&
  senseSourceAllowed(SENSES[0], { wordnetAttributionReady: false, existingSensesApproved: true }) === false &&
  senseSourceAllowed(SENSES[1], { wordnetAttributionReady: false, existingSensesApproved: true }) === true &&
  senseSourceAllowed(SENSES[1], { wordnetAttributionReady: true, existingSensesApproved: false }) === false)
t('annotated 显示本句义', gateCurrentSense({ state: 'annotated', rank: 1, hits: [] }, SENSES, WN_ONLY)?.rank === 1)
t('unique 显示本句义', gateCurrentSense({ state: 'unique', rank: 1, hits: [] }, SENSES, WN_ONLY)?.rank === 1)
for (const state of ['fallback', 'multi', 'zero']) {
  t(`${state} 不显示本句义`, gateCurrentSense({ state, rank: 1, hits: [] }, SENSES, OPEN) === null)
}
t('cloudCalibrated 默认 true（★ 照常显示，弹窗标「仅供参考」）',
  DEFAULT_DISPLAY_FLAGS.cloudCalibrated === true)
t('云端模型/缓存/旧版判定默认显示本句义（★ 仅供参考）',
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'model' }, SENSES, OPEN)?.rank === 1 &&
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'cache' }, SENSES, OPEN)?.rank === 1 &&
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'legacy' }, SENSES, OPEN)?.rank === 1 &&
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud' }, SENSES, OPEN)?.rank === 1)
t('用户本机纠正（cloudSource=corrected）显示本句义，不受 cloudCalibrated 影响',
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'corrected' }, SENSES, OPEN)?.rank === 1 &&
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'corrected' }, SENSES, { ...OPEN, cloudCalibrated: false })?.rank === 1)
t('cloudCalibrated=false 时云端模型判定不显示本句义（开关仍有效）',
  gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'model' }, SENSES, { ...OPEN, cloudCalibrated: false }) === null)
t('显示门也服从闸 B（drafted rank 门不过）',
  gateCurrentSense({ state: 'unique', rank: 2, hits: [] }, SENSES, WN_ONLY) === null)

// ═══ 4. 三分支弹窗模型 ═══
console.log('\n[三分支 · 逐字文案]')
t('回落句逐字', PHRASE_FALLBACK_LINE === '本句义暂未确定，以下为词典释义。')
{
  const noSenses = buildPopupModel({ phrase: 'look up', defs: ['查阅', '好转'] })
  t('无 senses → 仅 词组义＋defs（mode=defs，无回落句）',
    noSenses.mode === 'defs' && noSenses.senses.length === 0 && noSenses.fallbackLine === '' &&
    noSenses.currentSense === null && noSenses.fold.available === false)
}
{
  const hidden = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'unique', rank: 1, hits: [] },
  }, CLOSED)
  t('有 senses 但闸 B 全挡 → 回落 词组义＋defs（不显示本句义/词典义列表）',
    hidden.mode === 'defs' && hidden.currentSense === null && hidden.fallbackLine === '' && hidden.senses.length === 0)
  const wnOpen = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'unique', rank: 1, hits: [] },
  }, WN_ONLY)
  t('gate 过：本句义＝选中义，无回落句，词典义只列可见义项',
    wnOpen.mode === 'senses' && wnOpen.currentSense?.rank === 1 && wnOpen.fallbackLine === '' &&
    wnOpen.senses.length === 1 && wnOpen.senses[0].rank === 1)
  for (const state of ['multi', 'zero', 'fallback']) {
    const fb = buildPopupModel({
      phrase: 'look up', defs: ['查阅'], senses: SENSES,
      resolution: { state, rank: null, hits: [] },
    }, OPEN)
    t(`gate 不过（${state}）→ 顶部回落句＋词典义列表`,
      fb.mode === 'senses' && fb.currentSense === null && fb.fallbackLine === PHRASE_FALLBACK_LINE &&
      fb.senses.length === 2)
  }
  const cloudM = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'model' },
  }, OPEN)
  t('cloud 模型判定 → 显示本句义（★ 仅供参考）',
    cloudM.currentSense?.rank === 1 && cloudM.fallbackLine === '' && cloudM.senses.length === 2)
  const correctedM = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'corrected' },
  }, OPEN)
  t('本机纠正（cloudSource=corrected）→ 显示本句义', correctedM.currentSense?.rank === 1)
  const cloudOff = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'model' },
  }, { ...OPEN, cloudCalibrated: false })
  t('cloudCalibrated=false → 回落句（不显示本句义）',
    cloudOff.currentSense === null && cloudOff.fallbackLine === PHRASE_FALLBACK_LINE && cloudOff.senses.length === 2)
}

// ═══ 5. 折叠区（闸 B） ═══
console.log('\n[搭配与例句折叠区]')
t('逐字：标题/标签/展开收起',
  PHRASE_FOLD_TITLE === '搭配与例句' && PHRASE_FOLD_PATTERN_LABEL === '常见搭配' &&
  PHRASE_FOLD_EXAMPLES_LABEL === '例句' && PHRASE_FOLD_EXPAND === '展开' && PHRASE_FOLD_COLLAPSE === '收起')
{
  t('闸 B 未放行：即使有 pattern/examples 也不渲染',
    foldModel(SENSES[0], SENSES, { assetGateBPassed: false }).available === false &&
    foldModel(SENSES[0], SENSES, { wordnetAttributionReady: true, assetGateBPassed: false }).available === false)
  t('闸 B 放行且有数据：可渲染（pattern＋examples）',
    foldModel(SENSES[0], SENSES, { assetGateBPassed: true }).available === true &&
    foldModel(SENSES[0], SENSES, { assetGateBPassed: true }).pattern === 'look up + 词' &&
    foldModel(SENSES[0], SENSES, { assetGateBPassed: true }).examples.length === 1)
  {
    const withGut = [{ rank: 1, zh: 'x', src: 'wn', pattern: '', examples: [{ src: 'gutenberg:120', text: 'Treasure Island line.' }] }]
    const fm = foldModel(withGut[0], withGut, { assetGateBPassed: true })
    t('折叠区例句对象带 text＋attribution（书名＋作者）',
      fm.examples.length === 1 && fm.examples[0].text === 'Treasure Island line.' &&
      fm.examples[0].attribution === '《Treasure Island》 · Robert Louis Stevenson')
    const noSrc = [{ rank: 1, zh: 'x', src: 'wn', pattern: '', examples: [{ text: 'No source.' }] }]
    t('无 src 例句 attribution 为空串（不伪造署名）',
      foldModel(noSrc[0], noSrc, { assetGateBPassed: true }).examples[0].attribution === '')
  }
  {
    const p1 = highlightPhrase('He put on his fur coat and hat.', 'put on', ['puts on', 'putting on'])
    t('例句内词组高亮：主形命中（put on）＋片段拼回原文',
      p1.filter(s => s.hit).map(s => s.text).join('|') === 'put on' &&
      p1.map(s => s.text).join('') === 'He put on his fur coat and hat.')
    const p2 = highlightPhrase('They’re putting on a summer play.', 'put on', ['puts on', 'putting on'])
    t('例句内词组高亮：词形命中（putting on）',
      p2.filter(s => s.hit).map(s => s.text).join('|') === 'putting on')
    const sep = highlightPhrase('“Hand it over here,” said the Dodo.', 'hand over', ['handed over', 'handing over', 'hands over'])
    t('可分离词组高亮：动词与小品词分别命中',
      sep.filter(s => s.hit).map(s => s.text).join('|') === 'Hand|over')
    const noStray = highlightPhrase('windows looking on the court on the first floor', 'look on', ['looked on', 'looking on', 'looks on'])
    t('分离兜底不与连续命中重叠（无错标）',
      noStray.filter(s => s.hit).map(s => s.text).join('|') === 'looking on')
    let exAll = 0, exMiss = 0, exBadJoin = 0
    for (const [base, e] of entries) {
      if (!Array.isArray(e.senses) || !e.senses.length) continue
      for (const s of e.senses) for (const ex of (s.examples || [])) {
        exAll++
        const segs = highlightPhrase(ex.text, base, e.forms || [])
        if (!segs.some(x => x.hit)) exMiss++
        if (segs.map(x => x.text).join('') !== ex.text) exBadJoin++
      }
    }
    t('全量 614 条例句词组高亮覆盖（0 漏、片段拼回原文）',
      exAll === 614 && exMiss === 0 && exBadJoin === 0, `共 ${exAll}；漏 ${exMiss}；坏 ${exBadJoin}`)
    const pm = buildPopupModel({
      phrase: 'look up', forms: ['looked up', 'looking up'], defs: ['查阅'],
      senses: [{ rank: 1, zh: '查阅', src: 'wn', pattern: '', examples: [{ text: 'Look it up.' }] }],
    }, { wordnetAttributionReady: true, assetGateBPassed: true })
    t('buildPopupModel 把 phrase/forms 传入折叠区高亮（look it up → Look|up）',
      pm.fold.examples[0].segments.filter(s => s.hit).map(s => s.text).join('|') === 'Look|up')
  }
  const empty = [{ rank: 1, zh: '空', src: 'wn', pattern: '', examples: [] }]
  t('闸 B 放行但无 pattern/examples：整块不渲染', foldModel(empty[0], empty, { assetGateBPassed: true }).available === false)
  const noSense = [{ rank: 1, zh: '无', src: 'wn', pattern: '', examples: [{ text: 'Ex one.' }] }]
  t('只有 examples 也可渲染', foldModel(noSense[0], noSense, { assetGateBPassed: true }).available === true)
  const gateOpen = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses: SENSES,
    resolution: { state: 'unique', rank: 1, hits: [] },
  }, { wordnetAttributionReady: true, assetGateBPassed: true })
  t('默认折叠：模型只给数据，foldOpen 初值 false 由组件持有',
    gateOpen.fold.available === true && /const foldOpen = ref\(false\)/.test(read('src/components/WordPopup.vue')))
}

// ═══ 6. 熟词僻义统一显示（2026-12-28 Ferrari 裁：与义项列表同一逻辑） ═══
console.log('\n[熟词僻义统一显示]')
{
  const display = read('src/utils/phraseDisplay.js')
  const senses = [
    { id: 'x#1', rank: 1, zh: '查阅', src: 'wn' },
    { id: 'x#2', rank: 2, zh: '抬头看', src: 'wn' },
  ]
  const m = buildPopupModel({
    phrase: 'look up', defs: ['查阅'], senses,
    resolution: { state: 'unique', rank: 2, hits: [] },
  }, { wordnetAttributionReady: true, existingSensesApproved: true })
  t('全部义项按 rank 列出', m.senses.length === 2 && m.senses[0].rank === 1 && m.senses[1].rank === 2)
  t('本句义＝选中义（UI 由 ★ 标出）', m.currentSense?.rank === 2)
  t('不再有熟词僻义单独字段/函数/旗标',
    !('rareLabel' in m) &&
    !/export\s+function\s+rareSenseLabel/.test(display) &&
    !/export\s+const\s+PHRASE_RARE/.test(display) &&
    !/rareSenseVerified\s*:/.test(display))
}

// ═══ 7. UI 源码边界 ═══
console.log('\n[UI 源码]')
{
  const popup = read('src/components/WordPopup.vue')
  const display = read('src/utils/phraseDisplay.js')
  const solve = read('src/utils/phraseSolve.js')
  const rv = read('src/views/ReaderView.vue')
  t('WordPopup／phraseDisplay／phraseSolve 不含「精准」', ![popup, display, solve].some(s => s.includes('精准')))
  t('WordPopup 不显示「来源待核」「判断中」占位', !popup.includes('来源待核') && !popup.includes('判断中'))
  t('WordPopup 三分支模板：hasSenses → hasSimpleDefs → v-else 顺序保留',
    popup.indexOf('v-if="hasSenses"') > 0 &&
    popup.indexOf('v-else-if="hasSimpleDefs"') > popup.indexOf('v-if="hasSenses"') &&
    popup.indexOf('<template v-else>') > popup.indexOf('v-else-if="hasSimpleDefs"'))
  t('WordPopup 走 buildPopupModel，不再接受 cloud 为本地显示门',
    popup.includes('buildPopupModel(props.phraseInfo)') && !/\['unique', 'annotated', 'cloud'\]/.test(popup))
  t('WordPopup 使用回落句／折叠区／词典义列表＋★标本句义（无熟词僻义单独标签）',
    popup.includes('{{ fallbackLine }}') && popup.includes('v-if="fold.available"') &&
    popup.includes('isCurrentSense(s)') && popup.includes('sense-star') &&
    popup.includes('★ ＝ 本句用的这条') && !popup.includes('rareLabel') && !popup.includes('sense-rare'))
  t('WordPopup 折叠区例句渲染署名＋词组高亮 segments',
    popup.includes('{{ ex.attribution }}') && popup.includes('class="fold-attr"') &&
    popup.includes('seg.hit') && popup.includes('ex-phrase') && popup.includes('{{ seg.text }}') &&
    popup.includes('--phrase-bg'))
  t('ReaderView 不透传 parts 入云端载荷（parts 仅本地）',
    !/resolveCloudSense\(\{[^}]*parts/.test(rv) && !/payload[^\n]*parts/.test(rv))
  t('「本句将用于模型释义」只在真实走模型时显示（缓存命中不显示）',
    cloudNoteVisible({ cloudStatus: 'loading' }) === true &&
    cloudNoteVisible({ cloudStatus: 'uncertain' }) === true &&
    cloudNoteVisible({ cloudStatus: 'cloud', cloudSource: 'model' }) === true &&
    cloudNoteVisible({ cloudStatus: 'cloud', cloudSource: 'cache' }) === false &&
    cloudNoteVisible({ cloudStatus: 'cloud', cloudSource: 'corrected' }) === false &&
    cloudNoteVisible({ cloudStatus: 'offline' }) === false &&
    cloudNoteVisible({ cloudStatus: 'rate_limited' }) === false &&
    popup.includes('cloudNoteVisible(resolution.value)'))
  t('WordPopup 显示「正在确定本句义…」加载提示（显示门不过且 cloudStatus=loading）',
    popup.includes('正在确定本句义') && popup.includes('cloudLoading') &&
    /v-else-if="cloudLoading"/.test(popup) &&
    /const cloudLoading = computed\(\(\) => resolution\.value\.cloudStatus === 'loading'\)/.test(popup))
  t('★ 旁标「仅供参考」：本句义标题＋★ 行都有；corrected 情形不标',
    popup.includes('本句义<span v-if="showReferenceNote">（仅供参考）</span>') &&
    popup.includes('（★ ＝ 本句用的这条<template v-if="showReferenceNote">，仅供参考</template>）') &&
    /const showReferenceNote = computed\(\(\) => resolution\.value\.cloudSource !== 'corrected'\)/.test(popup))
  t('ReaderView 开启自动云端调用（PHRASE_CLOUD_AUTO_ENABLED=true；runPhraseCloud 保留）',
    /const PHRASE_CLOUD_AUTO_ENABLED = true/.test(rv) && rv.includes('async function runPhraseCloud'))
}

// ═══ 7.5 Wave 2：失败态文案分流／缺义弱提示／纠正入口（2026-12-25） ═══
console.log('\n[Wave 2 失败态文案／缺义提示／纠正]')
{
  const popup = read('src/components/WordPopup.vue')
  t('失败态逐字文案',
    PHRASE_FAIL_OFFLINE === '网络已断开，无法获取本句义。以下为词典释义。' &&
    PHRASE_FAIL_UNAVAILABLE === '服务暂时不可用，请稍后再试。以下为词典释义。' &&
    PHRASE_FAIL_RATE_LIMITED === '操作过于频繁，请稍后再试。以下为词典释义。' &&
    PHRASE_FAIL_ABSTAIN === '模型无法可靠判断本句义。以下为词典释义。' &&
    PHRASE_FAIL_INSUFFICIENT === '句子信息不足，无法确定本句义。以下为词典释义。' &&
    PHRASE_FAIL_PARSE === '暂时无法判断本句义。以下为词典释义。')
  t('fallbackLineFor 分流各失败态',
    fallbackLineFor({ cloudStatus: 'offline' }) === PHRASE_FAIL_OFFLINE &&
    fallbackLineFor({ cloudStatus: 'unavailable' }) === PHRASE_FAIL_UNAVAILABLE &&
    fallbackLineFor({ cloudStatus: 'rate_limited' }) === PHRASE_FAIL_RATE_LIMITED &&
    fallbackLineFor({ cloudStatus: 'uncertain', cloudReason: '' }) === PHRASE_FAIL_ABSTAIN &&
    fallbackLineFor({ cloudStatus: 'uncertain', cloudReason: 'insufficient_context' }) === PHRASE_FAIL_INSUFFICIENT &&
    fallbackLineFor({ cloudStatus: 'uncertain', cloudReason: 'parse_fail' }) === PHRASE_FAIL_PARSE &&
    fallbackLineFor({ cloudStatus: 'loading' }) === PHRASE_FALLBACK_LINE &&
    fallbackLineFor(null) === PHRASE_FALLBACK_LINE)
  t('buildPopupModel 用失败态文案（门不过时）',
    (() => {
      const m = buildPopupModel({
        phrase: 'look up', defs: ['查阅'], senses: SENSES,
        resolution: { state: 'zero', rank: null, hits: [], cloudStatus: 'offline' },
      }, OPEN)
      return m.currentSense === null && m.fallbackLine === PHRASE_FAIL_OFFLINE
    })())
  t('缺失义项弱提示文案逐字', PHRASE_MISSING_SENSE_HINT === '该短语在此句中的用法可能未收录。')
  t('missingSenseHint 只在本地 zero＋云端 uncertain 时显示',
    missingSenseHint({ state: 'zero', cloudStatus: 'uncertain' }) === true &&
    missingSenseHint({ state: 'multi', cloudStatus: 'uncertain' }) === false &&
    missingSenseHint({ state: 'zero', cloudStatus: 'offline' }) === false &&
    missingSenseHint({ state: 'zero', cloudStatus: 'loading' }) === false &&
    missingSenseHint({ state: 'zero', cloudStatus: 'cloud' }) === false)
  t('WordPopup 渲染缺义提示＋纠正入口（低频链接、列出全部义项、已纠正标记）',
    popup.includes('hintVisible') && popup.includes('{{ hintText }}') &&
    popup.includes('纠正义项') && popup.includes('correctOpen') &&
    popup.includes('pickCorrection') && popup.includes("emit('correct-sense'") &&
    popup.includes("source === 'corrected'") && popup.includes('已纠正'))
  const rv = read('src/views/ReaderView.vue')
  t('ReaderView 接纠正事件（本地优先读纠正、写本机、不发云端；按账号分区 scopedStorage）',
    rv.includes('@correct-sense="onCorrectSense"') &&
    rv.includes('scopedStorage') &&
    rv.includes('readCorrection(scopedStorage(), payload)') &&
    rv.includes('writeCorrection(scopedStorage(), payload, rank)') &&
    rv.includes("correctedRank === null &&") &&
    rv.includes("cloudSource === 'corrected'"))
}

// ═══ 8. 2,977 新 senses（PD-34 · 2026-12-28 · defs 拆分） ═══
console.log('\n[2,977 新 senses（defs 拆分 · src ecdict/legacy）]')
{
  const isNew = (e) => Array.isArray(e.senses) && e.senses.length > 0 &&
    e.senses.every(s => s.src === 'ecdict' || s.src === 'legacy')
  const newEntries = entries.filter(([, e]) => isNew(e))
  t('2,977 条原无 senses 条目已全部补齐（3,297 = 320 既有＋2,977 新）',
    newEntries.length === 2977 && withSenses.length === 3297, `实得 ${newEntries.length}`)
  const badNew = []
  let single = 0
  let multi = 0
  for (const [base, e] of newEntries) {
    if (e.senses.length === 1) single++
    else multi++
    const rankSeen = new Set()
    const idSeen = new Set()
    for (const s of e.senses) {
      if (!Number.isInteger(s.rank) || rankSeen.has(s.rank)) badNew.push(`${base}: rank`)
      rankSeen.add(s.rank)
      if (typeof s.id !== 'string' || !s.id.startsWith(`${base}#defs-`) || idSeen.has(s.id)) badNew.push(`${base}: id`)
      idSeen.add(s.id)
      if (typeof s.zh !== 'string' || !s.zh.trim()) badNew.push(`${base}: zh`)
      if (typeof s.cue !== 'string') badNew.push(`${base}: cue 类型`)
      if (s.reviewed !== false) badNew.push(`${base}: reviewed 应为 false`)
      if (Array.isArray(s.examples) && s.examples.length) badNew.push(`${base}: 新 senses 不带例句`)
    }
    if (e.senses.length === 1) {
      if (!e.senses[0].cue) badNew.push(`${base}: 单义项缺 cue`)
      else {
        try {
          new RegExp(e.senses[0].cue, 'i')
        } catch {
          badNew.push(`${base}: cue 不可编译`)
        }
      }
      if (e.senses[0].cue_kind !== 'literal') badNew.push(`${base}: 单义项 cue_kind 应为 literal`)
    } else if (e.senses.some(s => s.cue)) {
      badNew.push(`${base}: 多义项不该带 cue`)
    } else if (e.senses.some(s => s.cue_kind)) {
      badNew.push(`${base}: 多义项不该带 cue_kind`)
    }
  }
  t('新 senses 形状：rank 连续唯一／id 稳定／zh 非空／单义项 cue 可编译＋cue_kind=literal、多义项无 cue',
    badNew.length === 0, badNew.slice(0, 5).join(' | '))
  t('单义项 2,150／多义项 827', single === 2150 && multi === 827, `单 ${single} 多 ${multi}`)
  const singleEntry = phrases['face up to']
  const multiEntry = phrases['fall behind']
  const r1 = resolvePhraseSense(singleEntry, 'She had to face up to the truth.')
  const r2 = resolvePhraseSense(multiEntry, 'They fall behind in school.')
  t('单义项新条目（literal cue）本地 L1 → literal 且 rank=null（不再直接判 unique）',
    r1.state === 'literal' && r1.rank === null)
  t('多义项新条目本地 L1 → zero（交云端终判）', r2.state === 'zero')
  t('literal 不直接显示本句义；云端模型判定显示 ★（仅供参考）；本机纠正后显示',
    gateCurrentSense(r1, singleEntry.senses) === null &&
    gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'model' }, singleEntry.senses)?.rank === 1 &&
    gateCurrentSense({ state: 'cloud', rank: 1, cloudStatus: 'cloud', cloudSource: 'corrected' }, singleEntry.senses)?.rank === 1)
  t('单义项 literal → cloudNeeded=true（A′ 放松 ≥2 义项限制）',
    cloudNeeded(singleEntry.senses, r1) === true)
  t('一键下线开关：existingSensesApproved=false → 新 senses 全隐藏，回落 词组义＋defs',
    shownSenses(singleEntry.senses, { existingSensesApproved: false }).length === 0 &&
    buildPopupModel({
      phrase: 'face up to', defs: singleEntry.defs, senses: singleEntry.senses, resolution: r1,
    }, { existingSensesApproved: false }).mode === 'defs')
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
