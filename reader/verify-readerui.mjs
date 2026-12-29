/**
 * UI-02（02 阅读页）现状核对 —— 只读源码，不挂组件、不触网、不改文件。
 *
 * 把本轮要确认的三件事固化成可复跑的结论：
 *   ① UI-02 验收项（返回条／章标题／目录／Aa／进度／正文／选中浮条）各自现状；
 *   ② `npm test` / `npm run build` 的命令口径与脚本清单；
 *   ③ dict-zh 六态回归清单及其所在测试。
 * 同时钉住 book/gen/clear 调用链的路径口径（避免 UI-02 照抄线框时写死示例数据）。
 *
 * 用法：
 *   node verify-readerui.mjs            报告 + 基线校验；基线失败 exit 1
 *   node verify-readerui.mjs --strict   UI-02 缺口未闭合也 exit 1（给验收闸用）
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LOOKUP_STATES } from './src/utils/zhState.js'
import { GEN_ROUTE, clearBookAudioPath } from './src/utils/genApi.js'

const ROOT = dirname(fileURLToPath(import.meta.url))
const STRICT = process.argv.includes('--strict')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (src, re) => (re instanceof RegExp ? re.test(src) : src.includes(re))

let pass = 0
let fail = 0
const failures = []
function t(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`) }
}

const reader = read('src/views/ReaderView.vue')
const toc = read('src/components/TocSheet.vue')
const popup = read('src/components/WordPopup.vue')
const settings = read('src/components/ReadingSettings.vue')
const player = read('src/components/AudioPlayer.vue')
const app = read('src/App.vue')
const bookList = read('src/views/BookListView.vue')
const bookCard = read('src/components/BookCard.vue')
const genApi = read('src/utils/genApi.js')
const progressUtil = read('src/utils/readingProgress.js')
const zhdictTest = read('verify-zhdict.mjs')
const pkg = JSON.parse(read('package.json'))

// ═══════════════════════════════════════════════════════════════════
// ① 基线：文件、命令、调用链、六态枚举
// ═══════════════════════════════════════════════════════════════════
console.log('\n[基线 — UI-02 读取面的文件与依赖]')
for (const f of [
  'src/views/ReaderView.vue', 'src/components/TocSheet.vue', 'src/components/WordPopup.vue',
  'src/components/ReadingSettings.vue', 'src/components/AudioPlayer.vue',
  'src/views/BookListView.vue', 'src/components/BookCard.vue',
  'src/utils/genApi.js', 'src/utils/zhState.js', 'src/utils/readingProgress.js',
]) t(`存在 ${f}`, has(read(f), /.+/))

console.log('\n[命令 — npm test / npm run build]')
const chain = String(pkg.scripts?.test || '').split('&&').map(s => s.trim()).filter(Boolean)
const chainFiles = chain.map(s => s.replace(/^node\s+/, ''))
const expected = [
  'verify-core.mjs', 'verify-senses.mjs', 'verify-vueimports.mjs', 'verify-sync.mjs',
  'verify-review.mjs', 'verify-booksync.mjs', 'verify-isolation.mjs', 'verify-import.mjs', 'verify-ocrclient.mjs', 'verify-books.mjs',
  'verify-importui.mjs', 'smoke-test.mjs', 'verify-authui.mjs', 'verify-accountui.mjs',
  'verify-exportui.mjs', 'verify-reviewui.mjs', 'verify-flashcards.mjs', 'verify-quizui.mjs', 'verify-legalview.mjs',
  'verify-audio.mjs', 'verify-pagination.mjs', 'verify-genui.mjs', 'verify-generate.mjs', 'verify-hotswitch.mjs',
  'verify-feedbackui.mjs', 'verify-sw.mjs', 'verify-offline.mjs', 'verify-phrasecloud.mjs',
  'verify-phraseinit.mjs',
  'verify-phrasesep.mjs', 'verify-phrasesenses.mjs', 'verify-stats.mjs', 'verify-zhdict.mjs',
]
t('npm test 是 33 个 node 脚本的顺序链', chainFiles.length === expected.length && expected.every(f => chainFiles.includes(f)))
t('npm run build = vite build', pkg.scripts?.build === 'vite build')
t('六态测试在 npm test 链末（verify-zhdict.mjs）', chainFiles[chainFiles.length - 1] === 'verify-zhdict.mjs')

console.log('\n[book / gen / clear 调用链 — 真实数据，不写死示例]')
t('gen 状态路由 = /api/gen/book/', GEN_ROUTE === '/api/gen/book/' && genApi.includes("GEN_ROUTE = '/api/gen/book/'"))
t('clear 走音频路由（不是删书路由）', clearBookAudioPath('bk_demo') === '/api/book/bk_demo/audio' &&
  genApi.includes("clearBookAudioPath(bookId)"))
t('书架：gen 入口由 genApi 三态判定', bookList.includes('genEntryState(') && bookList.includes('function genOf(') && bookCard.includes("v-if=\"gen\""))
t('书架：clear 入口由 genApi 判定并二次确认', bookList.includes('clearEntryState(') && bookList.includes('clearAudioConfirm(') && bookList.includes('clearBookAudioRemote('))
t('书架：进度读真实 chapterIds（progressOfBook，带 chapterRoles/音频索引判正文分母）',
  bookList.includes('progressOfBook(book, loadPosition') && progressUtil.includes('chapterIds') && progressUtil.includes('effectiveRole'))
t('阅读器：真实书体内置/BYO 两路（无示例数据）', reader.includes('loadBuiltinBook()') && reader.includes('loadByoBook()') &&
  reader.includes("await loadByoBook()") && reader.includes("await loadBuiltinBook()"))
t('阅读器：章内生成面板已撤（D21-b），只留状态轮询', reader.includes('fetchGenStatus(') &&
  !/<GenAudioPanel/.test(reader) && !/import\s+GenAudioPanel/.test(reader))

console.log('\n[六态 — 枚举与回归测试]')
t('LOOKUP_STATES = idle/loading/hit/english/miss/error/offline/phrase', LOOKUP_STATES.join(',') === 'idle,loading,hit,english,miss,error,offline,phrase')
for (const marker of ['① 加载中', '② 命中', '③ 英文兜底', '④ 未收', '⑤ 网络/超时', '⑥ 离线']) {
  t(`verify-zhdict.mjs 覆盖 ${marker}`, zhdictTest.includes(marker))
}
t('WordPopup 六态分支齐全', ['loading', 'hit', 'english', 'miss', 'error', 'offline'].every(s => popup.includes(`lookupState === '${s}'`)))

// ═══════════════════════════════════════════════════════════════════
// ② UI-02 验收项现状（验收口径：任务清单 §三之二 UI-02）
// ═══════════════════════════════════════════════════════════════════
console.log('\n[UI-02 验收项现状]')
const ui = []
function item(name, status, evidence) {
  ui.push({ name, status, evidence })
  console.log(`  ${status.padEnd(7)} ${name}  — ${evidence}`)
}

const shellBack = has(app, /route\.meta\.showBack === true/) && has(app, /router\.push\(route\.meta\.parent \|\| '\/books'\)/)
const readerBack = has(reader, /to="\/books"/)
item('返回条', shellBack ? (readerBack ? 'PRESENT' : 'PARTIAL') : 'MISSING',
  shellBack
    ? '壳层按 route.meta（产品方案 v1 §2.2）：返回走 parent；阅读页自带顶栏（← 书架），不带壳返回条'
    : '未找到按 route.meta 的返回入口')

// v1 P1（产品方案 v1 §3.3）：顶栏一行 `← 书架｜章名 · 共 N 章｜目录｜⋯`；ChapterNav 退役 → TocSheet。
const titleLabel = has(reader, /class="topbar-title"/) && has(reader, /topbarTitle/)
const titleTotal = has(reader, /共 \$\{chapters\.value\.length\} 章/)
item('章标题', titleLabel && titleTotal ? 'PRESENT' : 'PARTIAL',
  titleLabel
    ? `阅读页顶栏显示章名（topbar-title）${titleTotal ? '＋「共 N 章」' : '，「共 N 章」缺'}`
    : '未找到章标题')

const tocEntry = has(reader, />目录</) && has(reader, /<TocSheet/) && has(reader, /@jump="jumpToTocChapter"/)
const tocBody = has(toc, /toc-dropdown/) && has(toc, /v-for="\(ch, i\) in tocItems"/) && has(toc, /noAudioLabel/) && has(toc, /toc-check/)
item('目录', tocEntry && tocBody ? 'PRESENT' : 'MISSING',
  'ReaderView 顶栏「目录」唯一入口 → TocSheet.vue 遮罩（章列表＋无音频标记＋当前章 ●＋进度头部）')

item('Aa', has(reader, /aa-btn/) && has(reader, /openSettings/) && settings.includes('defineProps') ? 'PRESENT' : 'MISSING',
  '顶栏「⋯」更多菜单 Aa → ReadingSettings 抽屉')

t('P1 句义判断设置（ReadingSettings）：开关＋清缓存（无预览弹窗）',
  settings.includes('句义判断') && settings.includes('phraseConsentEnabled') &&
  settings.includes('清除已保存的句义判断记录') &&
  !settings.includes('发送本句帮助判断本句义？'))
t('点词组自动后台判断（ReaderView）：无首次预览框；PHRASE_CLOUD_AUTO_ENABLED=true；★ 仅供参考',
  !reader.includes('发送本句帮助判断本句义？') && !reader.includes('phraseCloudPrompt') &&
  /const PHRASE_CLOUD_AUTO_ENABLED = true/.test(reader) &&
  reader.includes('void runPhraseCloud(payload)') &&
  reader.includes('async function runPhraseCloud') &&
  reader.includes('PHRASE_CONSENT_UI_READY = true') &&
  popup.includes('（仅供参考）') && popup.includes('，仅供参考') &&
  popup.includes('正在确定本句义') && popup.includes('cloudLoading') &&
  /const showReferenceNote = computed\(\(\) => resolution\.value\.cloudSource !== 'corrected'\)/.test(popup))

// B＋C：顶栏一行＋「更多」菜单；单章不显示整本播放（2026-12-12）
t('顶栏更多：单章不显示整本播放（audioQueueSize > 1 才出）',
  has(reader, /audioQueueSize > 1/) && has(reader, /播放整本（/))
t('顶栏更多：菜单 a11y（aria-haspopup/expanded、role=menu/menuitem、Esc）',
  has(reader, /aria-haspopup="menu"/) && has(reader, /aria-expanded="moreOpen/) &&
  has(reader, /role="menu"/) && has(reader, /role="menuitem"/) && has(reader, /keydown\.esc/))
t('顶栏更多：外点关闭（backdrop → closeMore）',
  has(reader, /topbar-menu-backdrop/) && has(reader, /@click="closeMore"/))

// 进度并入目录遮罩头部（§3.3）：不再单画进度行
const readerProgress = has(toc, /全书已读 \{\{ bookProgress \}\}%/) &&
  has(toc, /第 \{\{ currentIndex \+ 1 \}\} \/ \{\{ total \}\} 章/) &&
  has(reader, /:book-progress="bookProgress"/) && !has(reader, /progress-row/)
const progressUsedInReader = has(reader, /progressOfBook/)
item('进度', readerProgress ? 'PRESENT' : (progressUsedInReader ? 'PARTIAL' : 'MISSING'),
  readerProgress
    ? '进度并入 TocSheet 头部（全书已读 % · 第 i / M 章），阅读页不再单画进度行'
    : `TocSheet 头部进度未接上；ReaderView ${progressUsedInReader ? '已引用 progressOfBook' : '未引用'}`)

// 阅读器 v2 P0（方案台账 §8.5.1 / §8.4.1）：前置后置不进目录、不播放、不给生成轮询
t('目录只列正文章节（effectiveRole 过滤 + 目录下标映射回全章表）',
  reader.includes('effectiveRole(ch, audioIndex.value) === \'body\'') &&
  reader.includes(':toc-items="tocItems"') && reader.includes(':current-index="tocCurrentIndex"') &&
  reader.includes('function jumpToTocChapter'))
t('chapterSpeech 标题由 shouldReadTitle 统一判定（与 planChapter/probe 同源）',
  reader.includes("from '../utils/chapterTitle.js'") && reader.includes('shouldReadTitle(currentChapter.value)'))
t('前置/后置：播放器 hasAudio 与 noAudioReason 均带 chapter（effectiveRole 唯一口径）',
  reader.includes('noAudioReason(audioIndex.value, currentChapter.value?.id, currentChapter.value)') &&
  reader.includes('chapterHasAudio(audioIndex.value, currentChapter.value?.id, currentChapter.value)'))
t('前置/后置：音频队列、生成轮询、点播都按 chapter 角色拦',
  reader.includes('chapterHasAudio(audioIndex.value, item.chapterId, item.chapter)') &&
  reader.includes("effectiveRole(currentChapter.value, audioIndex.value) !== 'body'") &&
  reader.includes('if (!currentChapterHasAudio.value) return'))
t('播放器：前后置章不给播放、也不给浏览器朗读兜底',
  player.includes('ttsFallbackBlocked') && player.includes('isNonBodyReason(props.noAudioReason)') &&
  player.includes('&& !ttsFallbackBlocked') && player.includes(':disabled="ttsFallbackBlocked"'))
t('生成入口只列正文章节（GenerateAudioView 用 effectiveRole 过滤）', (() => {
  const genView = read('src/views/GenerateAudioView.vue')
  return genView.includes("import { effectiveRole } from '../utils/audioIndex.js'") &&
    genView.includes("effectiveRole(ch, roleIndex.value) === 'body'")
})())

t('章节切换：只剩正文末一处（← 上一章／下一章 →）', has(reader, /class="chapter-switch"/) &&
  has(reader, /← 上一章/) && has(reader, />下一章 →</) && !has(reader, /ChapterNav/))

item('正文', has(reader, /class="chapter-content"/) && has(reader, /v-for="para in currentChapter\.paragraphs"/) &&
  (has(reader, /class="word"/) || reader.includes("'word'")) && has(reader, /paraPhraseSpans/) ? 'PRESENT' : 'MISSING',
  '正文段落＋词级 span＋词组高亮＋图片模式（isImageBook）')

const noteBar = has(reader, /class="note-bar"/)
const barHasLookup = /note-bar[\s\S]{0,1200}查词/.test(reader)
const barHasSpeak = /note-bar[\s\S]{0,1200}朗读/.test(reader)
item('选中浮条', noteBar && barHasLookup && barHasSpeak ? 'PRESENT' : (noteBar ? 'PARTIAL' : 'MISSING'),
  noteBar
    ? `有 note-bar（划线四色＋＋笔记）；设计写「查词／笔记／朗读」，当前查词走点词开 WordPopup，浮条${barHasLookup ? '' : '无查词'}${barHasSpeak ? '' : '、无朗读'}`
    : '未找到选中浮条')

// 线框不可照抄四处：全局迷你播放器已裁、Public Books 已隐藏、E2 条件条不实现、示例数据不写死
console.log('\n[线框禁抄项 — 只核对代码没有被重新引入]')
t('全局迷你播放器未引入（底部是 N5 阅读器音频条）', !reader.includes('GlobalMiniPlayer') && player.includes('class="audio-player"'))
t('Public Books 未重新出现在阅读页', !reader.includes('Public Books'))
t('阅读页没有复习/测验条件条', !/Flashcards|QuizView|flashcards|quiz/.test(reader))

// ═══════════════════════════════════════════════════════════════════
// ③ 结论汇总
// ═══════════════════════════════════════════════════════════════════
const gaps = ui.filter(x => x.status !== 'PRESENT')
console.log('\n[UI-02 待补结论]')
if (!gaps.length) {
  console.log('  UI-02 验收项已全部具备（仍需真机读一章并回归六态）。')
} else {
  for (const g of gaps) console.log(`  - ${g.name}（${g.status}）：${g.evidence}`)
}

console.log('\n[六态回归清单 — 真机读一章后逐态点词]')
for (const [i, s] of [
  ['① 加载', "lookupState='loading'：弹窗「查词中…」"],
  ['② 命中', "lookupState='hit'：中文释义（B9 中文优先于英文缓存）"],
  ['③ 英文兜底', "lookupState='english'：回落到英文词典条目"],
  ['④ 未收', "lookupState='miss'：按 miss_dict／miss_empty 分文案，可点「在线查词」"],
  ['⑤ 错误', "lookupState='error'：网络/限额文案＋「在线查词」"],
  ['⑥ 离线', "lookupState='offline'：分片未到本机文案，不置「在线查词」"],
].entries()) console.log(`  ${s[0]}  ${s[1]}`)

// —— G5-A4 top500 生成器口径（只读源码；本单只提交生成器，不提交 500 条生成物）——
{
  const fsMod = await import('node:fs')
  const genFile = new URL('../generator/build_a4_top500.py', import.meta.url)
  const genExists = fsMod.existsSync(genFile)
  if (!genExists) {
    fail++
    failures.push('G5-A4 top500 生成器缺失：generator/build_a4_top500.py')
  } else {
    const genSrc = fsMod.readFileSync(genFile, 'utf8')
    const a4Checks = [
      ['top_n=500 口径', /top_n\D{0,6}500/],
      ['a4_top500 输出路径', /a4_top500/],
    ]
    for (const [name, re] of a4Checks) {
      if (!re.test(genSrc)) {
        fail++
        failures.push(`G5-A4 ${name} 未在生成器中体现`)
      }
    }
  }
  console.log(`\n[G5-A4] top500 生成器：${genExists ? '存在' : '缺失'}（本单只提交生成器，不提交 500 条生成物）`)
}

console.log(`\n[结果] 基线 ${pass} 通过 / ${fail} 失败；UI-02 缺口 ${gaps.length} 项。`)
if (fail) {
  console.log('基线失败：' + failures.join('；'))
  process.exit(1)
}
if (STRICT && gaps.length) process.exit(1)
process.exit(0)
