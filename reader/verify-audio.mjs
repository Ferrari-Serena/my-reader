/**
 * 第 17 步（D17）· 块 D —— BYO 云端音频**读取侧**的验证（不依赖浏览器、不触网）
 *   utils/audioCloud.js — 路径 ＋ 就绪索引读取（fetchCloudIndex）＋ 索引／timings 口径
 * 为什么单开一个文件：这段在**主包**里（播放器每开一本书都要走一次），与 `src/generate/`
 * （懒加载、不进主包）是两侧 —— `verify-generate.mjs` 管生成侧，这里管读取侧。
 * 用法: node verify-audio.mjs
 */

import {
  AUDIO_ROUTE, INDEX_TIMEOUT_MS,
  chapterAudioPath, bookIndexPath, chapterAudioUrl, chapterTimingsUrl,
  timingsOf, mergeAudioIndex, indexUsable, fetchCloudIndex,
} from './src/utils/audioCloud.js'
import { chapterHasAudio, tocMissingAudio } from './src/utils/audioIndex.js'
import {
  AUDIO_ROUTE as WRITE_ROUTE, chapterAudioPath as writePath,
  mergeAudioIndex as writeMerge, timingsOf as writeTimings,
} from './src/generate/audioUpload.js'
import { createAudioQueue } from './src/composables/useAudioQueue.js'
import { normalizeTimings, hasSentenceTimings, sentenceAt, sentenceIndexAt } from './src/utils/timings.js'
import {
  AUTO_SAVE_INTERVAL_MS, RESUME_TAIL_GUARD_SEC, ENDED_POSITION_SEC,
  isElementPlaying, nextStateOnTimeUpdate, shouldAutoSave,
  shouldPersistOnStop, shouldPersistOnPause, shouldPersistOnHidden, isValidSeekTarget,
} from './src/utils/audioState.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

let pass = 0, fail = 0
function t(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`) }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const mkRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => { if (body === undefined) throw new Error('no body'); return body },
})
function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init = {}) => { calls.push({ url, method: init.method || 'GET' }); return handler(url, init) }
  impl.calls = calls
  return impl
}

// ═══ ① 路径与 URL ═══
console.log('\n[audioCloud — 路径与 URL]')
t('AUDIO_ROUTE = /api/book/', AUDIO_ROUTE === '/api/book/')
t('章产物路径', chapterAudioPath('bk_0011223344556677', 'ch-01.mp3') === '/api/book/bk_0011223344556677/audio/ch-01.mp3'
  && chapterAudioPath('bk_1', 'ch-01.timings.json') === '/api/book/bk_1/audio/ch-01.timings.json')
t('URL 参数被编码（bookId 里的斜杠不进路径）', chapterAudioPath('a/b', 'c.mp3') === '/api/book/a%2Fb/audio/c.mp3')
t('索引路径', bookIndexPath('bk_1') === '/api/book/bk_1/audio-index.json')
t('章音频 URL', chapterAudioUrl('bk_1', 'ch-01') === '/api/book/bk_1/audio/ch-01.mp3')
t('章 timings URL', chapterTimingsUrl('bk_1', 'ch-01') === '/api/book/bk_1/audio/ch-01.timings.json')

// 读侧路径必须与服务端路由同源 —— 任何一边改名，这里立刻红
const workerSrc = readFileSync(join(__dirname, '../worker/src/bookaudio.js'), 'utf8')
const routeMatch = /ROUTE_PREFIX = '([^']+)'/.exec(workerSrc)
t('与 worker/src/bookaudio.js 的 ROUTE_PREFIX 一致', !!routeMatch && routeMatch[1] === AUDIO_ROUTE, routeMatch ? routeMatch[1] : '(未读到)')
t('服务端也认 audio-index.json 这个名字', /INDEX_FILE = 'audio-index\.json'/.test(workerSrc))

// ═══ ② 读侧与写侧同源（防漂）═══
console.log('\n[audioCloud — 读侧与写侧同源（防漂）]')
t('AUDIO_ROUTE 同一个值', WRITE_ROUTE === AUDIO_ROUTE)
t('chapterAudioPath 是**同一个函数对象**（写侧只是再导出）', writePath === chapterAudioPath)
t('mergeAudioIndex 是同一个函数对象', writeMerge === mergeAudioIndex)
t('timingsOf 是同一个函数对象', writeTimings === timingsOf)

// ═══ ③ indexUsable ═══
console.log('\n[audioCloud — indexUsable：拿错书的清单宁缺勿错]')
t('null／数组 → 不认', indexUsable(null, 'bk_1') === false && indexUsable([1], 'bk_1') === false)
t('book 对得上 → 认', indexUsable({ book: 'bk_1', withAudio: [] }, 'bk_1') === true)
t('book 对不上 → 不认', indexUsable({ book: 'bk_2', withAudio: [] }, 'bk_1') === false)
t('没有 book 字段 → 认（老清单／手写清单）', indexUsable({ withAudio: [] }, 'bk_1') === true)

// ═══ ④ 索引与 timings 口径 ═══
console.log('\n[audioCloud — 索引合并与 timings 口径]')
t('合并进空索引', eq(mergeAudioIndex(null, 'ch-01', 'bk_1'), { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
t('读-改-写：保留别的章与 missing 原因', eq(
  mergeAudioIndex({ book: 'bk_1', withAudio: ['ch-01'], missing: { 'ch-02': 'unrecorded' } }, 'ch-03', 'bk_1'),
  { book: 'bk_1', withAudio: ['ch-01', 'ch-03'], missing: { 'ch-02': 'unrecorded' } }))
t('timingsOf 只带 duration ＋ paragraphs', eq(timingsOf({ duration: 1, offsets: { a: 0 } }), { duration: 1, paragraphs: { a: 0 } }))

// ═══ ⑤ fetchCloudIndex ═══
console.log('\n[audioCloud — fetchCloudIndex：恒不抛；401／404 都不是「错」]')
{
  const f = fakeFetch(() => mkRes(200, { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
  const r = await fetchCloudIndex('bk_1', { fetchImpl: f })
  t('200 → ok ＋ index', r.ok === true && eq(r.index, { book: 'bk_1', withAudio: ['ch-01'], missing: {} }))
  t('请求的是 audio-index.json、用 GET', f.calls.length === 1 && f.calls[0].method === 'GET' && f.calls[0].url === bookIndexPath('bk_1'))
  t('URL 里不含 code（D16）', !/code=/.test(f.calls[0].url))
}
{
  const r = await fetchCloudIndex('bk_1', { fetchImpl: fakeFetch(() => mkRes(404)) })
  t('404 → ok:false ／ status 404（还没生成过音频，正常态）', r.ok === false && r.status === 404)
}
{
  const r = await fetchCloudIndex('bk_1', { fetchImpl: fakeFetch(() => mkRes(401)) })
  t('401 → ok:false ／ status 401（未登录；静默退回浏览器朗读）', r.ok === false && r.status === 401)
}
{
  const r = await fetchCloudIndex('bk_1', { fetchImpl: fakeFetch(() => mkRes(200, undefined)) })
  t('200 但 JSON 坏 → ok:true ／ index:null（不当错误）', r.ok === true && r.index === null)
}
{
  const r = await fetchCloudIndex('bk_1', { fetchImpl: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e } })
  t('超时／abort → status 0 ／ reason timeout', r.ok === false && r.status === 0 && r.reason === 'timeout')
}
{
  const r = await fetchCloudIndex('bk_1', { fetchImpl: async () => { throw new Error('net') } })
  t('网络错 → status 0 ／ reason network', r.ok === false && r.status === 0 && r.reason === 'network')
}
{
  const f = fakeFetch(() => mkRes(200, {}))
  const r = await fetchCloudIndex('', { fetchImpl: f })
  t('空 bookId → bad-input 且一发不发', r.reason === 'bad-input' && f.calls.length === 0)
}
t('索引超时是有限正值（不是 0／Infinity）', Number.isFinite(INDEX_TIMEOUT_MS) && INDEX_TIMEOUT_MS > 0)

// ═══ ⑥ D25 —— 「清空该书音频」的读侧口径 ═══
console.log('\n[audioCloud — D25 清空音频后的读侧口径：正文仍可读、书仍在架]')
{
  const bid = 'bk_a1b2c3d4e5f60718'
  // 服务端 `DELETE /api/book/<bookId>/audio` 回写的那一份（worker/src/bookaudio.js 的 clearBookAudio）
  const cleared = { book: bid, withAudio: [], missing: {} }
  t('清空后的索引仍被认（book 对得上 → 不会当成拿错书）', indexUsable(cleared, bid) === true)
  t('正常索引：tocMissingAudio 原样返回 missing 原因', eq(tocMissingAudio({ book: bid, withAudio: ['ch-01'], missing: { 'ch-02': 'front_matter' } }), { 'ch-02': 'front_matter' }))
  t('清空后的索引：不逐章标「无音频」（与「整本没音频」的老口径一致，章表不刷屏）',
    eq(tocMissingAudio(cleared), {}))
  t('清空后的索引：单章判定「不妄断」→ 仍按有音频处理（播放器去试 mp3，失败退回浏览器朗读）',
    chapterHasAudio(cleared, 'ch-01') === true)
  t('因此正文仍可读、书仍在架（清空只删 user/<code>/<bookId>/，不碰书体与本地书架）',
    chapterHasAudio(cleared, 'ch-07') === true && tocMissingAudio(cleared)['ch-07'] === undefined)
  t('清空 ≠ 不许再生成：清空后重新生成的章就是「未生成」的章，索引从空长回来',
    eq(mergeAudioIndex(cleared, 'ch-07', bid), { book: bid, withAudio: ['ch-07'], missing: {} }))
  t('清空音频的路由族 = AUDIO_ROUTE（不是删书路由 /api/sync/book/…）',
    AUDIO_ROUTE === '/api/book/' && !AUDIO_ROUTE.includes('sync'))
  t('清空音频的 URL 形状 = AUDIO_ROUTE ＋ <bookId> ＋ "/audio"（与 worker 的 clearAll 形状对齐）',
    `${AUDIO_ROUTE}${bid}/audio` === '/api/book/bk_a1b2c3d4e5f60718/audio')
  {
    console.log('\n[audioQueue — 队列、重复、移除]')
    const q = createAudioQueue()
    t('空队列：current/next/prev 都是 null', q.current() === null && q.next() === null && q.prev() === null)
    q.enqueue({ id: 'a' }); q.enqueue({ id: 'b' }); q.enqueue({ id: 'c' })
    t('enqueue 后 current 是第一首', q.current().id === 'a')
    t('next 逐首推进', q.next().id === 'b' && q.next().id === 'c')
    t('repeat off 到末尾 next 返回 null 且停在最后一首', q.next() === null && q.current().id === 'c')
    q.setRepeat('all')
    t('repeat all 末尾 next 回第一首', q.next().id === 'a')
    t('repeat all 开头 prev 回最后一首', q.prev().id === 'c')
    q.setRepeat('one')
    t('repeat one next 返回当前首', q.next().id === 'c')
    q.setRepeat('off')
    q.enqueueNext({ id: 'b2' })
    t('enqueueNext 插到当前之后且 current 不变', q.current().id === 'c' && q.next().id === 'b2')
    q.prev()
    q.remove()
    t('remove 当前项后 current 落到下一首', q.current().id === 'b2')
    q.clear()
    t('clear 后队列空', q.size() === 0 && q.current() === null)
    const q2 = createAudioQueue([{ id: 'x' }, { id: 'y' }])
    t('initial 队列 current 是第一首', q2.current().id === 'x')
    q2.remove(0)
    t('remove 当前之前的项，index 左移', q2.current().id === 'y')
    const q3 = createAudioQueue([{ id: 'x' }, { id: 'y' }, { id: 'z' }])
    t('setIndex(1) 后 current = 第二首', q3.setIndex(1) === 1 && q3.current().id === 'y')
    t('setIndex(99) 后 clamp 到最后一首', q3.setIndex(99) === 2 && q3.current().id === 'z')
    t('setIndex(-5) 后 clamp 到第一首', q3.setIndex(-5) === 0 && q3.current().id === 'x')
    const q4 = createAudioQueue()
    t('空队列 setIndex(0) 返回 -1', q4.setIndex(0) === -1 && q4.current() === null)
  }
}

{
  console.log('\n[W-11 整本播放]')
  const rvSrc = readFileSync(new URL('./src/views/ReaderView.vue', import.meta.url), 'utf8')
  t('顶栏有「播放整本」按钮', rvSrc.includes('播放整本'))
  t('有 playWholeBook 处理器', /function playWholeBook\s*\(/.test(rvSrc))
  t('整本播放取音频队列第一首', rvSrc.includes('audioQueueItems[0]'))
  const pbBody = (rvSrc.match(/function playWholeBook\(\) \{[\s\S]*?\n\}/) || [''])[0]
  t('playWholeBook 函数体含队列首项与 setChapter', pbBody.includes('audioQueueItems[0]') && pbBody.includes('setChapter'))
  t('playWholeBook 在首章直接 playFrom(0)', pbBody.includes('playFrom(0)'))
}

{
  console.log('\n[播放/跟随回归 — 暂停久后重播 & 程序滚动不误关跟随]')
  const apSrc = readFileSync(new URL('./src/components/AudioPlayer.vue', import.meta.url), 'utf8')
  t('onTimeUpdate 状态自愈走 nextStateOnTimeUpdate（loading 不抢跑置 playing）',
    apSrc.includes('nextStateOnTimeUpdate({') && apSrc.includes('state: state.value'))
  t('onTimeUpdate 自动存盘走 shouldAutoSave（0 秒不存）',
    apSrc.includes('shouldAutoSave({ state: state.value'))
  t('stopAll 先取 wasPlaying 快照再 stopBrowserTTS，存盘判据认 wasPlaying',
    /const wasPlaying = isElementPlaying\([\s\S]{0,300}stopBrowserTTS\(\)[\s\S]{0,700}shouldPersistOnStop\(\{[\s\S]{0,200}wasPlaying/.test(apSrc))
  const rvFollow = readFileSync(new URL('./src/views/ReaderView.vue', import.meta.url), 'utf8')
  t('跟读自动翻页（P3）：followNow 走 pagination.followToElement（按当前句起点页翻页，不再 scrollIntoView）',
    rvFollow.includes('function followNow()') && rvFollow.includes('pagination.followToElement(el)') &&
    /watch\(\[currentSentenceKey, playingParaId\], followNow\)/.test(rvFollow) &&
    !rvFollow.includes('beginProgScroll') && !rvFollow.includes('scrollIntoView'))
  t('不再用 programmaticScrollAt 固定时间窗', !rvFollow.includes('programmaticScrollAt'))
  t('翻页手势 / 键盘 / 边距 / 重排 收口在 usePagination（composable 独立文件）',
    rvFollow.includes("from '../composables/usePagination.js'") && rvFollow.includes('usePagination({') &&
    rvFollow.includes('onManualTurn: () => { following.value = false }'))
}

// ═══ 阅读器 v2 P2′（方案台账 §8.5.3）：状态不变量单测化 ＋ rAF 时钟 ＋ pendingSeek ═══
{
  console.log('\n[P2′ — 状态不变量纯函数（utils/audioState.js）]')
  // ① loading 不置 playing（只有 idle 才自愈）
  t('nextStateOnTimeUpdate：loading 中 timeupdate 不置 playing',
    nextStateOnTimeUpdate({ state: 'loading', hasSrc: true, paused: false, ended: false, source: 'Cloud voice' }) === 'loading')
  t('nextStateOnTimeUpdate：idle 且元素在播 → playing（锁屏/后台自愈）',
    nextStateOnTimeUpdate({ state: 'idle', hasSrc: true, paused: false, ended: false, source: 'Cloud voice' }) === 'playing')
  t('nextStateOnTimeUpdate：paused／ended／无 src／Browser TTS 不自愈',
    [nextStateOnTimeUpdate({ state: 'idle', hasSrc: true, paused: true, ended: false }),
      nextStateOnTimeUpdate({ state: 'idle', hasSrc: true, paused: false, ended: true }),
      nextStateOnTimeUpdate({ state: 'idle', hasSrc: false, paused: false, ended: false }),
      nextStateOnTimeUpdate({ state: 'idle', hasSrc: true, paused: false, ended: false, source: 'Browser TTS' })].every(s => s === 'idle'))
  t('nextStateOnTimeUpdate：error／playing 原样返回',
    nextStateOnTimeUpdate({ state: 'error', hasSrc: true, paused: false, ended: false }) === 'error' &&
    nextStateOnTimeUpdate({ state: 'playing', hasSrc: true, paused: true, ended: false }) === 'playing')
  // ② 0 秒不存盘
  t('shouldAutoSave：playing 且 >0 秒且超过间隔才存', shouldAutoSave({ state: 'playing', currentTime: 12.5, now: 10000, lastSavedAt: 0 }) === true)
  t('shouldAutoSave：0 秒不存盘', shouldAutoSave({ state: 'playing', currentTime: 0, now: 10000, lastSavedAt: 0 }) === false)
  t('shouldAutoSave：负数/NaN 不存盘', shouldAutoSave({ state: 'playing', currentTime: -1, now: 10000, lastSavedAt: 0 }) === false &&
    shouldAutoSave({ state: 'playing', currentTime: NaN, now: 10000, lastSavedAt: 0 }) === false)
  t('shouldAutoSave：非 playing（loading/idle）不存盘', shouldAutoSave({ state: 'loading', currentTime: 12.5, now: 10000, lastSavedAt: 0 }) === false &&
    shouldAutoSave({ state: 'idle', currentTime: 12.5, now: 10000, lastSavedAt: 0 }) === false)
  t('shouldAutoSave：3 秒节流（未超过间隔不存）',
    shouldAutoSave({ state: 'playing', currentTime: 12.5, now: 2500, lastSavedAt: 0 }) === false &&
    AUTO_SAVE_INTERVAL_MS === 3000)
  // ③ stopAll 先取 wasPlaying 快照；快照与 stop 判据
  t('isElementPlaying：有 src 且未暂停未结束才为真',
    isElementPlaying({ hasSrc: true, paused: false, ended: false }) === true &&
    isElementPlaying({ hasSrc: true, paused: true, ended: false }) === false &&
    isElementPlaying({ hasSrc: true, paused: false, ended: true }) === false &&
    isElementPlaying({ hasSrc: false, paused: false, ended: false }) === false)
  t('shouldPersistOnStop：state 已被 stopBrowserTTS 改 idle，但认 wasPlaying 快照仍存',
    shouldPersistOnStop({ hasSrc: true, ended: false, currentTime: 33.2, state: 'idle', wasPlaying: true }) === true)
  t('shouldPersistOnStop：0 秒／ended／无 src 不存',
    shouldPersistOnStop({ hasSrc: true, ended: false, currentTime: 0, state: 'idle', wasPlaying: true }) === false &&
    shouldPersistOnStop({ hasSrc: true, ended: true, currentTime: 33.2, state: 'idle', wasPlaying: true }) === false &&
    shouldPersistOnStop({ hasSrc: false, ended: false, currentTime: 33.2, state: 'idle', wasPlaying: true }) === false)
  t('shouldPersistOnPause：外部暂停且 >0 秒且有章身份才存',
    shouldPersistOnPause({ hasSrc: true, paused: true, currentTime: 5, hasIdentity: true }) === true &&
    shouldPersistOnPause({ hasSrc: true, paused: false, currentTime: 5, hasIdentity: true }) === false &&
    shouldPersistOnPause({ hasSrc: true, paused: true, currentTime: 0, hasIdentity: true }) === false &&
    shouldPersistOnPause({ hasSrc: true, paused: true, currentTime: 5, hasIdentity: false }) === false)
  t('shouldPersistOnHidden：隐藏时正在播且 >0 秒才存',
    shouldPersistOnHidden({ hasSrc: true, paused: false, ended: false, currentTime: 5, hasIdentity: true }) === true &&
    shouldPersistOnHidden({ hasSrc: true, paused: true, ended: false, currentTime: 5, hasIdentity: true }) === false &&
    shouldPersistOnHidden({ hasSrc: true, paused: false, ended: true, currentTime: 5, hasIdentity: true }) === false)
  // ④ ended 写 0；恢复续播目标判据
  t('ENDED_POSITION_SEC = 0（听完写 0 不删键）', ENDED_POSITION_SEC === 0)
  t('isValidSeekTarget：>0 且离章尾 ≥3s 才恢复',
    isValidSeekTarget(12, 300) === true &&
    isValidSeekTarget(298, 300) === false && // 差 2 秒 < 3：不恢复，免得一点开就结束
    isValidSeekTarget(297, 300) === false && // 原判据是严格 < duration-3
    isValidSeekTarget(296.5, 300) === true &&
    isValidSeekTarget(0, 300) === false &&
    isValidSeekTarget(-5, 300) === false &&
    isValidSeekTarget(NaN, 300) === false &&
    RESUME_TAIL_GUARD_SEC === 3)
  t('isValidSeekTarget：duration 未知（Infinity）时 >0 即可', isValidSeekTarget(12, NaN) === true)

  console.log('\n[P2′ — AudioPlayer 接线：rAF 时钟 ＋ pendingSeek（源码级）]')
  const apSrc = readFileSync(new URL('./src/components/AudioPlayer.vue', import.meta.url), 'utf8')
  t('rAF 时钟：requestAnimationFrame 读 el.currentTime → emit time',
    /function rafTick\(\)[\s\S]{0,600}currentTime\.value = el\.currentTime[\s\S]{0,300}emit\('time', el\.currentTime\)[\s\S]{0,200}requestAnimationFrame\(rafTick\)/.test(apSrc))
  t('rAF 时钟：后台不跑（hidden 时停）',
    apSrc.includes("document.visibilityState === 'hidden') { rafActive = false; return }") &&
    /document\.visibilityState === 'hidden'\) \{[\s\S]{0,80}stopClock\(\)/.test(apSrc))
  t('rAF 时钟：隐藏时 stopClock，回前台 playing 时 startClock',
    /document\.visibilityState === 'hidden'\) \{[\s\S]{0,60}stopClock\(\)[\s\S]{0,900}syncPlaybackFromElement\(\)[\s\S]{0,120}startClock\(\)/.test(apSrc))
  t('timeupdate 降为兜底与存盘（rAF 在跑时不重复更新高亮；rAF 停摆 >500ms 时由 timeupdate 顶上）',
    /if \(state\.value !== 'playing'\) return[\s\S]{0,300}if \(!rafActive \|\| Date\.now\(\) - rafLastAt > 500\) \{[\s\S]{0,300}emit\('time'/.test(apSrc))
  t('软暂停／就地续播：⏸ 不删 src（pauseInPlace）、同章 ▶ 走 startFromLoaded 不重新加载+seek',
    /function pauseInPlace\(\)[\s\S]{0,700}emit\('time', -1\)/.test(apSrc) &&
    /function togglePlay\(\)[\s\S]{0,600}pauseInPlace\(\)/.test(apSrc) &&
    /function hasLoadedCurrentAudio\(\)[\s\S]{0,300}readyState >= 1/.test(apSrc) &&
    /if \(hasLoadedCurrentAudio\(\)\) startFromLoaded\(\)[\s\S]{0,80}else startStaticAudio\(\)/.test(apSrc) &&
    /function playFrom\(seconds\)[\s\S]{0,500}if \(hasLoadedCurrentAudio\(\)\) \{ startFromLoaded\(seconds\); return \}/.test(apSrc))
  t('真暂停（系统/锁屏 pause 事件且 src 还在）也 emit time -1（清高亮 + 续播重新武装跟随）',
    /function onAudioPauseEvent\(\)[\s\S]{0,500}if \(el && el\.src\) emit\('time', -1\)/.test(apSrc))
  t('起播/热切/自愈后都启动 rAF 时钟',
    /state\.value = 'playing'[\s\S]{0,900}startClock\(\)/.test(apSrc) &&
    apSrc.includes('startClock() // P2′：热切完成后同样走 rAF 帧级时钟') &&
    /syncPlaybackFromElement\(\)[\s\S]{0,600}startClock\(\)/.test(apSrc))
  t('stopAll／ended／unmount 停 rAF（不空转）',
    /function stopAll\(\)[\s\S]{0,400}stopClock\(\)/.test(apSrc) &&
    /function onAudioEnded\(\) \{\r?\n\s*stopClock\(\)/.test(apSrc) &&
    /onUnmounted\(\(\) => \{[\s\S]{0,200}stopAll\(\)/.test(apSrc))
  t('ended 写 ENDED_POSITION_SEC（0）', apSrc.includes('savePosition(ENDED_POSITION_SEC, true)'))
  // 恢复续播：点击栈内同步 play()；pendingSeek 在 loadedmetadata 一次性回调应用；不得 await 后再 play
  const startBody = apSrc.slice(apSrc.indexOf('function startStaticAudio'), apSrc.indexOf('function playFrom(seconds)'))
  const startCode = startBody.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  t('startStaticAudio 在点击栈内同步调 el.play()（不 await 后再 play）',
    startCode.includes('el.play().then(') && !/\bawait\b/.test(startCode))
  t('pendingSeek 在点击栈内同步算（seekTo 优先，否则 savedPosition）',
    /const pendingSeek = seekTo !== null \? seekTo : savedPosition\(\)/.test(startBody))
  t('先挂 loadedmetadata 一次性监听，再赋 el.src',
    startBody.indexOf("addEventListener('loadedmetadata', onLoadedMetadataOnce)") > 0 &&
    startBody.indexOf("addEventListener('loadedmetadata', onLoadedMetadataOnce)") < startBody.indexOf('el.src = props.audioUrl'))
  t('loadedmetadata 回调里 seek 到 pendingSeek 并 emit（一次性，用完即摘）',
    /function onLoadedMetadataOnce\(\)[\s\S]{0,220}applyPendingSeek\(\)[\s\S]{0,80}removePendingSeekListener\(\)/.test(startBody) &&
    /el\.currentTime = pendingSeek[\s\S]{0,220}emit\('time'/.test(startBody))
  t('stopAll／超时／失败都撤掉未触发的 pendingSeek 回调',
    /function stopAll\(\)[\s\S]{0,300}clearPendingSeek\(\)/.test(apSrc) &&
    /state\.value !== 'loading'\) return[\s\S]{0,120}clearPendingSeek\(\)/.test(apSrc) &&
    /\.catch\(\(err\) => \{[\s\S]{0,200}clearPendingSeek\(\)/.test(apSrc))
}
// ═══ 阅读器 v2 P2（§8.4.2／§8.5.4）：timings v2 读侧 ＋ 句级高亮接线 ═══
{
  console.log('\n[P2 — timings v2 读侧：规范化 / 二分查句 / 句级高亮接线]')
  const v2 = {
    version: 2, duration: 10,
    paragraphs: { 'p-1': 0.45, 'p-2': 6.5 },
    sentences: [
      { paraId: 'p-1', charStart: 0, charEnd: 10, start: 0.45, end: 2 },
      { paraId: 'p-1', charStart: 11, charEnd: 20, start: 2.15, end: 4.5 },
      { paraId: 'p-2', charStart: 0, charEnd: 8, start: 6.5, end: 9 },
    ],
  }
  const norm = normalizeTimings(v2)
  t('normalizeTimings：v2 → version 2 + sentences/paragraphs 保留', norm.version === 2 && norm.sentences.length === 3 &&
    norm.paragraphs['p-1'] === 0.45 && norm.duration === 10)
  t('normalizeTimings：句条缺字段/倒置被丢、按 start 升序',
    normalizeTimings({ version: 2, sentences: [{ paraId: 'p', charStart: 0, charEnd: 1, start: 9, end: 10 }, { paraId: 'p', charStart: 0, charEnd: 4, start: 1, end: 2 }, { paraId: 'p', charStart: 2, charEnd: 1, start: 0, end: 1 }] }).sentences[0].start === 1)
  const v1 = normalizeTimings({ duration: 3, paragraphs: { p: 0 } })
  t('normalizeTimings：v1 → version 1 / hasSentenceTimings false（段落级兜底）',
    v1.version === 1 && v1.sentences.length === 0 && hasSentenceTimings(v1) === false && hasSentenceTimings(norm) === true)
  t('sentenceAt：首句前 null；句间静音保持上一句；下一句起点切换',
    sentenceAt(norm, 0.44) === null && sentenceAt(norm, 2.05).charStart === 0 &&
    sentenceAt(norm, 2.15).charStart === 11 && sentenceAt(norm, 10) === norm.sentences[2])
  t('sentenceIndexAt：二分与线性一致（P2 时间→句映射）', (() => {
    const times = [-1, 0, 0.44, 0.45, 1, 2, 2.1, 2.15, 4.5, 6.49, 6.5, 9.99, 20]
    for (const tt of times) {
      let want = -1
      norm.sentences.forEach((s, i) => { if (s.start <= tt) want = i })
      const want2 = tt < 0 ? -1 : want
      if (sentenceIndexAt(norm.sentences, tt) !== want2) return false
    }
    return true
  })())
  const rv = readFileSync(new URL('./src/views/ReaderView.vue', import.meta.url), 'utf8')
  t('ReaderView 引 timings 单一来源 + 段落 token 句子分段器',
    rv.includes("from '../utils/timings.js'") && rv.includes("from '../utils/sentences.js'") &&
    rv.includes('normalizeTimings(await res.json())'))
  t('loadTimings 走 normalizeTimings（v1/v2 同形入口）', rv.includes('timingsCache[key] = res.ok ? normalizeTimings(await res.json()) : null'))
  t('句级高亮：currentSentence 二分查找（sentenceAt）', /const currentSentence = computed\([\s\S]{0,220}sentenceAt\(audioTimings\.value\?\.sentences/.test(rv))
  t('DOM：段落内 <span class="sentence"><span class="word">… 保留 tok.wi / data-idx',
    /<template v-for="seg in paraSegments\(para\)"[\s\S]{0,500}class="sentence"[\s\S]{0,600}v-for="tok in seg\.tokens"[\s\S]{0,600}:data-idx="tok\.wi"/.test(rv))
  t('playing-sentence 高亮只在 timings v2 有句级时启用；v1 兜底段落级 playing-para',
    rv.includes("'playing-sentence': isPlayingSentence(para.id, seg)") &&
    rv.includes("'playing-para': !hasSentenceTimings && para.id === playingParaId") &&
    rv.includes('function isPlayingSentence('))
  t('句级高亮 CSS 有 .sentence.playing-sentence', /\.sentence\.playing-sentence\s*\{/.test(rv))
  t('emit(time) 驱动的 playingParaId 仍保留（v1 段落级兜底）',
    rv.includes('const playingParaId = computed') && rv.includes('audioTime.value = t') &&
    rv.includes('watch([currentSentenceKey, playingParaId], followNow)') && rv.includes('followTargetEl'))
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)