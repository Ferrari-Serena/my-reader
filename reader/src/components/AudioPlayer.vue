<template>
  <div class="audio-player" v-if="chapterText">
    <div class="audio-row">
      <button
        class="track-btn"
        aria-label="上一首"
        :disabled="!hasPrev"
        @click="emit('prev-track')"
      >⏮</button>
      <button class="play-btn" :disabled="ttsFallbackBlocked" @click="togglePlay">
        <span v-if="state === 'loading'" class="spinner-sm"></span>
        <span v-else>{{ state === 'playing' ? '⏸' : '▶' }}</span>
      </button>
      <button
        class="track-btn"
        aria-label="下一首"
        :disabled="!hasNext"
        @click="emit('next-track')"
      >⏭</button>

      <div class="audio-info">
        <span class="audio-label">{{ statusLabel }}</span>
        <span class="audio-source">{{ sourceLabel }}</span>
      </div>

      <button
        v-if="(state === 'error' || !hasAudio) && !ttsFallbackBlocked"
        class="fallback-btn"
        @click="useBrowserTTS"
      >
        用浏览器朗读
      </button>
    </div>

    <div class="seek-row" v-if="showSeek">
      <span class="seek-time">{{ fmtTime(seekDisplay) }}</span>
      <input
        class="seek-bar"
        type="range"
        min="0"
        :max="duration"
        step="0.1"
        :value="seekDisplay"
        aria-label="拖动进度"
        @input="onSeekInput"
        @change="onSeekCommit"
      />
      <span class="seek-time">{{ fmtTime(duration) }}</span>
    </div>
  </div>
  <audio ref="audioEl" @ended="onAudioEnded" @error="onAudioError" @loadedmetadata="syncDuration" @durationchange="syncDuration" @timeupdate="onTimeUpdate" @playing="onAudioPlaying" @pause="onAudioPauseEvent" class="audio-el" preload="auto"></audio>
</template>

<script setup>
import { ref, watch, onMounted, onUnmounted, computed } from 'vue'
import { audioStorageKey } from '../sync/progress.js'
import { nsKey } from '../storage/namespace.js'
import { nowIso } from '../sync/clock.js'
import { noAudioTooltip, isNonBodyReason } from '../utils/audioIndex.js'
import { chunkOffsets, paragraphIdAt } from '../utils/ttsChunks.js'
import {
  AUTO_SAVE_INTERVAL_MS, ENDED_POSITION_SEC,
  isElementPlaying, nextStateOnTimeUpdate, shouldAutoSave,
  shouldPersistOnStop, shouldPersistOnPause, shouldPersistOnHidden, isValidSeekTarget,
} from '../utils/audioState.js'

const CHUNK_MAX = 160

const props = defineProps({
  chapterText: { type: String, default: '' },
  audioUrl: { type: String, default: '' },
  // 该章有没有章节音频（生成端 audio-index.json 判定）；false = 直接走浏览器朗读
  hasAudio: { type: Boolean, default: true },
  // 无音频的原因：'front_matter' | 'unrecorded'（仅用于提示文案）
  noAudioReason: { type: String, default: '' },
  bookId: { type: String, default: '' },
  chapterId: { type: String, default: '' },
  bookTitle: { type: String, default: '' },
  chapterTitle: { type: String, default: '' },
  // 云端音色还在本机生成（第 17 步块 D-3）：只影响副标题文案
  cloudPending: { type: Boolean, default: false },
  // 「章文本里每段的字符起点」表（标题那项 id 留空）—— 热切时把朗读位置换成段落
  paragraphStarts: { type: Array, default: () => [] },
  // 音频章队列里有没有上/下一首（无音频章不入队；由 ReaderView 计算后传入）
  hasPrev: { type: Boolean, default: false },
  hasNext: { type: Boolean, default: false }
})

const emit = defineEmits(['time', 'next-track', 'prev-track', 'ended'])

// 前置/后置章一律不给播放（含浏览器朗读兜底；2026-12-26 Ferrari 裁 · 方案台账 §8.4.1）。
// 由 ReaderView 经 noAudioReason 传入（effectiveRole 的唯一判定在 utils/audioIndex.js）。
const ttsFallbackBlocked = computed(() => isNonBodyReason(props.noAudioReason))

// ---- state machine ----

const state = ref('idle') // idle | loading | playing | error
const source = ref('Cloud voice')

const audioEl = ref(null)
let sessionId = 0

// browser TTS state
let browserSessionId = 0
let resumeTimer = null
let pollTimer = null
let chunkDone = false
let spokenOffset = 0 // 正在念的那个 chunk 在章文本里的字符起点（热切定位用）
let chunkStarts = [] // 本轮切句各自在章文本里的起点（与 chunks 同长）

const statusLabel = computed(() => {
  // 无音频章：静态 MP3 压根不存在，直接亮「No chapter audio」+ 兜底按钮
  if (!props.hasAudio && state.value !== 'playing' && state.value !== 'loading') {
    return '本章无音频'
  }
  switch (state.value) {
    case 'loading': return '加载中…'
    case 'playing': return '播放中…'
    case 'error': return '云端音色不可用'
    default: return '朗读'
  }
})

// 副标题：无音频且空闲时显示原因，否则显示当前音源
const sourceLabel = computed(() => {
  if (!props.hasAudio && state.value === 'idle') return noAudioTooltip(props.noAudioReason)
  // pending 态（第 17 步块 D-3）：正在用浏览器朗读，而这一章的云端音色还在本机生成 ——
  // 就绪后会自动热切，这一行要如实告诉用户「现在听的是谁、后台在干什么」。
  if (source.value === 'Browser TTS' && state.value === 'playing' && props.cloudPending) {
    return '浏览器朗读 · 生成中…'
  }
  if (source.value === 'Browser TTS') return '浏览器朗读'
  if (source.value === 'Cloud voice') return '云端音色'
  return source.value
})

// ---- 可拖动进度条 ----
// 只在「正在放/正在取 MP3 且时长已知」时出现：浏览器朗读没有时长（speechSynthesis
// 不给可靠进度），硬画一条只会骗人；无 src（已停/未播）时 el.duration 归零，条也消失。
// 拖动期间不能把 el.currentTime 跟着 input 事件写进去：那会在 iOS 上被解成反复 seek
// （播放卡顿、且每次都触发 savePosition）。改为拖动中只动显示值，松手（change）才落一次。
const currentTime = ref(0)
const duration = ref(0)
const dragValue = ref(0)
let dragging = false // 故意不用 ref：只在 seekDisplay 里读

const showSeek = computed(() =>
  !!props.audioUrl && duration.value > 0 &&
  (state.value === 'playing' || state.value === 'loading'))

const seekDisplay = computed(() =>
  dragging ? dragValue.value : Math.min(currentTime.value, duration.value || 0))

function fmtTime(s) {
  if (!Number.isFinite(s) || s <= 0) return '0:00'
  const total = Math.floor(s)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function syncDuration() {
  const el = audioEl.value
  if (!el) return
  duration.value = Number.isFinite(el.duration) ? el.duration : 0
  if (!dragging && Number.isFinite(el.currentTime)) currentTime.value = el.currentTime
}

// ---- P2′（§8.5.3）帧级时钟：rAF 读 el.currentTime 更新高亮；后台不跑 rAF ----
// timeupdate 降为兜底与存盘（3 秒一次）；rAF 只在 playing + 可见时循环。
let rafId = 0
let rafActive = false
let rafLastAt = 0

function rafTick() {
  rafId = 0
  const el = audioEl.value
  if (!el || state.value !== 'playing' || source.value === 'Browser TTS') { rafActive = false; return }
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { rafActive = false; return }
  if (!dragging && Number.isFinite(el.currentTime)) currentTime.value = el.currentTime
  if (!duration.value && Number.isFinite(el.duration)) duration.value = el.duration
  if (Number.isFinite(el.currentTime)) emit('time', el.currentTime)
  rafActive = true
  rafLastAt = Date.now()
  rafId = requestAnimationFrame(rafTick)
}

function startClock() {
  if (typeof requestAnimationFrame !== 'function') { rafActive = false; return }
  if (rafId) return
  rafActive = true
  rafId = requestAnimationFrame(rafTick)
}

function stopClock() {
  if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
  rafId = 0
  rafActive = false
}

function onSeekInput(e) {
  dragging = true
  dragValue.value = Number(e.target.value)
}

function onSeekCommit(e) {
  const v = Number(e.target.value)
  const el = audioEl.value
  dragging = false
  dragValue.value = v // dragging 不是响应式，靠这次赋值触发 seekDisplay 重算
  if (!el || !el.src || !Number.isFinite(el.duration)) return
  el.currentTime = Math.max(0, Math.min(v, el.duration))
  currentTime.value = el.currentTime
  emit('time', el.currentTime)      // 段落高亮跟着跳到新位置
  savePosition(el.currentTime, true) // 拖到哪就是「动作结束」，顺带推一次同步
  updatePositionState(true)
}

// ---- chapter change → stop ----
// 切章瞬间 props 已经变成新章了，所以不能在 stopAll 里读 props 取 key
// （那会把旧章的位置写进新章的键）。改为信任 playingIds —— 那是元素里实际装着的那一章。
// 换书时 chapterId 可能不变（不同书都有 ch-001），所以 bookId 也必须在依赖里。

watch([() => props.bookId, () => props.chapterId], () => stopAll())

// ---- click handler ----

function togglePlay() {
  if (ttsFallbackBlocked.value) return // 前置/后置章不给播放（含浏览器朗读）
  // 以 audio 元素实际状态兜底：即使 UI 状态滞后，只要真在播就先暂停
  const el = audioEl.value
  const elPlaying = !!(el && el.src && !el.paused && !el.ended)
  if (state.value === 'playing' || state.value === 'loading' || elPlaying) {
    pauseInPlace()
    return
  }
  if (props.hasAudio && props.audioUrl) {
    if (hasLoadedCurrentAudio()) startFromLoaded()
    else startStaticAudio()
  } else {
    stopAll()
    startBrowserTTS()
  }
}

/**
 * 元素上是否已加载着「当前这一章」的音频（软暂停／系统暂停之后）。
 * 是 → 同章续播直接 el.play() 就地接着播，不再走「删 src 重新加载 + loadedmetadata 里 seek」。
 * 为什么：Android Chrome 上重新赋 src 后在 loadedmetadata 里 seek，会让 currentTime 与实际出声
 * 错开（2026-12-30 真机：暂停→续播后高亮／自动翻页一直落后音频 2-3 句）。元素还在＝位置就对。
 */
function hasLoadedCurrentAudio() {
  const el = audioEl.value
  if (!el || !props.audioUrl) return false
  if (el.getAttribute('src') !== props.audioUrl) return false
  if (el.error) return false
  return el.readyState >= 1 // HAVE_METADATA：时间轴可用
}

/** 就地起播／续播（元素已加载本章音频）；seekTo 非空先就地定位（段落 ▶ 等）。 */
function startFromLoaded(seekTo = null) {
  const el = audioEl.value
  if (!el) return
  clearLoadTimer()
  clearPendingSeek()
  stopClock()
  const mySid = ++sessionId
  state.value = 'loading'
  source.value = 'Cloud voice'
  playingIds = { bookId: props.bookId, chapterId: props.chapterId }
  if (seekTo !== null && Number.isFinite(seekTo)) {
    try {
      el.currentTime = seekTo
      if (!dragging) currentTime.value = el.currentTime
      emit('time', el.currentTime)
    } catch { /* 元素不可用：交给 play().then 兜底 */ }
  }
  el.play().then(() => {
    if (mySid !== sessionId) return
    clearLoadTimer()
    state.value = 'playing'
    currentTime.value = Number.isFinite(el.currentTime) ? el.currentTime : 0
    if (Number.isFinite(el.duration)) duration.value = el.duration
    startClock()
    try {
      setupMediaSession()
      safeSetPlaybackState('playing')
      updatePositionState(true)
    } catch { /* Media Session 只是增强，不影响播放 */ }
    emit('time', el.currentTime)
  }).catch((err) => {
    if (mySid !== sessionId) return
    clearLoadTimer()
    console.error('Cloud voice failed:', err && err.name, err && err.message)
    state.value = 'error'
    source.value = (err && err.name === 'NotAllowedError')
      ? '播放被拦截，请点「用浏览器朗读」'
      : '找不到音频，请改用浏览器朗读'
  })
}

/**
 * 轻暂停（软暂停）：保留元素已加载的音频与位置，只 pause。
 * · 同章再播：hasLoadedCurrentAudio() → startFromLoaded()，el.play() 接着播（位置不经过 seek）；
 * · 切章／换书／卸载：仍由 stopAll() 删 src（那里需要清干净）；
 * · 真暂停时 emit('time', -1) 清高亮，续播第一帧重新武装「跟读自动翻页」（ReaderView.onAudioTime）。
 */
function pauseInPlace() {
  const el = audioEl.value
  if (!el || !el.src) { stopAll(); return }
  sessionId++
  clearLoadTimer()
  clearPendingSeek()
  stopClock()
  const wasPlaying = isElementPlaying({
    hasSrc: !!el.src, paused: !!el.paused, ended: !!el.ended,
  })
  stopBrowserTTS()
  if (playingIds && shouldPersistOnStop({
    hasSrc: !!el.src, ended: el.ended, currentTime: el.currentTime, state: state.value, wasPlaying,
  })) {
    saveAt(playingIds.bookId, playingIds.chapterId, el.currentTime, true)
  }
  state.value = 'idle'
  currentTime.value = 0
  duration.value = 0
  dragging = false
  el.pause()
  emit('time', -1)
  safeSetPlaybackState('paused')
}

// ---- static chapter MP3 (primary) ----
// 约定路径 books/<bookId>/audio/<chapterId>.mp3；404 时降级 browser TTS。
// src 只在点击时赋值（等效 preload="none"），避免翻章就预下载整章音频。
// el.play() 必须留在 click 调用栈内，满足 iOS 自动播放策略。

const LOAD_TIMEOUT = 20000
let loadTimer = null
let pendingSeekCleanup = null

function clearLoadTimer() {
  if (loadTimer) { clearTimeout(loadTimer); loadTimer = null }
}

/** 撤掉尚未触发的恢复续播一次性 loadedmetadata 回调（stopAll／切章／重新起播时） */
function clearPendingSeek() {
  if (pendingSeekCleanup) {
    const fn = pendingSeekCleanup
    pendingSeekCleanup = null
    try { fn() } catch { /* 元素已不可用：忽略 */ }
  }
}

function startStaticAudio(seekTo = null) {
  if (ttsFallbackBlocked.value) return // 前置/后置章不给点播
  stopAll()
  const mySid = ++sessionId

  const el = audioEl.value
  if (!el) { startBrowserTTS(); return }

  state.value = 'loading'
  source.value = 'Cloud voice'
  // 记下元素里装的到底是哪一章 —— 之后 props 会先于 stopAll 变掉
  playingIds = { bookId: props.bookId, chapterId: props.chapterId }

  // P2′（§8.5.3）：恢复/定位目标在点击栈内同步算好；seek 放到 loadedmetadata 一次性回调里
  // （不得 await 后再 play —— iOS 自动播放策略要求 play() 留在点击同步栈内）。
  const pendingSeek = seekTo !== null ? seekTo : savedPosition()
  let seekApplied = false
  const applyPendingSeek = () => {
    if (seekApplied || mySid !== sessionId || !el.src) return
    if (!isValidSeekTarget(pendingSeek, el.duration)) { seekApplied = true; return }
    seekApplied = true
    try {
      el.currentTime = pendingSeek
      if (!dragging) currentTime.value = el.currentTime
      emit('time', el.currentTime)
    } catch { /* metadata 未就绪：从当前位置播，不判失败 */ }
  }
  function removePendingSeekListener() {
    el.removeEventListener('loadedmetadata', onLoadedMetadataOnce)
    if (pendingSeekCleanup === removePendingSeekListener) pendingSeekCleanup = null
  }
  function onLoadedMetadataOnce() {
    if (mySid !== sessionId) { removePendingSeekListener(); return }
    applyPendingSeek()
    removePendingSeekListener()
  }
  if (pendingSeek > 0) {
    // 先挂监听再赋 src：个别缓存资源 loadedmetadata 可能很早到
    pendingSeekCleanup = removePendingSeekListener
    el.addEventListener('loadedmetadata', onLoadedMetadataOnce)
  }

  el.src = props.audioUrl
  // 播放前先挂 Media Session（metadata＋handlers），Android 锁屏/通知栏才认这是媒体会话；
  // 这步失败绝不能拖垮播放本身。
  try { setupMediaSession() } catch { /* 锁屏是增强项 */ }
  el.play().then(() => {
    if (mySid !== sessionId) return // stale
    clearLoadTimer()
    // 音频已经起播：先把状态落成 playing，后续定位/锁屏初始化出错都不能反写成“找不到音频”
    state.value = 'playing'
    currentTime.value = Number.isFinite(el.currentTime) ? el.currentTime : 0
    if (Number.isFinite(el.duration)) duration.value = el.duration
    // loadedmetadata 兜底：若浏览器在 play() resolve 前已给 duration 而回调被跳过，这里补一次
    if (pendingSeek > 0 && !seekApplied && Number.isFinite(el.duration) && el.duration > 0) applyPendingSeek()
    startClock()
    try {
      setupMediaSession()
      safeSetPlaybackState('playing')
      updatePositionState(true)
    } catch { /* Media Session 只是增强，不影响播放 */ }
    emit('time', el.currentTime)
  }).catch((err) => {
    if (mySid !== sessionId) return
    clearLoadTimer()
    clearPendingSeek()
    console.error('Cloud voice failed:', err.name, err.message)
    state.value = 'error'
    source.value = err.name === 'NotAllowedError'
      ? '播放被拦截，请点「用浏览器朗读」'
      : '找不到音频，请改用浏览器朗读'
  })

  // 慢速网络守卫：超时仍在 loading 就放弃，亮出兜底按钮
  loadTimer = setTimeout(() => {
    if (mySid !== sessionId || state.value !== 'loading') return
    clearPendingSeek()
    if (audioEl.value) { audioEl.value.pause(); audioEl.value.removeAttribute('src') }
    state.value = 'error'
    source.value = '加载超时，请改用浏览器朗读'
  }, LOAD_TIMEOUT)
}

// ---- playback position memory + paragraph seek ----
//
// 键由 sync/progress.js 统一给出，不再用完整 audioUrl：
// URL 里嵌着域名（这个 app 已经换过一次域名），域名一变旧键全成孤儿，
// 而同步逻辑还得反过来硬编码域名去认它们。
// 值是 {seconds, updatedAt} 而不是光秃的秒数——纯数字没法参与跨设备的新旧比较。

let lastSavedAt = 0

/** 正在播的那一章（用于停止时把位置写回正确的键，而不是当前 props 的键） */
let playingIds = null

// 懒加载：进度保存很频繁，不该把同步栈塞进音频组件的静态依赖里
let _syncApi = undefined

function notifySync() {
  const poke = (api) => {
    if (document.visibilityState === 'hidden') api.flushNow()
    else api.pushSoon()
  }
  if (_syncApi === undefined) {
    import('../composables/useSync.js')
      .then(m => { _syncApi = m.useSync; return _syncApi() })
      .then(poke)
      .catch(() => { _syncApi = undefined })
  } else if (_syncApi) {
    poke(_syncApi())
  }
}

/**
 * @param {boolean} notify 是否顺带安排一次同步推送。
 *   定时保存（每 3 秒的 timeupdate）传 false——那会把整份进度载荷反复推上去；
 *   暂停 / 切章 / 听完这些「动作结束」的时刻才值得推一次。
 */
function saveAt(bookId, chapterId, seconds, notify) {
  if (!bookId || !chapterId) return
  try {
    localStorage.setItem(nsKey(audioStorageKey(bookId, chapterId)),
      JSON.stringify({ seconds, updatedAt: nowIso() }))
    if (notify) notifySync()
  } catch { /* quota/private mode */ }
}

function savePosition(seconds, notify = false) {
  saveAt(props.bookId, props.chapterId, seconds, notify)
}

function savedPosition() {
  if (!props.bookId || !props.chapterId) return 0
  try {
    const raw = localStorage.getItem(nsKey(audioStorageKey(props.bookId, props.chapterId)))
    if (!raw) return 0
    const v = JSON.parse(raw)
    // 旧格式是裸秒数（JSON.parse 出来是 number）→ 当 0 处理。
    // 值格式变更，旧的本地续播位置作废；影响仅限于「从哪儿接着听」。
    const s = (v && typeof v === 'object') ? Number(v.seconds) : NaN
    return Number.isFinite(s) ? s : 0
  } catch { return 0 }
}

// ---- Media Session API（锁屏音频控制）----

const hasMediaSession = 'mediaSession' in navigator
// iOS Safari 15+ 不支持 setPositionState / seek 按钮（Q4 fix）
const hasPositionState = hasMediaSession && typeof navigator.mediaSession.setPositionState === 'function'
let posStateThrottle = 0 // positionState 每秒最多更新一次

function mediaMeta() {
  if (typeof MediaMetadata !== 'function') return null
  // 回退 title：取 chapterText 第一句话，避免长篇文字截断成乱码（Q15 fix）
  const firstSentence = props.chapterText?.match(/^[^.!\n]+[.!\n]?/)?.[0]?.trim()
  const artUrl = (typeof location !== 'undefined')
    ? new URL('/icon-192.png', location.href).href
    : '/icon-192.png'
  const meta = {
    title: props.chapterTitle || firstSentence || '章节',
    artist: props.bookTitle || 'my-reader',
    album: props.bookTitle || '',
    artwork: [{ src: artUrl, sizes: '192x192', type: 'image/png' }]
  }
  try { return new MediaMetadata(meta) } catch { return null }
}

function safeSetActionHandler(action, handler) {
  if (!hasMediaSession || typeof navigator.mediaSession.setActionHandler !== 'function') return
  try { navigator.mediaSession.setActionHandler(action, handler) } catch { /* 该浏览器不支持此 action */ }
}

function safeSetPlaybackState(value) {
  if (!hasMediaSession) return
  try { navigator.mediaSession.playbackState = value } catch { /* 忽略 */ }
}

function bindMediaSessionActions() {
  if (!hasMediaSession) return
  // 锁屏 play 守卫：有 MP3 且元素未在播才 togglePlay，避免误触 Browser TTS 与重复起播（Issue E fix）
  safeSetActionHandler('play', () => {
    if (!props.audioUrl) return
    const el = audioEl.value
    if (state.value === 'playing' || (el && el.src && !el.paused)) return
    togglePlay()
  })
  safeSetActionHandler('pause', () => pauseInPlace())
  safeSetActionHandler('stop', () => stopAll()) // Issue F fix
  safeSetActionHandler('previoustrack', () => emit('prev-track'))
  safeSetActionHandler('nexttrack', () => emit('next-track'))
  safeSetActionHandler('seekbackward', (details) => {
    const el = audioEl.value
    if (el && Number.isFinite(el.duration)) {
      el.currentTime = Math.max(0, el.currentTime - (details.seekOffset || 10))
    }
  })
  safeSetActionHandler('seekforward', (details) => {
    const el = audioEl.value
    if (el && Number.isFinite(el.duration)) {
      el.currentTime = Math.min(el.duration, el.currentTime + (details.seekOffset || 10))
    }
  })
  safeSetActionHandler('seekto', (details) => {
    const el = audioEl.value
    const t = details && Number(details.seekTime)
    if (el && Number.isFinite(el.duration) && Number.isFinite(t)) {
      el.currentTime = Math.min(Math.max(0, t), el.duration)
      updatePositionState(true)
    }
  })
}

function setupMediaSession() {
  if (!hasMediaSession) return
  // 每次进入播放路径都重绑：个别浏览器不保留 handler，重复设置是幂等的
  bindMediaSessionActions()
  const meta = mediaMeta()
  if (meta) {
    try { navigator.mediaSession.metadata = meta } catch { /* 忽略 */ }
  }
}

function updatePositionState(force = false) {
  if (!hasPositionState) return // iOS no-op（Q4 fix）
  const el = audioEl.value
  if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return
  const now = Date.now()
  if (!force && now - posStateThrottle < 1000) return // 每秒最多一次
  posStateThrottle = now
  try {
    navigator.mediaSession.setPositionState({
      duration: el.duration,
      playbackRate: el.playbackRate || 1,
      position: Math.min(Math.max(0, el.currentTime), el.duration)
    })
  } catch { /* positionState 只是增强 */ }
}

function teardownMediaSession() {
  if (!hasMediaSession) return
  safeSetActionHandler('play', null)
  safeSetActionHandler('pause', null)
  safeSetActionHandler('stop', null)
  safeSetActionHandler('previoustrack', null)
  safeSetActionHandler('nexttrack', null)
  safeSetActionHandler('seekbackward', null)
  safeSetActionHandler('seekforward', null)
  safeSetActionHandler('seekto', null)
  try { navigator.mediaSession.metadata = null } catch { /* 忽略 */ } // Issue C fix
  safeSetPlaybackState('none')
}

// 切章/换书时 meta 数据变化 → 如果 Media Session 处于激活状态则同步更新（Q9 fix）
watch([() => props.bookTitle, () => props.chapterTitle], () => {
  if (!hasMediaSession) return
  // 仅在之前已设置了 metadata 的情况下更新（避免凭空创建 Now Playing 条目）
  try {
    if (navigator.mediaSession.metadata) {
      const meta = mediaMeta()
      if (meta) navigator.mediaSession.metadata = meta
    }
  } catch { /* 忽略 */ }
})

/** 以 <audio> 实际播放状态为准自愈 UI 状态（锁屏/切后台后系统把音频恢复起来时用） */
function syncPlaybackFromElement() {
  const el = audioEl.value
  if (!el) return
  if (state.value === 'playing' || state.value === 'loading') return
  if (!isElementPlaying({ hasSrc: !!el.src, paused: el.paused, ended: el.ended })) return
  if (source.value === 'Browser TTS') return
  state.value = 'playing'
  if (Number.isFinite(el.currentTime)) currentTime.value = el.currentTime
  if (Number.isFinite(el.duration)) duration.value = el.duration
  startClock() // P2′：自愈后恢复 rAF 时钟
  emit('time', el.currentTime)
  safeSetPlaybackState('playing')
  updatePositionState(true)
}

/** 音频元素真正在播时再补一次 Media Session（个别 Android 浏览器只在 play 事件后接受注册） */
function onAudioPlaying() {
  if (props.hasAudio && props.audioUrl) {
    try {
      syncPlaybackFromElement()
      if (state.value === 'playing') startClock() // P2′：`playing` 事件后确保 rAF 时钟在跑
      setupMediaSession()
      safeSetPlaybackState('playing')
      updatePositionState(true)
    } catch { /* 忽略 */ }
  }
}

/** 外部（系统/蓝牙）暂停时同步状态，避免 UI 仍显示 ⏸ */
function onAudioPauseEvent() {
  // 旧一次 stopAll 的 pause 事件可能晚到：元素已经在播就忽略
  const el = audioEl.value
  if (el && el.src && !el.paused) return
  if (shouldPersistOnPause({
    hasSrc: !!(el && el.src), paused: !!(el && el.paused),
    currentTime: el ? el.currentTime : 0, hasIdentity: !!playingIds,
  })) {
    saveAt(playingIds.bookId, playingIds.chapterId, el.currentTime, true)
  }
  if (state.value === 'playing') state.value = 'idle'
  stopClock() // P2′：暂停后不再跑 rAF
  if (el && el.src) emit('time', -1) // 真暂停（非 stopAll）：清高亮，续播时重新武装跟随
  safeSetPlaybackState('paused')
}

function onTimeUpdate() {
  const el = audioEl.value
  if (!el) return
  // 状态不变量收口在 utils/audioState.js（§8.5.3）：
  // 只从 idle 自愈（锁屏/切后台被系统恢复）——绝不能在 loading 中抢先置 playing，
  // 否则 3 秒自动存盘会把 0 秒写回，覆盖掉暂停位置（暂停超过 3 秒再点就从章首重播）。
  const next = nextStateOnTimeUpdate({
    state: state.value, hasSrc: !!el.src, paused: el.paused, ended: el.ended, source: source.value,
  })
  if (next !== state.value) {
    state.value = next
    if (next === 'playing') startClock()
  }
  if (state.value !== 'playing') return
  // timeupdate 降为兜底与存盘：rAF 时钟在跑时不重复更新高亮（可见且播放中）；
  // 但 rAF 静默停摆超过 500ms（个别移动浏览器）时由 timeupdate 顶上，防高亮卡在旧位置。
  if (!rafActive || Date.now() - rafLastAt > 500) {
    if (!dragging) currentTime.value = el.currentTime
    if (!duration.value && Number.isFinite(el.duration)) duration.value = el.duration
    emit('time', el.currentTime)
  }
  updatePositionState()
  const now = Date.now()
  if (shouldAutoSave({ state: state.value, currentTime: el.currentTime, now, lastSavedAt, intervalMs: AUTO_SAVE_INTERVAL_MS })) {
    lastSavedAt = now
    savePosition(el.currentTime) // 不推送：3 秒一次的位置不值得每次都跑一趟网络
  }
}

// 点击段落 ▶ 从指定秒数开始播（必须保持在用户手势调用栈内）
function playFrom(seconds) {
  if (!props.audioUrl) return
  const el = audioEl.value
  if (el && el.src && state.value === 'playing') {
    el.currentTime = seconds
    savePosition(seconds, true)
    return
  }
  // 软暂停后同章仍在元素上：就地把位置挪过去再播（不走重新加载 + pendingSeek）
  if (hasLoadedCurrentAudio()) { startFromLoaded(seconds); return }
  startStaticAudio(seconds)
}

// ---- 云端音色就绪 → 就地热切（第 17 步块 D-3）----
//
// 场景：这一章本来只能用浏览器朗读，用户点了「生成这一章」正在听浏览器朗读；云端音频
// 刚就绪 —— 把音源换成云端音色，**位置按段落接**。判据 2 只要段落级：Web Speech 给不出
// 「当前句在整章音频里的秒数」，段内接位做不到，判据也不要求。
//
// 顺序是刻意的（① 静音起播 → ② 起来了再停朗读 → ③ 开声）：
//   · 热切不在用户手势里 —— 非静音 play() 在 iOS/Safari 会被拦；静音起播各浏览器都放行；
//   · 起不来就**什么都不动**（朗读照旧接着念），绝不把用户丢进静音或空白；
//   · 停朗读放在起播之后，两段声音最多重叠几十毫秒。

/** 等 el.duration 可用（热切要按秒定位；play() 已 resolve 时通常早就有值了） */
function waitForMetadata(el, ms = 3000) {
  if (Number.isFinite(el.duration) && el.duration > 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); el.removeEventListener('loadedmetadata', done); resolve() }
    const timer = setTimeout(done, ms)
    el.addEventListener('loadedmetadata', done)
  })
}

/** 正在朗读时念到哪一段（整章字符起点 → 段 id）。**没在朗读 → null**（调用方据此跳过热切）。 */
function ttsParagraphId() {
  if (source.value !== 'Browser TTS') return null
  if (state.value !== 'playing' && state.value !== 'loading') return null
  return paragraphIdAt(props.paragraphStarts, spokenOffset)
}

/**
 * @param {number} seconds 该段在云端音频里的起始秒（0 / NaN → 从头）
 * @returns {Promise<boolean>} 真切过去了才 true
 */
async function hotSwitch(seconds) {
  if (ttsFallbackBlocked.value) return false
  const el = audioEl.value
  if (!el || !props.audioUrl) return false
  const wasTts = source.value === 'Browser TTS'
  const mySid = ++sessionId // 让在途的旧加载守卫失效
  clearLoadTimer()
  const target = Number.isFinite(seconds) && seconds > 0 ? seconds : 0

  el.muted = true
  playingIds = { bookId: props.bookId, chapterId: props.chapterId }
  el.src = props.audioUrl
  try {
    await el.play()
  } catch (err) {
    el.muted = false
    playingIds = null
    console.error('Cloud audio hot-switch failed:', err.name, err.message)
    return false
  }
  if (mySid !== sessionId) { el.muted = false; return false } // 期间用户自己切章/停了

  await waitForMetadata(el)
  if (target > 0 && target < (el.duration || Infinity) - 3) el.currentTime = target
  el.muted = false
  if (wasTts) stopBrowserTTS() // 起来了才停朗读
  state.value = 'playing'
  source.value = 'Cloud voice'
  currentTime.value = el.currentTime
  startClock() // P2′：热切完成后同样走 rAF 帧级时钟
  savePosition(el.currentTime, true)
  try {
    setupMediaSession()
    safeSetPlaybackState('playing')
    updatePositionState(true)
  } catch { /* 锁屏增强不影响播放 */ }
  emit('time', el.currentTime)
  return true
}

// `useBrowserTTS` 也放出来：生成面板（第 17 步块 D）失败时要能直接退回浏览器朗读，
// 与播放器自己那颗「Use Browser TTS」按钮走的是同一条路。
// `hotSwitch` / `ttsParagraphId` 归块 D-3：ReaderView 拿前者换音源、拿后者问「念到哪段了」。
defineExpose({ playFrom, stop: stopAll, useBrowserTTS, hotSwitch, ttsParagraphId })

// ---- audio element events ----
// 区分两类 error：加载期（404 等 → 亮出兜底按钮）vs 播放期（当作结束）。
// stopAll() 里 removeAttribute('src') 后即使个别浏览器触发 error，state 已是 idle，直接忽略。

function onAudioEnded() {
  stopClock() // P2′：放完立刻停 rAF
  // 写成 0 而不是删掉键（ENDED_POSITION_SEC = 0）：删键只是本机行为，同步层看不到「已经听完」，
  // 另一台设备会一直保留它那边的非零位置。写 0 才是一次可比较的「回到开头」。
  savePosition(ENDED_POSITION_SEC, true)
  // 保持 paused 状态而非 none → 锁屏 play 按钮仍可用，用户可重播本章（Q5 fix）
  safeSetPlaybackState('paused')
  if (state.value === 'playing') stopAll()
  // 断章续播：只把「本章放完了」这件事交回上层。组件自己不判断下一章 ——
  // 它不知道章表，也不知道下一章有没有音频。
  emit('ended')
}

function onAudioError() {
  if (state.value === 'loading') {
    state.value = 'error'
    source.value = '找不到音频，请改用浏览器朗读'
  } else if (state.value === 'playing') {
    safeSetPlaybackState('paused') // Issue D fix
    stopAll()
  }
}

// ---- manual browser TTS fallback (user clicks button) ----

function useBrowserTTS() {
  if (ttsFallbackBlocked.value) return // 前置/后置章连浏览器朗读兜底也不给
  stopAll()
  startBrowserTTS()
}

function startBrowserTTS() {
  if (ttsFallbackBlocked.value) return
  teardownMediaSession() // Browser TTS 锁屏不可靠，清除旧的 MP3 锁屏信息
  if (!('speechSynthesis' in window)) {
    state.value = 'error'
    source.value = '浏览器不支持朗读'
    return
  }

  const text = props.chapterText?.trim()
  if (!text) return

  const mySid = ++browserSessionId

  // chunk text into sentences ≤ CHUNK_MAX chars each
  const sentences = text.match(/[^.!?\n]+[.!?\n]+/g) || [text]
  const chunks = []
  for (const s of sentences) {
    const t = s.trim()
    if (!t) continue
    if (t.length <= CHUNK_MAX) { chunks.push(t); continue }
    const words = t.split(/\s+/)
    let cur = ''
    for (const w of words) {
      const cand = cur ? cur + ' ' + w : w
      if (cand.length > CHUNK_MAX && cur.length > 0) { chunks.push(cur); cur = w }
      else cur = cand
    }
    if (cur) chunks.push(cur)
  }
  if (chunks.length === 0) chunks.push(text)
  // 热切要按段落定位：先把「每个 chunk 落在原文哪儿」算出来（精确，见 ttsChunks.js）
  chunkStarts = chunkOffsets(text, chunks)
  spokenOffset = chunkStarts[0] || 0

  let idx = 0
  state.value = 'playing'
  source.value = 'Browser TTS'

  function speakNext() {
    if (mySid !== browserSessionId || idx >= chunks.length) {
      if (mySid === browserSessionId && idx >= chunks.length) stopBrowserTTS()
      return
    }

    const chunk = chunks[idx].trim()
    if (!chunk) { idx++; speakNext(); return }

    chunkDone = false
    const utt = new SpeechSynthesisUtterance(chunk)
    utt.lang = 'en-US'
    utt.rate = 0.9

    utt.onstart = () => {
      spokenOffset = chunkStarts[idx] || 0
      clearTimers()
      resumeTimer = setInterval(() => {
        if (mySid !== browserSessionId) { clearTimers(); return }
        if (speechSynthesis.paused) speechSynthesis.resume()
      }, 200)
    }

    utt.onend = () => {
      if (chunkDone) return; chunkDone = true
      clearTimers()
      if (mySid === browserSessionId) { idx++; speakNext() }
    }

    utt.onerror = (e) => {
      if (e.error === 'canceled' || e.error === 'interrupted') return
      if (chunkDone) return; chunkDone = true
      clearTimers()
      if (mySid === browserSessionId) {
        setTimeout(() => { if (mySid === browserSessionId) { idx++; speakNext() } }, 300)
      }
    }

    speechSynthesis.speak(utt)

    // poll fallback: advance even if onend never fires (iOS Safari)
    const estMs = Math.max(3000, chunk.length * 50)
    const start = Date.now()
    pollTimer = setInterval(() => {
      if (mySid !== browserSessionId) { clearTimers(); return }
      const elap = Date.now() - start
      if (!speechSynthesis.speaking && elap > 1000) {
        if (chunkDone) return; chunkDone = true
        clearTimers()
        if (mySid === browserSessionId) { idx++; speakNext() }
        return
      }
      if (elap > estMs + 5000) {
        if (chunkDone) return; chunkDone = true
        clearTimers()
        speechSynthesis.cancel()
        if (mySid === browserSessionId) { idx++; speakNext() }
      }
    }, 500)
  }

  speakNext()
}

function stopBrowserTTS() {
  browserSessionId++
  clearTimers()
  if ('speechSynthesis' in window) speechSynthesis.cancel()
  if (state.value === 'playing') state.value = 'idle'
}

function clearTimers() {
  if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

// ---- stop everything ----

function stopAll() {
  // 暂停时保持 handlers 存活 → 用户可从锁屏恢复播放（Q5 fix）
  safeSetPlaybackState('paused')
  sessionId++
  clearLoadTimer()
  clearPendingSeek() // P2′：尚未触发的恢复续播回调一并撤掉
  stopClock()
  // 注意：stopBrowserTTS() 会把 state 从 playing 改成 idle，所以要在它之前取“是否在播”
  const el = audioEl.value
  const wasPlaying = isElementPlaying({
    hasSrc: !!(el && el.src), paused: !!(el && el.paused), ended: !!(el && el.ended),
  })
  stopBrowserTTS()
  // 手动停止 / 切章 / 换书时存一次进度。键取自 playingIds 而不是 props：
  // 切章是 props 先更新、随后才走到这里，读 props 会把旧章位置记到新章头上。
  // 这里也是「动作结束」的时刻，所以顺带安排一次同步推送。
  // 不变量（§8.5.3）：判据要认 stopBrowserTTS 之前取的 wasPlaying 快照。
  if (el && playingIds && shouldPersistOnStop({
    hasSrc: !!el.src, ended: el.ended, currentTime: el.currentTime, state: state.value, wasPlaying,
  })) {
    saveAt(playingIds.bookId, playingIds.chapterId, el.currentTime, true)
  }
  playingIds = null
  state.value = 'idle'
  currentTime.value = 0
  duration.value = 0
  dragging = false
  if (el) {
    el.pause()
    el.removeAttribute('src')
  }
  emit('time', -1)
}

// ---- lifecycle ----

function onVisibility() {
  const el = audioEl.value
  if (!el) return
  if (document.visibilityState === 'hidden') {
    stopClock() // P2′：后台不跑 rAF
    if (shouldPersistOnHidden({
      hasSrc: !!el.src, paused: el.paused, ended: el.ended,
      currentTime: el.currentTime, hasIdentity: !!playingIds,
    })) {
      saveAt(playingIds.bookId, playingIds.chapterId, el.currentTime, true)
    }
    return
  }
  syncPlaybackFromElement()
  if (state.value === 'playing') startClock() // 回前台恢复 rAF 时钟
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibility)
})

onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibility)
  stopAll() // 内部已 stopClock／clearPendingSeek
  teardownMediaSession() // 组件销毁时彻底清理锁屏控件
})
</script>

<style scoped>
.audio-el {
  position: fixed;
  left: -9999px;
  top: 0;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
.audio-player {
  display: flex;
  flex-direction: column;
  padding: 10px 16px;
  padding-bottom: max(10px, env(safe-area-inset-bottom));
  background: var(--paper);
  border-top: 1px solid var(--paper-line);
  /* 定位交给 ReaderView 的 .bottom-dock（2026-10-07 Ferrari 裁 A）：生成入口与面板要长在
     播放器正上方，三件必须在**同一个** fixed 容器里排队 —— 各自 fixed 就叠不到一起。 */
  box-shadow: 0 -2px 8px rgba(0,0,0,0.08);
}

.play-btn {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  box-shadow: var(--btn-shadow);
  border: none;
  background: var(--pine);
  color: var(--paper);
  font-size: 18px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: transform 0.15s;
}

.play-btn:hover {
  transform: scale(1.05);
}

.play-btn:disabled {
  opacity: 0.6;
}

/* 上一首／下一首：只在音频章队列内跳，禁用态比播放按钮更淡（无上一首/下一首可走） */
.track-btn {
  width: 44px;
  height: 44px;
  border: none;
  border-radius: 50%;
  background: none;
  color: var(--pine);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.track-btn:hover:not(:disabled) {
  background: var(--paper-surface);
}

.track-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.spinner-sm {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(251, 247, 236, 0.35);
  border-top-color: var(--paper);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.audio-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
}

.audio-label {
  font-size: 14px;
  font-weight: 500;
  font-family: var(--font-display);
  color: var(--paper-ink);
}

.track-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.audio-source {
  font-size: 12px;
  color: var(--paper-muted);
}

.audio-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.seek-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

.seek-time {
  font-size: 12px;
  color: var(--paper-muted);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.seek-bar {
  flex: 1;
  height: 4px;
  -webkit-appearance: none;
  appearance: none;
  background: var(--paper-line);
  border-radius: 2px;
  cursor: pointer;
}

.seek-bar::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--pine);
  border: none;
}

.seek-bar::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border: none;
  border-radius: 50%;
  background: var(--pine);
}

.fallback-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  font-size: 12px;
  padding: 0 12px;
  border: 1px solid var(--pine);
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--pine);
  cursor: pointer;
  white-space: nowrap;
}

.fallback-btn:hover {
  background: var(--pine);
  color: var(--paper);
}

.track-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
</style>
