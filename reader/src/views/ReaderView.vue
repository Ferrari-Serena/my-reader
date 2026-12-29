<template>
  <div class="reader-view" :style="[settingsCssVars, dockVars]">
    <!-- 一行顶栏（线框 v0.2 · 屏 2 / UI-02）：← 书架 ／ 章名 · 共 N 章 ／ 笔记 ／ Aa。
         四个兜底分支共用这一条 —— 加载、缺书、错误时也留得住退路，不会困在阅读页。 -->
    <header class="reader-topbar">
      <router-link to="/books" class="topbar-back" title="返回书架">← 书架</router-link>
      <div class="topbar-title" :title="topbarTitle">{{ topbarTitle }}</div>
      <!-- 目录入口（唯一入口）：打开 TocSheet 遮罩（章节列表来自真实 chapters 表） -->
      <button
        v-if="chapters.length"
        class="topbar-btn"
        title="目录"
        aria-haspopup="dialog"
        @click="tocOpen = true"
      >目录</button>
      <!-- B＋C：一行顶栏，次级操作收进「更多」；单章书不显示「整本播放」（没有意义）。 -->
      <div v-if="hasMoreActions" class="topbar-more" @keydown.esc.stop="closeMore">
        <button
          ref="moreBtn"
          class="topbar-btn topbar-dots"
          title="更多"
          aria-haspopup="menu"
          aria-controls="reader-more-menu"
          :aria-expanded="moreOpen ? 'true' : 'false'"
          @click="toggleMore"
        >⋯</button>
        <div
          v-if="moreOpen"
          id="reader-more-menu"
          ref="moreMenu"
          class="topbar-menu"
          role="menu"
          @keydown.esc.stop="closeMore"
        >
          <button
            v-if="audioQueueSize > 1"
            class="topbar-menu-item"
            role="menuitem"
            title="从第一章音频连续播放（跳过无音频章）"
            @click="runMore(playWholeBook)"
          >播放整本（{{ audioQueueSize }} 章）</button>
          <button
            v-if="audioQueueSize > 1 && audioQueueIndex >= 0"
            class="topbar-menu-item"
            role="menuitem"
            title="从当前章开始连续播放（跳过无音频章）"
            @click="runMore(playFromCurrent)"
          >从本章播</button>
          <button
            v-if="currentChapter && !isImageBook"
            class="topbar-menu-item"
            role="menuitem"
            title="划线笔记"
            aria-haspopup="dialog"
            @click="runMore(openNotesPanel)"
          >笔记 <span class="topbar-count">{{ bookNotes.length }}</span></button>
          <button
            v-if="currentChapter && !isImageBook"
            class="topbar-menu-item aa-btn"
            role="menuitem"
            title="阅读设置"
            aria-haspopup="dialog"
            @click="runMore(openSettings)"
          >Aa <span class="topbar-count">阅读设置</span></button>
        </div>
      </div>
      <div v-if="moreOpen" class="topbar-menu-backdrop" @click="closeMore"></div>
    </header>

    <!-- 目录遮罩（产品方案 v1 §3.3）：独立组件 TocSheet；进度并入遮罩头部，不再单画进度行。 -->
    <TocSheet
      v-if="tocOpen"
      :book-title="bookTitle"
      :toc-items="tocItems"
      :current-index="tocCurrentIndex"
      :total="tocItems.length"
      :book-progress="bookProgress"
      :missing-audio="tocNoAudio"
      @jump="jumpToTocChapter"
      @close="tocOpen = false"
    />

    <!-- Loading -->
    <div v-if="loading" class="loading-state">
      <div class="spinner"></div>
      <p>正在加载书籍…</p>
    </div>

    <!-- 缺书（第 9 步 9.4）：正文不在本机 / 取不到，但笔记在 —— 排在 error 前，先认这一支 -->
    <div v-else-if="missingBook" class="missing-state">
      <p class="missing-title">《{{ missingTitle }}》还不在本机</p>
      <p class="missing-body">
        你有 {{ bookNotes.length }} 条划线笔记同步到了这台设备，但书的正文不出设备 ——
        导入同一本书（同一份文件）后，划线会自动接上，不用重新划。
      </p>
      <div class="missing-actions">
        <button class="missing-btn" @click="openNotesPanel">笔记 {{ bookNotes.length }}</button>
        <router-link class="missing-btn" to="/import" title="导入同一份文件才能接上">去导入</router-link>
      </div>
      <p class="missing-why">{{ error }}</p>
    </div>

    <!-- Error -->
    <div v-else-if="error" class="error-state">
      <p>{{ error }}</p>
      <button @click="loadBook">重试</button>
    </div>

    <!-- Reader -->
    <template v-else-if="currentChapter">
      <!-- 图片书：1 图 1 页；保留滚动 ＋ 章节翻页（滑动手势沿用 onTouch*） -->
      <div v-if="isImageBook" class="page-stage image-stage">
        <article
          class="chapter-content"
          @click="onChapterClick"
          @mouseup="onTextMouseUp"
          @touchstart.passive="onTouchStart"
          @touchend.passive="onTouchEnd"
        >
          <div class="image-page" ref="imageContainerRef">
            <img
              :src="imageUrl"
              :width="imageWidth"
              :height="imageHeight"
              class="page-image"
              @load="onImageLoad"
              alt="页面图片"
            />
            <!-- Image word tooltip -->
            <div
              v-if="imageWord"
              class="image-word-tooltip"
              :style="tooltipStyle"
            >
              <span class="tooltip-word">{{ imageWord }}</span>
              <button class="tooltip-btn" @click.stop="speakImageWord" title="发音">&#x1f50a;</button>
              <button class="tooltip-btn" @click.stop="addImageWordToVocab" title="加入生词本">+ 生词本</button>
            </div>
          </div>
          <!-- Page jumper -->
          <div class="page-jumper">
            <button @click="prevChapter" :disabled="currentChapterIndex <= 0" class="jumper-btn">&larr;</button>
            <span class="jumper-label">页</span>
            <input
              type="number"
              :value="currentPageNumber"
              @keydown.enter="jumpToPage($event)"
              :min="1"
              :max="totalPages"
              class="page-input"
            />
            <span class="jumper-label">/ {{ totalPages }}</span>
            <button @click="nextChapter" :disabled="currentChapterIndex >= chapters.length - 1" class="jumper-btn">&rarr;</button>
          </div>
        </article>
        <!-- 正文末章节切换（产品方案 v1 §3.3）：图片书保留；文本模式由翻页条取代 -->
        <nav class="chapter-switch" aria-label="章节切换">
          <button
            type="button"
            class="chapter-switch-btn"
            :disabled="currentChapterIndex <= 0"
            @click="prevChapter"
          >← 上一章</button>
          <button
            type="button"
            class="chapter-switch-btn"
            :disabled="currentChapterIndex >= chapters.length - 1"
            @click="nextChapter"
          >下一章 →</button>
        </nav>
      </div>

      <!-- 文本模式（阅读器 v2 P3 · §8.5.5）：一屏一页 · CSS multicol 分页 -->
      <div v-else class="page-stage">
        <div ref="pageViewportRef" class="page-viewport">
          <div ref="pageClipRef" class="page-clip">
            <article
              ref="pageFlowRef"
              class="chapter-content page-flow"
              @click="onChapterClick"
              @mouseup="onTextMouseUp"
              @touchend.passive="onTextTouchEnd"
            >
              <h2 class="chapter-title">{{ currentChapter.title }}</h2>
              <p
                v-for="para in currentChapter.paragraphs"
                :key="para.id"
                :id="'para-' + para.id"
                :class="['paragraph', { 'playing-para': !hasSentenceTimings && para.id === playingParaId, 'flash-para': para.id === flashParaId, 'note-lost': !!paraLostNotes(para.id) }]"
                :title="paraLostTitle(para.id)"
              >
                <button
                  v-if="paraStart(para.id) !== null"
                  class="para-play"
                  title="从这里播放"
                  @click.stop="playFromPara(para.id)"
                >&#x25b6;</button>
                <template v-for="seg in paraSegments(para)" :key="para.id + ':' + seg.key">
                  <span class="sentence" :data-seg="seg.key" :class="{ 'playing-sentence': isPlayingSentence(para.id, seg) }">
                    <span
                      v-for="tok in seg.tokens" :key="para.id + '-' + tok.wi"
                      :class="['word', noteMarkClass(para.id, tok.wi), Object.fromEntries(
                        [...(paraWordTags[para.id]?.get(tok.wi) || [])].map(t => [t, true])
                      )]"
                      :data-word="tok.word.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').toLowerCase()"
                      :data-para="para.id"
                      :data-idx="tok.wi"
                    >{{ tok.word }}</span>
                  </span>
                </template>
              </p>
            </article>
          </div>
        </div>
        <!-- 翻页条（底部页码/按钮）：左右滑动 · 键盘 · 空白边距点按见 usePagination -->
        <nav class="page-bar" aria-label="翻页">
          <button type="button" class="page-btn page-prev" :disabled="pageAtStart" @click="turnPage(-1)" aria-label="上一页">‹</button>
          <span class="page-label" data-page-label>{{ pageLabel }}</span>
          <button type="button" class="page-btn page-next" :disabled="pageAtEnd" @click="turnPage(1)" aria-label="下一页">›</button>
        </nav>
      </div>

      <!-- 底部停靠区（2026-10-07 Ferrari 裁 A；2026-10-08 第 17 步块 D-1 收窄）：只剩播放器条 ——
           章内生成入口与生成面板都**撤出阅读器**（D21-b：入口只在 My Books 页）。容器高度由
           ResizeObserver 写进 --dock-h，正文据此留白，免得最后几行被压住。 -->
      <div ref="bottomDockRef" class="bottom-dock">
        <AudioPlayer
          ref="audioPlayerRef"
          :chapter-text="currentChapterText"
          :audio-url="currentAudioUrl"
          :has-audio="currentChapterHasAudio"
          :no-audio-reason="chapterNoAudioReason"
          :book-id="bookId"
          :chapter-id="currentChapter?.id || ''"
          :book-title="bookTitle"
          :chapter-title="currentChapter?.title || ''"
          :cloud-pending="cloudGenerating"
          :paragraph-starts="chapterParagraphStarts"
          :has-prev="hasPrevTrack"
          :has-next="hasNextTrack"
          @time="onAudioTime"
          @next-track="onAudioNextTrack"
          @prev-track="onAudioPrevTrack"
          @ended="onChapterAudioEnded"
        />
      </div>
    </template>

    <!-- 划词浮条（第 9 步 9.1）：选中 -> 查词／朗读／选色划到词边界。
         查词复用正文点词的同一套六态查询（openWordLookup），朗读走 useTTS。 -->
    <div
      v-if="noteBar.show"
      class="note-bar"
      role="toolbar"
      aria-label="选中文本操作"
      :style="{ left: noteBar.x + 'px', top: noteBar.y + 'px' }"
      @mousedown.prevent
    >
      <button class="note-bar-btn note-bar-action" title="查所选词" @click="lookupSelection">查词</button>
      <button class="note-bar-btn note-bar-action" title="朗读所选文本" @click="speakSelection">朗读</button>
      <span class="note-bar-sep"></span>
      <span class="note-bar-label">划线</span>
      <button
        v-for="c in NOTE_COLORS" :key="c"
        class="note-color" :class="'c-' + c" :title="c"
        @click="startNote(c)"
      ></button>
      <span class="note-bar-sep"></span>
      <button class="note-bar-btn" @click="startNote(DEFAULT_NOTE_COLOR)">＋ 笔记</button>
    </div>

    <NotesPanel
      :open="notesPanelOpen"
      :groups="notesPanelGroups"
      :total="bookNotes.length"
      :missing="missingBook"
      :missing-title="missingTitle"
      @close="closeNotesPanel"
      @jump="jumpToNote"
      @edit="onPanelEdit"
      @remove="onPanelRemove"
    />

    <NoteEditor
      :open="noteEditorOpen"
      :mode="noteDraft?.mode || 'new'"
      :quote="noteDraft?.quote || ''"
      :text="noteDraft?.text || ''"
      :color="noteDraft?.color || DEFAULT_NOTE_COLOR"
      :status="noteDraft?.status || ''"
      @save="saveNote"
      @delete="deleteNote"
      @close="closeNoteEditor"
    />

    <ReadingSettings
      :open="settingsOpen"
      :settings="readerSettings"
      :phrase-consent-enabled="PHRASE_CONSENT_UI_READY"
      @close="settingsOpen = false"
      @change="onChangeSetting"
      @reset="onResetSettings"
      @clear-phrase-cache="onClearPhraseCache"
    />

    <WordPopup
      v-if="selectedWord"
      :word="selectedWord"
      :dict-entry="dictEntry"
      :lookup-state="lookupState"
      :zh-reason="zhReason"
      :is-saved="isSelectedSaved"
      :phrase-info="selectedPhrase"
      @close="closeWordPopup"
      @correct-sense="onCorrectSense"
      @add-vocab="onAddVocab"
      @remove-vocab="onRemoveVocab"
      @speak="onSpeakAction"
      @online="onOnlineAction"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import TocSheet from '../components/TocSheet.vue'
import AudioPlayer from '../components/AudioPlayer.vue'
import WordPopup from '../components/WordPopup.vue'
import { useVocabulary } from '../composables/useVocabulary'
import { usePhrases } from '../composables/usePhrases'
import { usePhraseAnnotations } from '../composables/usePhraseAnnotations.js'
import {
  resolvePhraseSenseWithAnnotation,
  spanContainsToken,
  sentenceContextForToken,
  phraseAnchor,
} from '../utils/phraseSolve.js'
import { cloudNeeded, createCloudRequestPool, clearCloudCache, readCorrection, writeCorrection } from '../utils/phraseCloud.js'
import { scopedStorage } from '../storage/namespace.js'
import { buildDictAlias, resolveDictKey, addEntryForms } from '../utils/dictIndex.js'
import { lookup as lookupZh, normalizeWord } from '../utils/zhDict.js'
import { beginWordLookup, beginPhraseLookup, resolveZhOutcome, resolveOnlineOutcome, deadlineOutcome } from '../utils/zhState.js'
import { setHashWord, zhEnter, zhLookup, zhShown, zhAction } from '../utils/zhEvents.js'
import { isOffline } from '../utils/offline.js'
import { chapterHasAudio, noAudioReason, tocMissingAudio, effectiveRole } from '../utils/audioIndex.js'
import { shouldReadTitle } from '../utils/chapterTitle.js'
import { usePagination } from '../composables/usePagination.js'
import { pageLabelText } from '../utils/pagination.js'
import { normalizeTimings, sentenceAt, sentenceKeyOf } from '../utils/timings.js'
import { buildSentenceSegments } from '../utils/sentences.js'
import { chapterAudioPath, chapterTimingsUrl, fetchCloudIndex, indexUsable } from '../utils/audioCloud.js'
import { GEN_POLL_MS, fetchGenStatus, isChapterPending, chapterGenState, CH_STATE } from '../utils/genApi.js'
import { loadAudioIndex, saveAudioIndex, clearAudioIndex } from '../sync/audioIndexCache.js'
import { buildParagraphStarts } from '../utils/ttsChunks.js'
import { useSync } from '../composables/useSync'
import { useAuth } from '../composables/useAuth'
import { useTTS } from '../composables/useTTS.js'
import { createAudioQueue } from '../composables/useAudioQueue.js'
import { savePosition, loadPosition } from '../composables/useReadingPosition'
import { progressOfBook } from '../utils/readingProgress.js'
import { isBookId } from '../utils/bookId.js'
import { loadBook as loadByoRecord, BookStoreError } from '../storage/index.js'
import ReadingSettings from '../components/ReadingSettings.vue'
import { useReaderSettings } from '../composables/useReaderSettings'
import NoteEditor from '../components/NoteEditor.vue'
import NotesPanel from '../components/NotesPanel.vue'
import { useNotes } from '../composables/useNotes'
import { NOTE_COLORS, DEFAULT_NOTE_COLOR, resolveAnchor, snapToWords, noteMarksForChapter, groupNotesByChapter, noteStatus } from '../utils/notes.js'

const route = useRoute()
const router = useRouter()

// M-W 词典代理 Worker（同源相对路径 /api/*，国内不污染）
const DICT_WORKER = ''

const bookId = computed(() => route.params.bookId)
const chapterId = computed(() => route.params.chapterId)

const loading = ref(true)
const error = ref(null)
const bookTitle = ref('')
const chapters = ref([])
const currentChapter = ref(null)
const currentChapterIndex = ref(0)
const dictionary = ref({})
const audioIndex = ref(null) // audio-index.json；null = 清单未知（按「有音频」兜底）

// Word popup state — lookupState 是六态的唯一来源（dictLoading 布尔已并入枚举）
const selectedWord = ref(null)
const dictEntry = ref(null)
const lookupState = ref('idle')
const zhReason = ref('')
// 动作事件（zh_action）的来源与停留起点；dwell 从 zh_enter 起算
const dictSource = ref('mw')
const popupOpenedAt = ref(0)

// 裸 node 单测读取六态组合（不做组件挂载，见 utils/zhState.js 头注）
defineExpose({ lookupState, dictEntry, zhReason, isOffline })

// zhEvents 的哈希注入：§二·6 归一化在前、SHA-256 在后；原词不出设备。
// crypto.subtle 不可用（非安全上下文）时返回空串，zhEvents 会单条丢弃而不是发原词。
setHashWord(async (input) => {
  try {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return ''
    const bytes = new TextEncoder().encode(normalizeWord(input))
    const digest = await subtle.digest('SHA-256', bytes)
    let hex = ''
    for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0')
    return hex
  } catch {
    return ''
  }
})

// 阅读设置（第 8 步 8.1）：字号 / 行距 / 页宽 / 字体。
// 值 → .reader-view 的内联 CSS 变量；落盘与同步都在 useReaderSettings 里。
const settingsOpen = ref(false)
// 目录遮罩开合（顶栏「目录」是唯一入口，遮罩组件 = TocSheet）
const tocOpen = ref(false)
const {
  settings: readerSettings,
  cssVars: settingsCssVars,
  set: setReaderSetting,
  reset: resetReaderSettings,
} = useReaderSettings()
function onChangeSetting({ key, value }) {
  // 字号/行距/字体/页宽会改排版：先记当前页首词，改完重排停在同一词
  if (key === 'fontSize' || key === 'lineHeight' || key === 'fontFamily' || key === 'pageWidth') {
    const anchor = pagination.captureAnchorEl()
    setReaderSetting(key, value)
    nextTick(() => pagination.relayoutWithAnchor(anchor))
    return
  }
  setReaderSetting(key, value)
}
function onResetSettings() {
  const anchor = pagination.captureAnchorEl()
  resetReaderSettings()
  nextTick(() => pagination.relayoutWithAnchor(anchor))
}

// ── 划线笔记（第 9 步 9.1 / 9.2）────────────────────────────────────
// 锚点 = {paraId, charStart, charEnd}（段内字符偏移），存进 note 记录。
// 选中先「向外扩到词边界」再存 —— 存的即所见，渲染只需判「这个词与范围相交吗」。
const notes = useNotes()
const noteBar = ref({ show: false, x: 0, y: 0 })
const pendingAnchor = ref(null)
const noteDraft = ref(null)
const noteEditorOpen = ref(false)

const chapterNotes = computed(() => notes.forChapter(bookId.value, currentChapter.value?.id || ''))

/**
 * 本章正文的标注图：能定位的 -> 词级着色（`marks`）；对不上的 -> 段落级降级标记（`lost`，9.5）。
 * 判读本身在 utils/notes.js（纯逻辑，可单独断言）。
 */
const chapterMarks = computed(() => (
  isImageBook.value
    ? { marks: {}, lost: {} }
    : noteMarksForChapter(currentChapter.value?.paragraphs, chapterNotes.value)
))

function noteMarkOf(paraId, tokenIdx) {
  const map = chapterMarks.value.marks[paraId]
  return (map && map.get(tokenIdx)) || null
}
function noteMarkClass(paraId, tokenIdx) {
  const n = noteMarkOf(paraId, tokenIdx)
  return n ? 'note-' + n.color : ''
}

/** 该段是否有锚点失效的笔记（有 -> 返回数组，无 -> null）：正文据此打段落级标记 */
function paraLostNotes(paraId) {
  const arr = chapterMarks.value.lost[paraId]
  return (arr && arr.length) ? arr : null
}
function paraLostTitle(paraId) {
  const arr = paraLostNotes(paraId)
  return arr ? arr.length + ' 条划线笔记位置已变动（已按段落定位）—— 打开笔记查看' : null
}

/** 选区一端在段内的字符偏移；段落开头的 ▶ 按钮属于 DOM 但不属于 para.text，要减掉 */
function boundaryOffset(paraEl, node, offset) {
  const r = document.createRange()
  try { r.setStart(paraEl, 0); r.setEnd(node, offset) } catch { return null }
  const btn = paraEl.querySelector('.para-play')
  return Math.max(0, r.toString().length - (btn ? btn.textContent.length : 0))
}

/** 段内字符偏移 → 模板里 split(/(\s+)/) 的 token 下标（选区起点已对齐到词边界） */
function tokenIndexAt(text, charStart) {
  const tokens = text.split(/(\s+)/)
  let pos = 0
  for (let i = 0; i < tokens.length; i++) {
    const end = pos + tokens[i].length
    if (charStart >= pos && charStart < end) return i
    pos = end
  }
  return -1
}

function pickSelection() {
  if (isImageBook.value) return
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return
  const r = sel.getRangeAt(0)
  const startEl = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement
  const paraEl = startEl && startEl.closest ? startEl.closest('p.paragraph') : null
  if (!paraEl || !paraEl.contains(r.endContainer)) return
  const paraId = String(paraEl.id || '').replace(/^para-/, '')
  const para = (currentChapter.value?.paragraphs || []).find(p => p.id === paraId)
  if (!para) return
  const a = boundaryOffset(paraEl, r.startContainer, r.startOffset)
  const b = boundaryOffset(paraEl, r.endContainer, r.endOffset)
  if (a === null || b === null || a >= b) return
  const snap = snapToWords(para.text, a, b)
  if (!snap) return
  pendingAnchor.value = { paraId, charStart: snap.start, charEnd: snap.end, quote: para.text.slice(snap.start, snap.end) }
  const rect = r.getBoundingClientRect()
  // 浮条比旧版宽（多了查词／朗读），按实际按钮数留位；窗口过窄时再夹回可视区
  const barW = 300
  const x = Math.min(Math.max(8, rect.left + rect.width / 2 - barW / 2), Math.max(8, window.innerWidth - barW - 8))
  const y = rect.top > 60 ? rect.top - 46 : rect.bottom + 10
  noteBar.value = { show: true, x, y }
}

function onTextMouseUp() { setTimeout(pickSelection, 0) }
function hideNoteBar() { if (noteBar.value.show) noteBar.value = { ...noteBar.value, show: false } }

function onDocClickHideBar(ev) {
  if (!noteBar.value.show) return
  if (ev.target && ev.target.closest && ev.target.closest('.note-bar')) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) hideNoteBar()
}

function startNote(color) {
  const a = pendingAnchor.value
  if (!a) return
  noteDraft.value = {
    mode: 'new', id: null, quote: a.quote, text: '', color: color || DEFAULT_NOTE_COLOR,
    status: '新划线：第 ' + a.charStart + '–' + a.charEnd + ' 字（已对齐到词边界）'
  }
  noteEditorOpen.value = true
  hideNoteBar()
}

/**
 * 浮条「查词」：把选区的**首个词**交给正文点词的同一套查询（openWordLookup），
 * 词组识别、六态决策、弹窗渲染都不用另写一份 —— 浮条只是第二个入口。
 */
function lookupSelection() {
  const a = pendingAnchor.value
  const para = (currentChapter.value?.paragraphs || []).find(p => p.id === a?.paraId)
  if (!a || !para) return
  const idx = tokenIndexAt(para.text, a.charStart)
  const raw = idx >= 0 ? para.text.split(/(\s+)/)[idx] : ''
  const word = raw.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').toLowerCase()
    || (a.quote.match(/[A-Za-z][A-Za-z'-]*/) || [''])[0].toLowerCase()
  if (!word || word.length < 2) return
  hideNoteBar()
  openWordLookup(word, a.paraId, idx)
}

/** 浮条「朗读」：读选中的原文（不读对齐后的词边界，所见即所读） */
function speakSelection() {
  const a = pendingAnchor.value
  if (!a || !a.quote) return
  useTTS().speak(a.quote)
  hideNoteBar()
}

function paraOfNote(n) {
  const ch = chapters.value.find(c => c.id === n.chapterId)
  return ch ? (ch.paragraphs.find(p => p.id === n.paraId) || null) : null
}

function openNoteEditor(n) {
  if (!n) return
  const para = paraOfNote(n)
  const r = para ? resolveAnchor(para.text, n) : { kind: 'lost' }
  noteDraft.value = {
    mode: 'edit', id: n.id, quote: n.quote, text: n.text, color: n.color,
    status: r.kind === 'ok' ? '位置准确' : (r.kind === 'moved' ? '位置已更新' : '位置已变动（已按段落定位）')
  }
  noteEditorOpen.value = true
}

function closeNoteEditor() { noteEditorOpen.value = false; noteDraft.value = null }

function saveNote({ text, color }) {
  const d = noteDraft.value
  if (!d) return
  if (d.mode === 'edit') {
    notes.update(d.id, { text, color })
  } else {
    const a = pendingAnchor.value
    if (a) {
      notes.add({
        bookId: bookId.value, bookTitle: bookTitle.value, chapterId: currentChapter.value?.id || '',
        paraId: a.paraId, charStart: a.charStart, charEnd: a.charEnd, quote: a.quote,
        text, color
      })
      pendingAnchor.value = null
    }
  }
  closeNoteEditor()
}

function deleteNote() {
  const d = noteDraft.value
  if (d && d.mode === 'edit') notes.remove(d.id)
  closeNoteEditor()
}

// ── 划线笔记列表（第 9 步 9.3）────────────────────────────────────
const notesPanelOpen = ref(false)
const flashParaId = ref(null)
let flashTimer = null

const bookNotes = computed(() => notes.forBook(bookId.value))
/** 按章序分组，并给每条附上锚点判读（跨章也能算：章表里存着每章的段） */
const notesPanelGroups = computed(() =>
  groupNotesByChapter(bookNotes.value, chapters.value).map(g => ({
    ...g,
    notes: g.notes.map(n => ({ ...n, status: noteStatus(chapters.value, n).kind }))
  }))
)

function openNotesPanel() { notesPanelOpen.value = true }
function closeNotesPanel() { notesPanelOpen.value = false }

/** 跳转：换到该笔记所属章（若不同章）再翻到那一段所在页并闪一下 */
function jumpToNote(n) {
  closeNotesPanel()
  const idx = chapters.value.findIndex(c => c.id === n.chapterId)
  if (idx < 0) return
  if (idx !== currentChapterIndex.value) setChapter(idx)
  nextTick(() => {
    requestAnimationFrame(() => {
      const el = document.getElementById('para-' + n.paraId)
      if (!el) return
      pagination.relayout()
      pagination.goToElement(el, { manual: false })
      flashParaId.value = n.paraId
      if (flashTimer) clearTimeout(flashTimer)
      flashTimer = setTimeout(() => { flashParaId.value = null }, 1500)
    })
  })
}

function onPanelEdit(n) { closeNotesPanel(); openNoteEditor(n) }
function onPanelRemove(n) { notes.remove(n.id) }

// ── 缺书（第 9 步 9.4）─────────────────────────────────────────────
// 正文不在本机（BYO 书不出设备 / 书目已下架 / 取不到），但笔记跟着账号同步来了。
// 这时不报「打不开」了事，给一个能看笔记的入口，并标明「本机无法解析」（绝不静默错位）。
const missingBook = ref(false)
const missingTitle = computed(() => {
  const titled = bookNotes.value.find(n => n.bookTitle)
  return titled ? titled.bookTitle : bookId.value
})

// ── 一行顶栏与全书进度（线框 v0.2 · 屏 2 / UI-02）────────────────────
// 顶栏四个兜底分支都在，标题按当前状态给：加载 / 缺书 / 错误 / 正文。
const topbarTitle = computed(() => {
  if (loading.value) return '正在加载…'
  if (missingBook.value) return missingTitle.value
  if (error.value) return '打开失败'
  const ch = currentChapter.value
  if (!ch) return bookTitle.value || '阅读'
  return `${ch.title} · 共 ${chapters.value.length} 章`
})

// 全书已读 = 真实章节表 ＋ 本机存档位置（progressOfBook），再用当前章兜底：
// 刚切到新章时存档还停在上一章，只看存档会少算一章，所以取两者较大的百分比。
// 阅读器 v2 P0：进度分母只算正文章节（effectiveRole，§8.4.1）—— 前置/后置不算「该读的章」。
const bodyChapters = computed(() =>
  chapters.value.filter(ch => effectiveRole(ch, audioIndex.value) === 'body'))
const bookProgress = computed(() => {
  if (!bodyChapters.value.length) return null
  const persisted = progressOfBook(
    { id: bookId.value, chapterIds: bodyChapters.value.map(ch => ch.id) },
    loadPosition,
  )
  const bodyIdx = bodyChapters.value.findIndex(ch => ch.id === currentChapter.value?.id)
  const live = bodyIdx >= 0 ? Math.round((bodyIdx / bodyChapters.value.length) * 100) : 0
  return Math.max(persisted === null ? 0 : persisted, live)
})

// 目录只列真正正文章节（2026-12-26 Ferrari 裁 · §8.2）：前置/后置不进 TOC。
// TocSheet 的下标是「目录内下标」，跳转时映射回全章表下标。
const tocItems = computed(() => bodyChapters.value)
const tocCurrentIndex = computed(() => tocItems.value.findIndex(ch => ch.id === currentChapter.value?.id))

// ---- Image mode ----

const isImageBook = computed(() => {
  return chapters.value.length > 0 && chapters.value[0].image != null
})

const imageContainerRef = ref(null)
const imageWord = ref(null)
const tooltipStyle = ref({})
const imageNaturalWidth = ref(0)
const imageNaturalHeight = ref(0)

const imageUrl = computed(() => {
  if (!isImageBook.value || !currentChapter.value?.image) return ''
  const base = `${import.meta.env.BASE_URL}books/${bookId.value}`
  return `${base}/${currentChapter.value.image.url}`
})

const imageWidth = computed(() => currentChapter.value?.image?.width || 0)
const imageHeight = computed(() => currentChapter.value?.image?.height || 0)

const currentPageNumber = computed(() => {
  const ch = currentChapter.value
  if (!ch?.id) return 1
  const match = ch.id.match(/ch-(\d+)/)
  return match ? parseInt(match[1], 10) : 1
})

const totalPages = computed(() => chapters.value.length)

// 朗读文本 + 「每一段在文本里的字符起点」**同源产出**（第 17 步块 D-3）：热切要靠这张表把
// 「念到哪一段」换成「云端音频里的第几秒」，两者分开算必然漂（标题算不算、段间空格几个）。
const chapterSpeech = computed(() => {
  if (!currentChapter.value || isImageBook.value) return { text: '', starts: [] }
  // 阅读器 v2 P0：标题要不要读由 shouldReadTitle(chapter) 单一口径决定（与 planChapter／probe 同源）。
  // 真标题正文段占第 0 项、id 留空 —— 它没有 timings 条目，热切时按「从章首接」处理；
  // 前置/后置、兜底章、旧书 Page N / Front matter 不拼标题，避免 starts 偏移与云端音频错位。
  const items = []
  if (shouldReadTitle(currentChapter.value)) items.push({ id: '', text: currentChapter.value.title })
  items.push(...currentChapter.value.paragraphs.map(para => ({ id: para.id, text: para.text })))
  return buildParagraphStarts(items)
})
const currentChapterText = computed(() => chapterSpeech.value.text)
const chapterParagraphStarts = computed(() => chapterSpeech.value.starts)

// 音频 URL 两条路（形状不同，不能共用一个前缀）：
//   · 内置书（公版／自产）→ /api/audio/<bookId>/<chapterId>.mp3（**匿名可读**，不动）
//   · BYO 书 → /api/book/<bookId>/audio/<chapterId>.mp3（**账号空间**，需会话；见 utils/audioCloud.js）
const AUDIO_BASE = '/api/audio'
const isByoBook = computed(() => isBookId(bookId.value))
// 账号会话：章内轮询只在「BYO 书 + 已登录」时跑（生成入口与面板已撤出阅读器，见下面 startGenPoll）。
// 与 App.vue 共用同一份单例（useAuth 是 module-level state），这里只取 user。
const { user: authUser } = useAuth()
// 云端音频「生成好了」的世代号：+1 让 mp3／timings 的 URL 变一下，绕开服务端的
// `immutable` 缓存（同一章重新生成过就必须拿新的）。0 时不加查询串 —— 首次加载与 D-1
// 验过的那条 URL 一字不差（服务端只认 pathname，查询串不影响取键）。
const audioVersion = ref(0)
const currentAudioUrl = computed(() => {
  const ch = currentChapter.value
  if (!ch) return ''
  if (!isByoBook.value) return `${AUDIO_BASE}/${bookId.value}/${ch.id}.mp3`
  const v = audioVersion.value
  return chapterAudioPath(bookId.value, ch.id + '.mp3') + (v ? `?v=${v}` : '')
})

// ---- 缺音频降级（0.2b · 口径 i）----
// 清单里没该章 = 有音频；清单整个缺失 = 不妄断，按「有音频」处理（退回旧行为）。
// 阅读器 v2 P0：传入 chapter → 按 effectiveRole 判前置/后置（外置/后置一律无音频、不给播放）。
const chapterNoAudioReason = computed(() =>
  noAudioReason(audioIndex.value, currentChapter.value?.id, currentChapter.value))
const currentChapterHasAudio = computed(() =>
  chapterHasAudio(audioIndex.value, currentChapter.value?.id, currentChapter.value))
const tocNoAudio = computed(() => tocMissingAudio(audioIndex.value))

// ---- 音频章队列（只收「有音频」的章）----
// 播放器的上一首／下一首与「播完自动续播」都走这条队列：无音频章（前置页、未录音）不入队，
// 所以音频导航会跳过它们；正文末章节切换与 TocSheet 仍是全章表，不受影响。
// 队列本体是纯 JS（不响应式），另用两个 ref 把「当前章在不在队列里、队列有多长」
// 带进模板与按钮禁用态；chapters／audioIndex 一变就重建（索引晚到、云端刚生成都算）。
const audioQueue = createAudioQueue()
let audioQueueItems = [] // 与队列同序：{ chapterId, chapterIndex }，chapterIndex 是全章表下标
const audioQueueIndex = ref(-1) // 当前章在队列中的位置；-1 = 当前章没有音频
const audioQueueSize = ref(0)

// B＋C：顶栏「更多」菜单。单章书（audioQueueSize<=1）不显示整本播放。
const moreOpen = ref(false)
const moreBtn = ref(null)
const moreMenu = ref(null)
const hasMoreActions = computed(() => audioQueueSize.value > 1 || (!!currentChapter.value && !isImageBook.value))
function toggleMore() {
  moreOpen.value = !moreOpen.value
  if (moreOpen.value) nextTick(() => moreMenu.value?.querySelector('button')?.focus())
}
function closeMore() {
  if (!moreOpen.value) return
  moreOpen.value = false
  nextTick(() => moreBtn.value?.focus())
}
function runMore(fn) {
  moreOpen.value = false
  fn()
}
function openSettings() { settingsOpen.value = true }

function syncAudioQueueIndex() {
  const id = currentChapter.value?.id || ''
  const pos = id ? audioQueueItems.findIndex(item => item.chapterId === id) : -1
  audioQueueIndex.value = pos
  if (pos >= 0) audioQueue.setIndex(pos)
}

function rebuildAudioQueue() {
  audioQueueItems = chapters.value
    .map((ch, i) => ({ chapterId: ch.id, chapterIndex: i, chapter: ch }))
    .filter(item => chapterHasAudio(audioIndex.value, item.chapterId, item.chapter))
  audioQueue.clear()
  for (const item of audioQueueItems) audioQueue.enqueue(item)
  audioQueueSize.value = audioQueueItems.length
  syncAudioQueueIndex()
}

const hasPrevTrack = computed(() => audioQueueIndex.value > 0)
const hasNextTrack = computed(() =>
  audioQueueIndex.value >= 0 && audioQueueIndex.value < audioQueueSize.value - 1)

watch([chapters, audioIndex], rebuildAudioQueue)
// 用章 id 一起盯：首次载入时「章表到位」的 watcher 可能先于 setChapter 刷新，
// 而 currentChapterIndex 从 0 → 0 不算变化；只看 index 会让队列位置停在 -1。
watch([currentChapterIndex, () => currentChapter.value?.id], syncAudioQueueIndex)

/** 音频队列前进／后退得到的那一首 → 切到它所属的（全章表）章；到头则不动 */
function playQueueItem(item) {
  if (item) setChapter(item.chapterIndex)
}

function onAudioPrevTrack() {
  if (audioQueueIndex.value < 0) return // 当前章不在音频队列里：没有可参照的位置
  playQueueItem(audioQueue.prev())
}

/** 整本播放：从音频章队列第一首起连续播；已在首章则直接开播 */
function playWholeBook() {
  if (!audioQueueSize.value) return
  const first = audioQueueItems[0]
  if (!first) return
  if (currentChapterIndex.value === first.chapterIndex) {
    audioPlayerRef.value?.playFrom(0)
    return
  }
  pendingAutoPlay.value = true
  setChapter(first.chapterIndex)
}

/** 从当前章开始连续播：当前章无音频则顺延到下一个有音频章 */
function playFromCurrent() {
  if (!audioQueueSize.value) return
  if (audioQueueIndex.value >= 0) {
    audioPlayerRef.value?.playFrom(0)
    return
  }
  const next = audioQueueItems.find(item => item.chapterIndex > currentChapterIndex.value)
  if (!next) return
  pendingAutoPlay.value = true
  setChapter(next.chapterIndex)
}

function onAudioNextTrack() {
  if (audioQueueIndex.value < 0) return
  playQueueItem(audioQueue.next())
}

// ---- 段落定位播放（时间表 + 高亮跟随）----

const audioPlayerRef = ref(null)
const pendingAutoPlay = ref(false) // 断章续播：切完章后要自动开播
const audioTimings = ref(null) // 规范化 timings：{ version, duration, paragraphs:{…}, sentences:[…] }（v1 → version 1, sentences:[]）
const audioTime = ref(-1)      // AudioPlayer 回报的当前播放秒数；-1 = 未在播
const timingsCache = {}

async function loadTimings(chId) {
  audioTimings.value = null
  const key = `${bookId.value}/${chId}`
  if (!(key in timingsCache)) {
    try {
      const url = isByoBook.value
        ? chapterTimingsUrl(bookId.value, chId) + (audioVersion.value ? `?v=${audioVersion.value}` : '')
        : `${AUDIO_BASE}/${bookId.value}/${chId}.timings.json`
      // timings 会被“清空后重新生成”覆盖；URL 不变 + 服务端曾给 immutable →
      // 必须绕过 HTTP 缓存，否则手机一直用旧时间表（高亮/滚动全部错位）。
      const res = await fetch(url, { cache: 'no-store' })
      // 阅读器 v2 P2：timings 读侧统一走 utils/timings.js normalizeTimings（v1/v2 同形入口）
      timingsCache[key] = res.ok ? normalizeTimings(await res.json()) : null
    } catch {
      timingsCache[key] = null
    }
  }
  // 防快速切章/换书串台：比完整 key（bookId + chapterId）
  if (key === `${bookId.value}/${currentChapter.value?.id}`) audioTimings.value = timingsCache[key]
}

/**
 * 第 17 步块 D／D-3：这一章的云端音频刚就绪（章内轮询命中，见下面 genPollOnce）。
 * ① 回执里带的就是**合并后的索引** —— 直接落盘，不必再拉一次；
 * ② `audioVersion` +1：URL 变一下，绕开 immutable 缓存 ＋ 让 timings 重拉
 *    （旧那份是「还没有音频」时缓存的 null）；
 * ③ **就地热切**：此刻正用浏览器朗读这一章的话，把音源换成云端音色，位置按**段落**接
 *    （判据 2 只要求段落级；段内接位做不到，理由见 ttsChunks.js 头注）。
 * 没在朗读就不动 —— 下一次按播放走的就是云端音频。
 */
async function onCloudAudioReady({ index, chapterId: chId } = {}) {
  if (index) {
    audioIndex.value = index
    saveAudioIndex(bookId.value, index) // 块 E：本机刚生成的也写进缓存（下次开书首帧即有）
  }
  audioVersion.value += 1
  const id = chId || currentChapter.value?.id || ''
  if (!id) return
  // 就绪的是**别的章**（切章后旧答复才到）→ 只落索引，别拿它去热切当前章
  if (id !== currentChapter.value?.id) return
  // 问播放器「念到哪一段」。没在朗读 → null → 不必热切。
  const pid = audioPlayerRef.value?.ttsParagraphId?.()
  if (pid === null || pid === undefined) return
  delete timingsCache[`${bookId.value}/${id}`]
  await loadTimings(id)
  // 标题段（id 空）→ 0：从章首接；timings 里没这一段 → 不动，让朗读继续
  const sec = pid ? paraStart(pid) : 0
  if (sec === null) return
  // 等一拍，让 `?v=` 那次 URL 变更落到播放器的 prop 上再换源
  await nextTick()
  await audioPlayerRef.value?.hotSwitch?.(sec)
}

// ---- 章内云端状态轮询（第 17 步块 D-1；2026-10-08）----
// 2026-10-07 D21 把生成入口收进 My Books 页之后，阅读器章内那块生成面板也跟着**撤掉**（§13.5
// 处置表「从阅读器章内撤下」）；但「云端音色就绪 → 就地热切」那条**留**（§13.1 判据 1）：点播放
// 仍由浏览器 TTS 起手，这一章在服务端跑完就接过去，位置按段落接。
//
// 轮询从 GenAudioPanel 搬进主包 —— 主包**不许静态引 `src/generate/`**（verify-generate.mjs 的
// 卫生断言），所以走 `utils/genApi.js`（服务端台账：这本书哪几章在排队／在跑）。一次 tick 只问
// **一个**端点，它同时回答两件事：
//   ① 这一章在排队／在跑吗 → 播放器副标题写「· Generating…」（cloudGenerating）；
//   ② 台账说这一章 `done` 了 → 手上这份索引可能还是旧的（别的设备刚生成完／本机缓存旧）
//      ⇒ 再拉**一次**索引确认，命中就 onCloudAudioReady 就地热切。
// 「可以关掉页面，后端继续生成」那句文案的兑现物也在这条路上：状态存服务端任务表、不是前端内存。
const genStatus = ref(null)
/** 这一章此刻在服务端排队／在跑吗（播放器副标题据此写「· Generating…」） */
const cloudGenerating = computed(() => isChapterPending(genStatus.value, currentChapter.value?.id || ''))
let genPollTimer = null
let genPollBusy = false
let genPullKey = '' // 「台账 done ⇒ 拉一次索引」按（书／章）只拉一次：索引坏掉时不会变成死循环

function stopGenPoll() {
  if (genPollTimer) { clearInterval(genPollTimer); genPollTimer = null }
}

/** 索引未知（null）＝**不妄断**：继续轮询（宁可多问一次，也不把「不知道」当「已就绪」） */
const chapterKnownReady = computed(() => {
  const id = currentChapter.value?.id || ''
  if (!id) return true
  // 前置/后置章不提供生成入口（effectiveRole，§8.4.1）：当作「无需等待」，不轮询
  if (effectiveRole(currentChapter.value, audioIndex.value) !== 'body') return true
  if (!audioIndex.value) return false
  return chapterHasAudio(audioIndex.value, id, currentChapter.value)
})

async function genPollOnce() {
  const book = bookId.value
  const id = currentChapter.value?.id || ''
  if (!book || !id || !isByoBook.value || !authUser.value) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return // 后台不空转
  if (chapterKnownReady.value) { stopGenPoll(); return }
  if (genPollBusy) return
  genPollBusy = true
  try {
    const r = await fetchGenStatus(book)
    // 过期答复（已经切章／换书／登出）一律丢弃 —— 别把上一章的状态写到这一章头上
    if (book !== bookId.value || id !== (currentChapter.value?.id || '')) return
    if (!r.ok) return // 401／网络抖动：下个 tick 再来
    genStatus.value = r.data
    // hasAudio 传 false 是刻意的：索引那一路上面单独判过，这里只问「台账的行怎么说」——
    // 行 `done` 就落进 `stale`，正是「台账说好了、手上这份索引还没跟上」那个信号。
    const key = book + '/' + id
    if (chapterGenState(r.data.chapters[id], false) === CH_STATE.stale && genPullKey !== key) {
      genPullKey = key
      const cloud = await fetchCloudIndex(book)
      if (book !== bookId.value || id !== (currentChapter.value?.id || '')) return
      if (cloud.ok && cloud.index && chapterHasAudio(cloud.index, id, currentChapter.value)) {
        await onCloudAudioReady({ index: cloud.index, chapterId: id })
      }
    }
    if (chapterKnownReady.value) stopGenPoll()
  } catch { /* 恒不抛：下个 tick 再来 */ }
  finally { genPollBusy = false }
}

function startGenPoll() {
  stopGenPoll()
  genStatus.value = null // 换书／切章后旧台账立刻失效（别让上一章的行串到这一章）
  genPullKey = ''
  const id = currentChapter.value?.id || ''
  if (!isByoBook.value || !authUser.value || !id || chapterKnownReady.value) return
  genPollOnce() // 立刻问一次 —— 别等 6 s 才知道「生成中」
  genPollTimer = setInterval(genPollOnce, GEN_POLL_MS)
}

// 换书／切章／登录态／索引一变就重判（索引到位前 chapterKnownReady 判不实，所以它也在名单里）
watch(
  [() => bookId.value, () => currentChapter.value?.id, () => authUser.value, () => audioIndex.value],
  startGenPoll,
  { immediate: true }
)
onBeforeUnmount(stopGenPoll)

// 停靠区是 fixed 的，正文底部要按它的**实际高度**留白：撤掉面板后只剩播放器条，但仍不写死高度
// （副标题随状态换行会让条变高）。ResizeObserver 一量就写进 --dock-h（.reader-view 用它）。
const bottomDockRef = ref(null)
const dockH = ref(88)
const dockVars = computed(() => ({ '--dock-h': dockH.value + 'px' }))
let dockRO = null
watch(bottomDockRef, (el) => {
  if (dockRO) { dockRO.disconnect(); dockRO = null }
  if (!el || typeof ResizeObserver === 'undefined') return
  dockRO = new ResizeObserver(() => { dockH.value = el.offsetHeight || 88 })
  dockRO.observe(el)
  dockH.value = el.offsetHeight || 88
})
onBeforeUnmount(() => { if (dockRO) dockRO.disconnect() })

const following = ref(true)

// ---- 分页阅读（阅读器 v2 P3 · §8.5.5）：一屏一页；跟读自动翻页；翻页条/滑动/键盘/边距 ----
const pageViewportRef = ref(null)
const pageClipRef = ref(null)
const pageFlowRef = ref(null)
let pendingLastPage = false // 章首往回翻（跨章）→ 新章落到最后一页
const pagination = usePagination({
  viewportRef: pageViewportRef,
  clipRef: pageClipRef,
  flowRef: pageFlowRef,
  enabled: () => !isImageBook.value && !!currentChapter.value,
  chapterKey: computed(() => currentChapter.value?.id || ''),
  // 用户主动翻页 → 停跟随（起播 / 点段落 ▶ / 回前台恢复跟随时再打开）
  onManualTurn: () => { following.value = false },
  // 章首/章末翻不动 → 跨章 (§8.5.5「章内分页，章首/章末可跨章」)
  onBoundaryTurn: (delta) => {
    if (delta > 0) nextChapter()
    else { pendingLastPage = true; prevChapter() }
  },
})
const pageAtStart = computed(() => pagination.page.value <= 0 && currentChapterIndex.value <= 0)
const pageAtEnd = computed(() => pagination.page.value >= pagination.pages.value - 1 && currentChapterIndex.value >= chapters.value.length - 1)
const pageLabel = computed(() => pageLabelText(pagination.page.value, pagination.pages.value))
function turnPage(delta) { pagination.requestTurn(delta, { manual: true }) }

// 切章后（新 DOM 就位）：先按新章重排到第 0 页；若上一动作是「章首往回翻」→ 落最后一页
watch(() => currentChapter.value?.id, () => {
  nextTick(() => {
    requestAnimationFrame(() => {
      pagination.relayout()
      if (pendingLastPage) {
        pendingLastPage = false
        pagination.goTo(pagination.pages.value - 1, { manual: false })
      }
    })
  })
})

function paraStart(paraId) {
  const t = audioTimings.value?.paragraphs
  const s = t && paraId in t ? t[paraId] : null
  return typeof s === 'number' && Number.isFinite(s) ? s : null
}

function playFromPara(paraId) {
  if (!currentChapterHasAudio.value) return // 前置/后置/无音频章不给点播
  const s = paraStart(paraId)
  if (s !== null) {
    following.value = true
    audioPlayerRef.value?.playFrom(s)
  }
}

function onAudioTime(t) {
  if (t >= 0 && audioTime.value < 0) following.value = true
  audioTime.value = t
}

const sortedStarts = computed(() => {
  const t = audioTimings.value?.paragraphs
  if (!t) return []
  return Object.entries(t)
    .filter(([, s]) => typeof s === 'number' && Number.isFinite(s))
    .map(([id, s]) => ({ id, s }))
    .sort((a, b) => a.s - b.s)
})

const playingParaId = computed(() => {
  if (audioTime.value < 0 || !sortedStarts.value.length) return null
  let cur = null
  for (const e of sortedStarts.value) {
    if (e.s <= audioTime.value) cur = e.id
    else break
  }
  return cur
})

// ---- 句级高亮（阅读器 v2 P2 · §8.5.4；timings v2 提供 sentences 时启用，v1 兜底段落级）----
const hasSentenceTimings = computed(() =>
  Array.isArray(audioTimings.value?.sentences) && audioTimings.value.sentences.length > 0)
const sentenceRangesByPara = computed(() => {
  const map = {}
  for (const s of audioTimings.value?.sentences || []) {
    if (!s || !s.paraId) continue
    ;(map[s.paraId] || (map[s.paraId] = [])).push(s)
  }
  return map
})
// 段落 token → 句子段（DOM：<p><button.para-play>▶</button><span.sentence><span.word>…</span></span></p>）
// v1 无 sentence timings 时也按本地句子切分段（结构与 v2 一致，但没有高亮）。
const paraSegmentsMap = computed(() => {
  const out = {}
  for (const para of currentChapter.value?.paragraphs || []) {
    out[para.id] = buildSentenceSegments(para.text, sentenceRangesByPara.value[para.id] || [])
  }
  return out
})
const currentSentence = computed(() => {
  if (audioTime.value < 0 || !hasSentenceTimings.value) return null
  return sentenceAt(audioTimings.value?.sentences, audioTime.value)
})
const currentSentenceKey = computed(() => sentenceKeyOf(currentSentence.value))

function paraSegments(para) {
  return paraSegmentsMap.value[para.id] || []
}

function isPlayingSentence(paraId, seg) {
  return currentSentenceKey.value !== '' && currentSentenceKey.value === `${paraId}:${seg.charStart}:${seg.charEnd}`
}

// 跟读自动翻页（§8.5.5）：跟随开着且正在放 → 「当前句起点所在页」≠ 当前页就翻过去。
// 句级（timings v2）按句起点；v1 兜底按段落起点。跨页句：按句起点所在页（下一句起点落新页再翻）。
function followTargetEl() {
  if (hasSentenceTimings.value && currentSentence.value) {
    const s = currentSentence.value
    const paraEl = document.getElementById('para-' + s.paraId)
    if (!paraEl) return null
    return paraEl.querySelector(`.sentence[data-seg="${s.charStart}:${s.charEnd}"]`) || paraEl
  }
  if (playingParaId.value) return document.getElementById('para-' + playingParaId.value)
  return null
}
function followNow() {
  if (!following.value || audioTime.value < 0) return
  const el = followTargetEl()
  if (el) pagination.followToElement(el)
}
watch([currentSentenceKey, playingParaId], followNow)
watch(following, (on) => { if (on) followNow() })

// ---- 阅读进度持久化 ----

/** 当前页第一个可见段落的 index（保存阅读位置用；分页版）。图片模式返回 0。 */
function getCurrentParagraphIndex() {
  if (isImageBook.value) return 0
  return pagination.currentParagraphIndex()
}

function saveCurrentPosition() {
  if (!currentChapter.value) return
  const pos = pagination.currentPosition()
  savePosition(bookId.value, currentChapter.value.id, pos.paragraphIndex, pos.paraChar)
}

/** 等这一章渲染/分页完，翻到第 n 段（＋可选段内字符偏移）所在页（分页版） */
function scrollToParagraph(chapterIndex, paragraphIndex, paraChar = null) {
  if (isImageBook.value) return
  if (paragraphIndex <= 0 && !(typeof paraChar === 'number' && paraChar > 0)) return
  nextTick(() => {
    requestAnimationFrame(() => {
      pagination.relayout()
      pagination.goToParagraphIndex(paragraphIndex, { manual: false, paraChar })
    })
  })
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') saveCurrentPosition()
  // 回前台：正在听就恢复跟随（跟读自动翻页立即对到当前句所在页）
  else if (audioTime.value >= 0) following.value = true
}

// ---- 远程阅读位置（别的设备读到哪了）----
// 首屏不等同步：同步超时是 8 秒，等内容到了再渲染等于每次冷启动都可能卡满 8 秒。
// 所以先用本地位置渲染，远程位置随后到达时——且用户还没动过——才跟随过去。

let userTouched = false // 普通变量即可：只在 watch 回调里读，不需要响应式
function markTouched() { userTouched = true }

const sync = useSync()

// 进来时 URL 里就带着章节 → 用户是特意来的，远程位置不该抢。
// 必须记在 loadBook 里而不是当场读 chapterId：setChapter 自己会 router.replace 回填章节参数，
// 加载完之后那个值永远是真的，拿它当判据等于这段逻辑永远不执行。
let explicitChapterOnLoad = false

watch(() => sync.progressRevision.value, () => {
  if (userTouched || loading.value || !currentChapter.value) return
  if (explicitChapterOnLoad) return
  const saved = loadPosition(bookId.value)
  if (!saved || saved.chapterId === currentChapter.value.id) return
  const idx = chapters.value.findIndex(c => c.id === saved.chapterId)
  if (idx < 0 || idx === currentChapterIndex.value) return
  // record:false —— 这次跳转是远程位置驱动的。照常记录会拿本地旧位置打上「现在」
  // 的时间戳，等于把刚落地的远程位置立刻盖掉再回推，两边都跟着错。
  setChapter(idx, { record: false })
  scrollToParagraph(idx, saved.paragraphIndex, saved.paraChar)
})

// ---- 生词本 ----

const vocab = useVocabulary()
vocab.init().catch(() => {})

// ---- 词组词典（懒加载：只在阅读页触发，加载失败静默降级为纯绿点线）----

const phrases = usePhrases()
phrases.init().catch(() => {}) // 加载失败静默降级（WordPopup 走词典义）
const phraseAnnotations = usePhraseAnnotations()

// ---- 词典表面形别名表（实现在 utils/dictIndex.js，纯函数、可单测）----

let dictAlias = new Map() // 表面形 → 词条 key
const resolveKey = (word) => resolveDictKey(word, dictionary.value, dictAlias)

/**
 * 当前章词组 spans（按章缓存一次扫描，供高亮与点击共用同一口径）。
 * 值：paraId → span[]（span 带 parts；可分离只标 parts 两段）。
 */
const chapterPhraseSpans = computed(() => {
  const result = {}
  if (!currentChapter.value || isImageBook.value || !phrases.loaded.value) return result
  for (const para of currentChapter.value.paragraphs) {
    const spans = phrases.scanParagraph(para.text)
    if (spans.length) result[para.id] = spans
  }
  return result
})

/**
 * 段落词标记预计算（computed，一次计算覆盖 annotated/saved/phrase 三类标记）。
 * 模板不调用方法，只做 O(1) 查找 —— 确保 Vue 响应式依赖追踪可靠。
 * 依赖：currentChapter, vocab.savedSet（saved/annotated）, phrases.loaded（词组命中即标）
 */
const paraWordTags = computed(() => {
  const result = {} // paraId → Map<tokenIdx, Set<'annotated'|'saved'|'phrase'>>
  if (!currentChapter.value || isImageBook.value) return result
  const saved = vocab.savedSet.value
  // 反向索引：把词头 + 正文里出现过的表面形都加进来 ——
  // 收藏 abandon 之后，正文里的 abandoned / abandoning 也要亮绿点线
  const lookupSet = new Set(saved)
  if (saved.size) {
    for (const e of Object.values(vocab.words.value)) addEntryForms(lookupSet, e)
  }
  const scanned = chapterPhraseSpans.value

  for (const para of currentChapter.value.paragraphs) {
    const tokens = para.text.split(/(\s+)/)
    const tagMap = new Map()
    const annoSet = new Set(para.annotatedWords || [])

    // 先标注词组（最高优先级）：只标 parts（可分离的 gap 宾语不标 phrase、可正常点词）
    const phraseSpans = scanned[para.id] || []
    for (const s of phraseSpans) {
      for (const part of s.parts) {
        for (let i = part.start; i <= part.end; i++) {
          const tags = tagMap.get(i) || new Set()
          tags.add('phrase')
          tagMap.set(i, tags)
        }
      }
    }

    // 逐 token 标注 saved / annotated（phrase 优先，已标 phrase 不再标）
    for (let i = 0; i < tokens.length; i++) {
      const clean = tokens[i].replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '').toLowerCase()
      if (!clean) continue
      const tags = tagMap.get(i) || new Set()
      if (!tags.has('phrase')) {
        if (lookupSet.has(clean)) tags.add('saved')
        if (annoSet.has(clean)) tags.add('annotated')
      }
      if (tags.size) tagMap.set(i, tags)
    }

    result[para.id] = tagMap
  }
  return result
})

// 当前弹窗词所在的词组（点击词组内词时，弹窗顶部显示词组信息行）
const selectedPhrase = ref(null)
let phraseCloudSeq = 0
// 在途请求池：同 payload 去重；关闭弹窗时 abortAll 中断在途请求（2026-12-25 P0）。
const phraseCloudPool = createCloudRequestPool()
// P1 同意 UI：2026-12-25 LG 复核通过后开启（设置页显示「句义判断」开关＋清缓存）。
// 交互：点词组直接在弹窗展示词典义并后台判断本句义（不再有首次预览弹窗）；设置里可关（never）。
const PHRASE_CONSENT_UI_READY = true

function onClearPhraseCache() {
  clearCloudCache()
}

// 词组 spans（供 WordPopup 显示词组信息），与词组高亮同口径（命中即标；复用按章缓存）
const paraPhraseSpans = computed(() => chapterPhraseSpans.value)

// 存储 key 是 lemma（went → go），弹窗的收藏态按 点击词 或 其 lemma 任一命中判定
const isSelectedSaved = computed(() => {
  if (!selectedWord.value) return false
  return vocab.has(selectedWord.value) || (dictEntry.value?.lemma ? vocab.has(dictEntry.value.lemma) : false)
})

// ── dict-zh 事件（zhEvents 只接线，服务端不在本包）────────────────────
function emitEnter(word, via) {
  popupOpenedAt.value = Date.now()
  zhEnter({ word, via })
}

function emitAction(action) {
  const word = selectedWord.value
  if (!word) return
  const opened = popupOpenedAt.value
  zhAction({
    word,
    action,
    source: dictSource.value,
    dwellMs: opened ? Date.now() - opened : undefined,
  })
}

function closeWordPopup() {
  emitAction('close')
  phraseCloudSeq += 1
  phraseCloudPool.abortAll()
  selectedPhrase.value = null
  selectedWord.value = null
}

function onSpeakAction() { emitAction('speak') }
function onOnlineAction() { emitAction('online') }

async function onRemoveVocab(word) {
  emitAction('remove')
  // 与 add 的 key 规则对称：优先按 lemma 移除
  await vocab.remove(dictEntry.value?.lemma && vocab.has(dictEntry.value.lemma) ? dictEntry.value.lemma : word)
}

async function onAddVocab(word) {
  emitAction('save')
  await vocab.add({
    word,
    dictEntry: dictEntry.value ? JSON.parse(JSON.stringify(dictEntry.value)) : null,
    bookId: bookId.value,
    chapterId: currentChapter.value?.id ?? null
  })
}

// 滑动切章手势：加方向约束防斜滑误触发（横向位移须 >80px 且明显大于纵向位移，
// 否则上下滚动时拇指弧线轨迹会被误判为翻章——真机白屏问题的触发源）
let touchStartX = 0
let touchStartY = 0
function onTouchStart(e) {
  touchStartX = e.changedTouches[0].clientX
  touchStartY = e.changedTouches[0].clientY
}
function onTouchEnd(e) {
  const dx = touchStartX - e.changedTouches[0].clientX
  const dy = touchStartY - e.changedTouches[0].clientY
  if (Math.abs(dx) > 80 && Math.abs(dx) > 2 * Math.abs(dy)) {
    if (dx > 0) nextChapter()
    else prevChapter()
    return
  }
  // 手机没有 mouseup：长按选中后由这条把浮条带出来（等系统把 selection 定下来）
  setTimeout(pickSelection, 180)
}
// 文本模式（分页）：翻页手势在 usePagination 里；touchend 只负责把选字浮条带出来
function onTextTouchEnd() {
  setTimeout(pickSelection, 180)
}

async function onChapterClick(event) {
  if (isImageBook.value) {
    handleImageClick(event)
  } else {
    onWordClick(event)
  }
}

function handleImageClick(event) {
  const img = event.target.closest('img')
  if (!img) return

  // Calculate click position on the natural-resolution image
  const rect = img.getBoundingClientRect()
  const scaleX = imageWidth.value / rect.width
  const scaleY = imageHeight.value / rect.height
  const x = (event.clientX - rect.left) * scaleX
  const y = (event.clientY - rect.top) * scaleY

  const hit = findWordAt(currentChapter.value.words || [], x, y)
  if (!hit) {
    imageWord.value = null
    return
  }

  // Pronounce
  // 静态引（U8）：本页的 WordPopup 已静态引 useTTS ⇒ 动态引搬不动 chunk、只会让 Vite 报
  // INEFFECTIVE_DYNAMIC_IMPORT；且 useTTS 的 speak 要求同步落在用户手势里（见其注释）。
  useTTS().speak(hit.text)

  // Show tooltip near click position
  imageWord.value = hit.text
  tooltipStyle.value = {
    left: (event.clientX - rect.left) + 'px',
    top: (event.clientY - rect.top - 10) + 'px'
  }
}

function findWordAt(words, x, y, tolerance = 5) {
  for (const w of words) {
    if (x >= w.x - tolerance && x <= w.x + w.w + tolerance &&
        y >= w.y - tolerance && y <= w.y + w.h + tolerance) {
      return w
    }
  }
  return null
}

function speakImageWord() {
  if (!imageWord.value) return
  useTTS().speak(imageWord.value)
}

async function addImageWordToVocab() {
  const word = imageWord.value
  if (!word) return
  const imgKey = resolveKey(word)
  const entry = (imgKey && dictionary.value[imgKey]) || {}
  await vocab.add({
    word: word,
    dictEntry: {
      lemma: word,
      phonetic: entry.phonetic || '',
      definitions: entry.definitions || ['见图片释义'],
      partOfSpeech: entry.partOfSpeech || '',
      chapters: [currentChapter.value?.id]
    },
    bookId: bookId.value,
    chapterId: currentChapter.value?.id ?? null
  })
  imageWord.value = null
}

function jumpToPage(event) {
  const page = parseInt(event.target.value, 10)
  if (page >= 1 && page <= chapters.value.length) {
    const targetId = `ch-${String(page).padStart(3, '0')}`
    const idx = chapters.value.findIndex(c => c.id === targetId)
    if (idx >= 0) setChapter(idx)
  }
}

function onImageLoad() {
  // Track natural dimensions for coordinate scaling
}

// 端到端预算（一次点词的总预算，不是每个 fetch）：manifest／direct／irregular／stems
// 与 /api/dict 共用一个 AbortController；到点落「网络/超时」，不再等后续 fetch。
const DICT_DEADLINE_MS = 8000

function onWordClick(event) {
  const word = event.target.dataset.word
  if (!word || word.length < 2) return

  // 词组信息：点的词若在某个高亮词组范围内，弹窗附带词组释义
  const paraId = event.target.dataset.para
  const tokenIdx = Number(event.target.dataset.idx)

  // 点到划过线的词 -> 开笔记（而不是弹单词框）。笔记分支不设 lookupState：
  // selectedWord=null 关掉弹窗，旧值不可见；重置发生在下一次单词分支的 beginWordLookup。
  const marked = noteMarkOf(paraId, tokenIdx)
  if (marked) {
    emitEnter(word, 'note')
    selectedWord.value = null
    openNoteEditor(marked)
    return
  }

  openWordLookup(word, paraId, tokenIdx)
}

/**
 * 查一个词：正文点词与浮条「查词」共用。word 是清洗后的词形，
 * paraId／tokenIdx 用于词组命中判定（浮条没有真实 DOM token 时传 -1）。
 */
async function openWordLookup(word, paraId, tokenIdx) {
  const span = (paraPhraseSpans.value[paraId] || [])
    .find(s => spanContainsToken(s, tokenIdx))
  if (span) {
    const entry = phrases.get(span.base)
    const para = currentChapter.value?.paragraphs.find(p => p.id === paraId)
    if (entry?.senses?.length && para) {
      const sentCtx = sentenceContextForToken(para.text, tokenIdx)
      const sentence = sentCtx.sentence
      const anchor = phraseAnchor(sentCtx, span)
      const annotation = phraseAnnotations.get(paraId, span.start, span.end)
      const localResolution = resolvePhraseSenseWithAnnotation(entry, sentence, annotation, {
        phrase: span.base,
        anchor,
      })
      const payload = {
        bookId: bookId.value,
        start: span.start,
        end: span.end,
        anchor,
        phrase: span.base,
        sentence,
        senses: entry.senses,
      }
      // Wave 2：本地纠正优先（只读本机 localStorage，不上报）；有纠正就不再发云端。
      const correctedRank = readCorrection(scopedStorage(), payload)
      const resolution = correctedRank === null
        ? localResolution
        : { state: 'cloud', rank: correctedRank, hits: [], cloudStatus: 'cloud', cloudSource: 'corrected', cloudReason: '' }
      selectedPhrase.value = {
        phrase: span.base,
        defs: span.defs,
        literal: entry.literal || '',
        forms: entry.forms || [],
        senses: entry.senses,
        resolution,
        cloudPayload: payload,
        parts: span.parts,
        split: span.split,
        match: span.match,
      }
      // 2026-12-28 恢复「★ 仅供参考」形态：点词组仍自动后台判断本句义并显示 ★，
      // 但弹窗在 ★／本句义旁标明「仅供参考」，不再把模型判定说成确定；
      // 用户本机纠正（cloudSource='corrected'）不标「仅供参考」。
      // 设置里「句义判断」关闭（phraseConsent='never'）时不再发送。
      const PHRASE_CLOUD_AUTO_ENABLED = true
      const phraseConsent = readerSettings.value?.phraseConsent || 'on'
      if (PHRASE_CLOUD_AUTO_ENABLED && phraseConsent === 'on' && correctedRank === null &&
          cloudNeeded(entry.senses, localResolution)) {
        void runPhraseCloud(payload)
      }
    } else if (entry?.defs?.length) {
      selectedPhrase.value = { phrase: span.base, defs: entry.defs }
    } else {
      selectedPhrase.value = null
    }
  } else {
    selectedPhrase.value = null
  }

  // 词组义项弹窗：有 senses 或 defs 时直接显示词组义，不再查单词义。
  // 'phrase' 是六态之外的专用值（词组没有中文词条，写成 hit 会让兜底分支拿到空 dictEntry）。
  if (selectedPhrase.value?.senses?.length || selectedPhrase.value?.defs?.length) {
    emitEnter(word, 'phrase')
    const plan = beginPhraseLookup(selectedPhrase.value.phrase)
    selectedWord.value = plan.word
    lookupState.value = plan.lookupState
    zhReason.value = plan.zhReason
    dictEntry.value = plan.dictEntry
    dictSource.value = 'builtin'
    return
  }

  // 单词级点击：via 按书来源判（note／phrase 已在上方早退）
  emitEnter(word, isBookId(bookId.value) ? 'byo' : 'builtin')

  // 词典以词头为键，点上来的可能是屈折形 → 先过别名表；entry 只为「中文未收后的回落」保留，
  // B9 顺序：中文 → 英文缓存 → 在线，英文缓存不得短路中文。
  const dictKey = resolveKey(word)
  const entry = dictKey ? dictionary.value[dictKey] : undefined

  const plan = beginWordLookup(word, entry)
  selectedWord.value = word
  lookupState.value = plan.lookupState
  zhReason.value = plan.zhReason
  dictEntry.value = plan.dictEntry
  dictSource.value = entry ? 'builtin' : 'mw'

  const startedAt = Date.now()
  const deadline = new AbortController()
  const deadlineTimer = setTimeout(() => {
    // 用户已点了别的词：只管取消，不改当前弹窗的状态
    if (selectedWord.value !== word) { deadline.abort(); return }
    deadline.abort()
    const out = deadlineOutcome()
    lookupState.value = out.lookupState
    zhReason.value = out.zhReason
  }, DICT_DEADLINE_MS)

  try {
    // 本地中文词典（ECDICT 30k）：先于英文缓存与在线，命中即不再请求 /api/dict
    const zh = await lookupZh(word, { offline: isOffline.value, signal: deadline.signal })
    // zh_lookup 在 await 返回后立即发（先于 selectedWord 守卫）
    zhLookup({
      word,
      result: zh.status === 'hit' ? zh.result : zh.reason,
      ms: Date.now() - startedAt,
    })
    if (selectedWord.value !== word) return
    if (deadline.signal.aborted) {
      const out = deadlineOutcome()
      lookupState.value = out.lookupState
      zhReason.value = out.zhReason
      return
    }

    const out = resolveZhOutcome({ zh, entry, offline: isOffline.value })
    zhReason.value = out.zhReason
    if (out.next === 'done') {
      dictEntry.value = out.dictEntry
      lookupState.value = out.lookupState
      if (out.lookupState === 'hit') {
        dictSource.value = 'zh'
        const defs = out.dictEntry?.definitions?.length || 0
        if (defs > 0 && selectedWord.value === word) {
          zhShown({ word, result: out.zhReason, defsCount: defs })
          vocab.refreshSnapshot(word, out.dictEntry)
        }
      }
      return
    }

    // 中文未收且无英文缓存 → Worker 在线查词兜底（M-W 代理 + D1 边缘缓存）
    dictEntry.value = out.dictEntry
    lookupState.value = out.lookupState // 'loading'
    const res = await fetch(`${DICT_WORKER}/api/dict/${encodeURIComponent(word)}`, { signal: deadline.signal })
    if (selectedWord.value !== word) return // 用户已点了别的词

    let online = null
    let failed = !(res.ok || res.status === 404)
    if (!failed) {
      try { online = await res.json() } catch { failed = true }
    }
    if (failed) {
      const outcome = resolveOnlineOutcome({ reason: out.zhReason, failed: true })
      lookupState.value = outcome.lookupState
      zhReason.value = outcome.zhReason
      return
    }

    // 合并：在线释义 + 本地条目的考试标记/出现章节；notFound 也缓存避免重复请求
    const merged = { ...(entry || {}), ...online }
    // 写回别名的目标 key：下次点它的其它形态也能直接命中，不重复联网
    dictionary.value[dictKey || word] = merged
    dictEntry.value = merged
    const outcome = resolveOnlineOutcome({
      reason: out.zhReason,
      online: { definitions: merged.definitions, notFound: merged.notFound },
    })
    lookupState.value = outcome.lookupState
    zhReason.value = outcome.zhReason
    if (outcome.lookupState === 'english') {
      dictSource.value = 'mw'
      // 空快照自愈：离线时收藏的词，联网查到释义后自动补全生词本快照
      vocab.refreshSnapshot(word, merged)
    }
  } catch (e) {
    if (selectedWord.value !== word) return
    const outcome = resolveOnlineOutcome({ reason: zhReason.value, failed: true })
    lookupState.value = outcome.lookupState
    zhReason.value = outcome.zhReason
    console.warn(`Dict lookup failed for "${word}":`, e?.name || 'Error', e?.message || '')
  } finally {
    // finally 只清 timer，不改 lookupState（规格 §1⑦）
    clearTimeout(deadlineTimer)
  }
}

/** 云端终判：只在本地无法给唯一义项时调用，结果写回当前弹窗的 resolution。 */
async function runPhraseCloud(payloadInput) {
  const seq = ++phraseCloudSeq
  if (selectedPhrase.value) {
    selectedPhrase.value.resolution = {
      ...(selectedPhrase.value.resolution || { state: 'zero', rank: null, hits: [] }),
      cloudStatus: 'loading'
    }
  }
  const result = await phraseCloudPool.request(payloadInput)
  if (seq !== phraseCloudSeq || !selectedPhrase.value) return
  // 用户在等待期间已本地纠正 → 不再用云端结果覆盖。
  if (selectedPhrase.value.resolution?.cloudSource === 'corrected') return
  const prev = selectedPhrase.value.resolution || { state: 'zero', rank: null, hits: [] }
  if (result.status === 'cloud') {
    selectedPhrase.value.resolution = {
      ...prev,
      state: 'cloud',
      rank: result.rank,
      cloudStatus: 'cloud',
      cloudSource: result.source || 'model',
      cloudReason: '',
      ...(result.calibration ? { cloudCalibration: result.calibration } : {}),
    }
  } else {
    selectedPhrase.value.resolution = {
      ...prev,
      cloudStatus: result.status,
      cloudReason: result.reason || '',
    }
  }
}

/** Wave 2：用户本地纠正义项（只写本机 localStorage，不上报服务端）。 */
function onCorrectSense(rank) {
  if (!selectedPhrase.value) return
  const senses = selectedPhrase.value.senses || []
  if (!Number.isInteger(rank) || !senses.some(s => s.rank === rank)) return
  const payload = selectedPhrase.value.cloudPayload
  if (payload && typeof localStorage !== 'undefined') writeCorrection(scopedStorage(), payload, rank)
  selectedPhrase.value = {
    ...selectedPhrase.value,
    resolution: {
      ...(selectedPhrase.value.resolution || {}),
      state: 'cloud',
      rank,
      hits: [],
      cloudStatus: 'cloud',
      cloudSource: 'corrected',
      cloudReason: '',
    },
  }
}

/**
 * 内置书：三份静态 JSON（chapters / dictionary / audio-index）。
 */
async function loadBuiltinBook() {
  const baseUrl = `${import.meta.env.BASE_URL}books/${bookId.value}`
  const [chaptersRes, dictRes, audioIndexRes] = await Promise.all([
    fetch(`${baseUrl}/chapters.json`),
    fetch(`${baseUrl}/dictionary.json`),
    fetch(`${baseUrl}/audio-index.json`).catch(() => null)
  ])

  if (!chaptersRes.ok) throw new Error(`加载书籍失败：${chaptersRes.status}`)

  const chaptersData = await chaptersRes.json()
  bookTitle.value = chaptersData.title
  chapters.value = chaptersData.chapters

  // 音频清单（可选）：取不到就按「有音频」兜底，不影响阅读
  audioIndex.value = audioIndexRes && audioIndexRes.ok
    ? await audioIndexRes.json().catch(() => null)
    : null

  if (dictRes.ok) {
    const dictData = await dictRes.json()
    dictionary.value = dictData.words || {}
    dictAlias = buildDictAlias(dictionary.value)
  }
}

/**
 * 自带书（BYO）：正文取自本机 IndexedDB（第 5 步 5B）。
 * 没有 dictionary.json（5.3：不给用户书跑词典管线）-> 点词走联网兜底；
 * 也没有 audio-index.json（没预生成音频）-> AudioPlayer 在 404 处降级浏览器朗读。
 * 书体不出设备：别的设备导入的书在这台机器上说不出正文 ——
 * 这种情形要给可读的原因（而不是白屏 / 报 404）。
 */
async function loadByoBook() {
  const notHere = '\u8fd9\u672c\u5bfc\u5165\u7684\u4e66\u4e0d\u5728\u672c\u673a \u2014 \u5bfc\u5165\u7684\u4e66\u53ea\u7559\u5728\u6dfb\u52a0\u5b83\u7684\u90a3\u53f0\u8bbe\u5907\u4e0a\u3002'
  let record = null
  try {
    record = await loadByoRecord(bookId.value)
  } catch (e) {
    if (e instanceof BookStoreError && e.code === 'UNAVAILABLE') {
      throw new Error('浏览器阻止了本地存储，导入的书无法打开。')
    }
    throw new Error(notHere)
  }
  if (!record) throw new Error(notHere)
  bookTitle.value = record.title || '未命名'
  chapters.value = record.chapters
  // 云端就绪清单（第 17 步块 D）：未登录 401／还没生成过 404 一律当「没有清单」→ 播放器
  // 退回「点开试、404 再降级浏览器朗读」的旧行为（不报错、不空转、也不冒充有音频）。
  // `book` 字段对不上同样不认（宁缺勿错）。
  // 块 E「预取带 index」：先用预取时缓存下来的那份垫上（B 设备一打开就有，判据 3 的首帧），
  // 再拉一次覆盖 —— 别的设备新生成的章靠这次覆盖追平。缓存空 → 退回原来的「等这次请求」。
  const cached = loadAudioIndex(bookId.value)
  audioIndex.value = indexUsable(cached, bookId.value) ? cached : null
  const cloud = await fetchCloudIndex(bookId.value)
  if (cloud.ok && indexUsable(cloud.index, bookId.value)) {
    audioIndex.value = cloud.index
    saveAudioIndex(bookId.value, cloud.index) // 这次拿到的更真：写回缓存，下次首帧用它
  } else if (cloud.status === 404) {
    // 404＝这本确实没有云端音频（从没生成过／删书又重导）。旧缓存若还说有音频，别让它继续
    // 冒充「云端音色」→ 点播 404（2026-12-27 真机：删后重导同一本）。清掉索引与缓存。
    audioIndex.value = null
    clearAudioIndex(bookId.value)
  }
}

async function loadBook() {
  loading.value = true
  error.value = null
  missingBook.value = false
  tocOpen.value = false // 换书时目录遮罩必须收起，否则会指着上一本的章节表
  explicitChapterOnLoad = !!chapterId.value
  phraseAnnotations.load(bookId.value)

  try {
    // 释义层是每本书自己的：不在这里清，换到一本没有词典的书时会残留上一本的表
    dictionary.value = {}
    dictAlias = buildDictAlias({})

    if (isBookId(bookId.value)) await loadByoBook()
    else await loadBuiltinBook()

    // Navigate: URL chapter param > saved position > first chapter
    let targetIndex = -1
    if (chapterId.value) {
      // 显式 URL 章节：优先使用
      targetIndex = chapters.value.findIndex(c => c.id === chapterId.value)
    } else {
      // 无显式章节：尝试恢复上次阅读位置
      const saved = loadPosition(bookId.value)
      if (saved) {
        targetIndex = chapters.value.findIndex(c => c.id === saved.chapterId)
      }
    }
    // fallback 必须在 if/else 外部：无效章节 / 无存档 / 存档章节已删除 → 第一章
    if (targetIndex < 0) targetIndex = 0
    setChapter(targetIndex)

    // 从存档恢复 → 等 DOM 渲染完成后滚动到目标段落（图片模式跳过）
    if (!chapterId.value) {
      const saved = loadPosition(bookId.value)
      if (saved) scrollToParagraph(targetIndex, saved.paragraphIndex, saved.paraChar)
    }
  } catch (e) {
    error.value = e.message
    // 这本书下有笔记 -> 给「缺书占位 + 笔记可见」，而不是一句打不开（9.4）
    if (bookNotes.value.length) missingBook.value = true
  } finally {
    loading.value = false
  }
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.record] 是否记下「离开旧章时读到哪」。
 *   同步层应用远程位置时传 false：那次跳转不是用户读出来的位置，
 *   记下来会覆盖掉刚拉到的远程进度，并把它当作本地新值回推。
 */
function setChapter(index, { record = true } = {}) {
  if (index >= 0 && index < chapters.value.length) {
    // 切章前保存旧章位置（首次加载时 currentChapter 为 null，跳过避免写垃圾数据）
    if (record && currentChapter.value) {
      const pos = pagination.currentPosition()
      savePosition(bookId.value, currentChapter.value.id, pos.paragraphIndex, pos.paraChar)
    }
    currentChapterIndex.value = index
    currentChapter.value = chapters.value[index]
    audioTime.value = -1
    loadTimings(chapters.value[index].id)
    router.replace(`/reader/${bookId.value}/${chapters.value[index].id}`)
  }
}

function prevChapter() {
  if (currentChapterIndex.value <= 0) {
    audioPlayerRef.value?.stop() // 第一章 → 停止播放，给用户明确反馈
    return
  }
  setChapter(currentChapterIndex.value - 1)
}

function nextChapter() {
  if (currentChapterIndex.value >= chapters.value.length - 1) {
    audioPlayerRef.value?.stop() // 最后一章 → 停止播放
    return
  }
  setChapter(currentChapterIndex.value + 1)
}

/**
 * 本章音频放完了（断章续播）：只在音频章队列里找下一首 —— 无音频章不入队，
 * 自动续播因此跳过它们；队列到头就停住（播放器已自行 stopAll），不再按全章表猜下一章。
 */
function onChapterAudioEnded() {
  if (audioQueueIndex.value < 0) return
  const item = audioQueue.next()
  if (!item) return
  pendingAutoPlay.value = true
  setChapter(item.chapterIndex)
}

// 续播不能紧接在 setChapter 后面直接调 —— 那一刻 AudioPlayer 手上的 props
// 还是旧章，会把旧章的 audioUrl 又播一遍。等这一轮刷新走完（新 props 到位、
// 它自己的切章 watcher 也已 stopAll 清干净），再让它从 0 秒开播。
watch(currentChapterIndex, async () => {
  if (!pendingAutoPlay.value) return
  pendingAutoPlay.value = false
  await nextTick()
  audioPlayerRef.value?.playFrom(0)
})

/** 目录里点的那一项是「目录内下标」（只含正文）；映射回全章表下标再切章 */
function jumpToTocChapter(tocIndex) {
  const ch = tocItems.value[tocIndex]
  if (!ch) return
  const idx = chapters.value.findIndex(c => c.id === ch.id)
  if (idx >= 0) setChapter(idx)
}

// 换书才重新 loadBook（下载 chapters/dictionary JSON）；
// 同书换章只做本地 setChapter，零网络请求——去掉 App.vue 的 :key 后由这里接管路由变化
// ⚠️ 两个 watch 的声明顺序不可调换：同一次导航中按创建顺序执行，
// bookId watch 必须先跑并同步置 loading=true，chapterId watch 的 guard 才能挡住
// "拿旧书章节表 findIndex" 的跨书竞态
watch(bookId, () => {
  if (bookId.value) loadBook()
}, { immediate: true })

// 浏览器前进/后退或手改地址栏章节时同步视图；setChapter 里的 router.replace
// 产生的同值变更被 index 比较挡住，不会循环
watch(chapterId, (id) => {
  if (loading.value || !chapters.value.length) return
  if (!id) {
    // 回退到 /reader/<bookId>（无章节参数）：恢复存档阅读位置
    const saved = loadPosition(bookId.value)
    const idx = saved ? chapters.value.findIndex(c => c.id === saved.chapterId) : -1
    if (idx >= 0 && idx !== currentChapterIndex.value) setChapter(idx)
    return
  }
  const idx = chapters.value.findIndex(c => c.id === id)
  if (idx >= 0 && idx !== currentChapterIndex.value) setChapter(idx)
})

// ---- 阅读进度：页面隐藏 / 离开时保存位置 ----
const TOUCH_EVENTS = ['pointerdown', 'keydown', 'wheel']

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', saveCurrentPosition)
  window.addEventListener('scroll', hideNoteBar, true)
  document.addEventListener('click', onDocClickHideBar)
  // 用户一动就不再应用远程位置（见上面的 watch）
  for (const ev of TOUCH_EVENTS) {
    window.addEventListener(ev, markTouched, { passive: true, once: true })
  }
  // 用户主动翻页（滑动/按钮/键盘/边距）→ 停跟随：由 usePagination 的 onManualTurn 统一触发
})

onBeforeUnmount(() => {
  if (flashTimer) clearTimeout(flashTimer)
  // 离开阅读页（切 tab、返回书架等）→ 保存当前位置
  saveCurrentPosition()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pagehide', saveCurrentPosition)
  window.removeEventListener('scroll', hideNoteBar, true)
  document.removeEventListener('click', onDocClickHideBar)
  for (const ev of TOUCH_EVENTS) window.removeEventListener(ev, markTouched)
})
</script>

<style scoped>
.reader-view {
  max-width: var(--reader-width, 760px);
  margin: 0 auto;
  /* 阅读器 v2 P3（§8.5.5）：分页布局——一屏一页、整页固定高度；顶栏 / 舞台 / 停靠区纵向 flex。
     舞台高度由 flex 让出（不再靠滚动底部留白 --dock-pad）；左右留白统一走 --page-x。 */
  height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  --page-x: 16px;
}

/* 一行顶栏（线框 v0.2 · 屏 2）：阅读页自己的返回条 + 章名，四个兜底分支共用。 */
.reader-topbar {
  flex: 0 0 auto;
  padding: 0 8px;
  z-index: 90;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 48px;
  background: var(--paper);
  border-bottom: 1px solid var(--paper-line);
}

.topbar-back {
  flex: 0 0 auto;
  min-width: 56px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--pine);
  font-size: 14px;
  text-decoration: none;
  white-space: nowrap;
}

.topbar-title {
  font-family: var(--font-display);
  flex: 1;
  min-width: 0;
  text-align: center;
  font-size: 14px;
  font-weight: 600;
  font-family: var(--font-display);
  color: var(--paper-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.topbar-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 8px;
  border: none;
  background: none;
  color: var(--pine);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}

.topbar-more {
  position: relative;
  flex: 0 0 auto;
}

.topbar-dots {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 1px;
}

.topbar-menu {
  position: absolute;
  top: 46px;
  right: 0;
  z-index: 92;
  min-width: 196px;
  padding: 6px 0;
  background: var(--paper);
  border: 1px solid var(--paper-line);
  border-radius: var(--radius-card);
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.16);
}

.topbar-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 44px;
  padding: 0 14px;
  border: 0;
  background: none;
  color: var(--paper-ink);
  font: inherit;
  font-size: 13px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.topbar-menu-item:hover,
.topbar-menu-item:focus-visible {
  background: var(--paper-surface);
}

.topbar-menu-item.aa-btn {
  font-weight: 700;
}

.topbar-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 89;
  background: transparent;
}

.topbar-count {
  color: var(--paper-muted);
}

/* 正文末章节切换（产品方案 v1 §3.3）：只有上一章／下一章两个按钮 */
.chapter-switch {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 12px 0;
}

.chapter-switch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 16px;
  background: var(--paper);
  border: 1px solid var(--paper-line);
  border-radius: var(--radius-btn);
  font-size: 14px;
  color: var(--paper-ink);
  cursor: pointer;
  transition: background 0.2s, color 0.2s;
}

.chapter-switch-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.chapter-switch-btn:not(:disabled):hover {
  background: var(--pine);
  color: var(--paper);
  border-color: var(--pine);
}

/* 点词传递告知弹层 */
.pc-mask {
  position: fixed;
  inset: 0;
  z-index: 220;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.35);
}
.pc-box {
  width: 100%;
  max-width: 320px;
  padding: 16px;
  border: 1px solid var(--paper-line);
  border-radius: 12px;
  background: var(--paper);
  color: var(--text-primary);
}
.pc-title { margin: 0 0 6px; font-size: 14px; font-weight: 700; }
.pc-text { margin: 0 0 12px; font-size: 12px; line-height: 1.7; color: var(--paper-muted); }
.pc-actions { display: flex; gap: 8px; }
.pc-btn {
  flex: 1;
  min-height: 44px;
  border: 1px solid var(--paper-line);
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.pc-btn.primary { background: var(--pine); border-color: var(--pine); color: var(--paper); }
.pc-link {
  margin-top: 10px;
  padding: 4px 0;
  border: none;
  background: none;
  color: var(--paper-muted);
  font: inherit;
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}

/* 底部停靠区（2026-10-07 裁 A；2026-10-08 块 D-1 收窄）：只剩播放器条。
   P3 分页起是 .reader-view 纵向 flex 的最后一块（不再 fixed：舞台高度由 flex 让出） */
.bottom-dock {
  flex: 0 0 auto;
  position: relative;
  z-index: 150;
  background: var(--paper);
}

/* ---- 分页（阅读器 v2 P3 · §8.5.5）：一屏一页 · CSS multicol + translateX ---- */
.page-stage {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.image-stage {
  display: block;
  overflow-y: auto;
  padding: 0 var(--page-x);
}
.page-viewport {
  flex: 1 1 auto;
  min-height: 0;
  padding: 8px var(--page-x);
  display: flex;
  overflow: hidden;
}
.page-clip {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  /* 横向手势归翻页（usePagination）；纵向留给列表 / 长按选字 */
  touch-action: pan-y;
}
.chapter-content.page-flow {
  margin: 0;
  width: 100%;
  height: 100%;
  column-gap: 0;
  column-fill: auto;
  border: 0;
  transform: translateX(0);
  transition: transform 180ms cubic-bezier(0.2, 0, 0, 1);
  will-change: transform;
}
.chapter-content.page-flow.no-anim { transition: none; }
.page-flow .chapter-title { break-after: avoid; }
.page-flow .paragraph { orphans: 2; widows: 2; }
.page-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 2px 0 4px;
  border-top: 1px solid var(--paper-line);
}
.page-btn {
  min-width: 44px;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--paper-line);
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--paper-text);
  font-size: 16px;
  cursor: pointer;
}
.page-btn:disabled { opacity: 0.35; cursor: default; }
.page-label {
  min-width: 64px;
  text-align: center;
  font-size: 12px;
  color: var(--paper-muted);
  font-variant-numeric: tabular-nums;
}
.loading-state,
.error-state {
  text-align: center;
  padding: 48px 16px;
  color: var(--paper-muted);
}

.spinner {
  width: 32px;
  height: 32px;
  border: 3px solid var(--paper-line);
  border-top-color: var(--pine);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  margin: 0 auto 12px;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.error-state button {
  margin-top: 12px;
  min-height: 44px;
  padding: 0 20px;
  background: var(--pine);
  color: var(--paper);
  border: none;
  border-radius: 3px;
  font-size: 14px;
  cursor: pointer;
}

.chapter-content {
  margin: 24px 0;
  font-family: var(--reader-font, var(--font-sans));
}

.chapter-title {
  font-size: calc(var(--reader-font-size, 17px) + 5px);
  font-weight: 700;
  font-family: var(--font-display);
  line-height: 1.3;
  margin-bottom: 24px;
  color: var(--text-primary);
}

.paragraph {
  font-size: var(--reader-font-size, 17px);
  line-height: var(--reader-line-height, 1.75);
  margin-bottom: 16px;
  color: var(--text-primary);
  text-align: justify;
  hyphens: auto;
  /* 自动滚动定位时避开吸顶顶栏与底部停靠区 */
  scroll-margin-top: 56px;
  scroll-margin-bottom: var(--dock-pad);
}

.paragraph.playing-para {
  background: var(--highlight-bg);
  box-shadow: 0 0 0 6px var(--highlight-bg);
  border-radius: 4px;
  transition: background 0.3s, box-shadow 0.3s;
}

/* 句级高亮（timings v2 · P2）：只标当前句；v1 无句级时回落到 .paragraph.playing-para */
.sentence {
  transition: background 0.15s, box-shadow 0.15s;
  border-radius: 3px;
}

.sentence.playing-sentence {
  background: var(--highlight-bg);
  box-shadow: 0 0 0 3px var(--highlight-bg);
}

.para-play {
  border: none;
  background: none;
  color: var(--pine);
  cursor: pointer;
  font-size: 12px;
  opacity: 0.45;
  padding: 0 2px;
  margin-right: 6px;
  vertical-align: middle;
  transition: opacity 0.15s;
}

.para-play:hover {
  opacity: 1;
}

.word {
  cursor: pointer;
  transition: background 0.15s;
  border-radius: 3px;
  padding: 0 1px;
}

.word:hover {
  background: var(--highlight-bg);
}

.word.annotated {
  border-bottom: 2px solid var(--accent-color);
}

.word.saved {
  border-bottom: 2px dotted var(--success-color);
}

/* 词组高亮：命中的完整词组（连带中间空白，视觉连续）。命中即标（不要求成分词已收藏）；优先级高于 saved/annotated */
.word.phrase {
  background: var(--phrase-bg, rgba(52, 199, 89, 0.10));
  border-bottom: 2px solid var(--success-color);
  border-radius: 0;
}

/* Mobile */
@media (max-width: 480px) {
  .reader-view {
    --page-x: 12px;
  }
  .paragraph {
    font-size: var(--reader-font-size, 16px);
    line-height: var(--reader-line-height, 1.7);
  }
  .chapter-title {
    font-size: calc(var(--reader-font-size, 16px) + 4px);
  }
}

/* Tablet */
@media (min-width: 768px) {
  .reader-view {
    --page-x: 24px;
    max-width: var(--reader-width, 720px);
  }
}

/* Desktop */
@media (min-width: 1024px) {
  .reader-view {
    --page-x: 32px;
    max-width: var(--reader-width, 760px);
  }
}

/* ---- Image mode styles ---- */

.image-page {
  position: relative;
  display: inline-block;
  margin-bottom: 16px;
}

.page-image {
  display: block;
  max-width: 100%;
  height: auto;
  cursor: crosshair;
  border-radius: 4px;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.12);
}

.image-word-tooltip {
  position: absolute;
  transform: translate(-50%, -100%);
  background: var(--paper-surface);
  border: 1px solid var(--paper-line);
  border-radius: 12px;
  padding: 6px 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
  z-index: 100;
  white-space: nowrap;
  font-size: 15px;
}

.tooltip-word {
  font-weight: 600;
  color: var(--paper-ink);
}

.tooltip-btn {
  border: none;
  background: var(--pine);
  color: var(--paper);
  padding: 3px 10px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 13px;
  transition: opacity 0.15s;
}

.tooltip-btn:hover {
  opacity: 0.85;
}

/* Page jumper */
.page-jumper {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: 20px 0 32px;
  font-size: 15px;
  color: var(--paper-muted);
}

.jumper-btn {
  border: 1px solid var(--paper-line);
  background: var(--paper);
  color: var(--paper-ink);
  padding: 6px 14px;
  border-radius: var(--radius-btn);
  box-shadow: var(--btn-shadow);
  cursor: pointer;
  font-size: 16px;
  transition: background 0.15s;
}

.jumper-btn:hover:not(:disabled) {
  background: var(--paper-highlight);
}

.jumper-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.jumper-label {
  color: var(--paper-muted);
}

.page-input {
  width: 56px;
  padding: 4px 8px;
  border: 1px solid var(--paper-line);
  border-radius: 3px;
  text-align: center;
  font-size: 15px;
  color: var(--paper-ink);
  background: var(--paper);
}

.page-input:focus {
  outline: none;
  border-color: var(--pine);
  box-shadow: 0 0 0 2px rgba(47, 93, 70, 0.18);
}

/* Image mode: wider container for full-page images */
@media (min-width: 768px) {
  .reader-view:has(.image-page) {
    max-width: 900px;
  }
}

/* ---- 划线笔记（第 9 步）---- */

.paragraph.flash-para {
  background: rgba(47, 93, 70, 0.14);
  transition: background 0.25s;
}

/* 段落级降级标记（9.5）：这一段有笔记锚点失效 —— 绝不静默错位 */
.paragraph.note-lost {
  box-shadow: inset 3px 0 0 var(--note-mark);
  padding-left: 9px;
}

.paragraph.note-lost.playing-para {
  box-shadow: inset 3px 0 0 var(--note-mark), 0 0 0 6px var(--highlight-bg);
}

.word.note-yellow { background: var(--note-yellow); }
.word.note-green { background: var(--note-green); }
.word.note-blue { background: var(--note-blue); }
.word.note-pink { background: var(--note-pink); }

@media (prefers-color-scheme: dark) {
  .word.note-yellow { background: var(--note-yellow); }
  .word.note-green { background: var(--note-green); }
  .word.note-blue { background: var(--note-blue); }
  .word.note-pink { background: var(--note-pink); }
}

.note-bar {
  position: fixed;
  z-index: 90;
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--paper);
  border: 1px solid var(--paper-line);
  border-radius: 12px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  padding: 6px 10px;
}

.note-bar-label {
  font-size: 12px;
  color: var(--paper-muted);
}

.note-color {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 1px solid rgba(0, 0, 0, 0.25);
  cursor: pointer;
  padding: 0;
}

.note-color.c-yellow { background: var(--note-yellow); }
.note-color.c-green { background: var(--note-green); }
.note-color.c-blue { background: var(--note-blue); }
.note-color.c-pink { background: var(--note-pink); }

.note-bar-sep {
  width: 1px;
  height: 18px;
  background: var(--paper-line);
}

.note-bar-btn {
  border: none;
  background: none;
  color: var(--pine);
  font-size: 13px;
  cursor: pointer;
  padding: 2px 4px;
}

/* 查词／朗读：浮条上的主操作，压过四色圆点（但仍是轻量文字按钮） */
.note-bar-action {
  font-weight: 600;
}

/* ---- 缺书占位（第 9 步 9.4）---- */

.missing-state {
  max-width: 560px;
  margin: 48px auto;
  padding: 20px 18px;
  border: 1px solid var(--paper-line);
  border-radius: 12px;
  background: var(--paper-surface);
  text-align: center;
}

.missing-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--paper-ink);
}

.missing-body {
  margin: 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--paper-muted);
}

.missing-actions {
  margin-top: 14px;
  display: flex;
  gap: 10px;
  justify-content: center;
  flex-wrap: wrap;
}

.missing-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  border: 1px solid var(--paper-line);
  background: var(--paper);
  color: var(--pine);
  border-radius: 3px;
  padding: 0 16px;
  font-size: 14px;
  cursor: pointer;
  text-decoration: none;
}

.missing-why {
  margin: 14px 0 0;
  font-size: 12px;
  color: var(--paper-muted);
  word-break: break-word;
}
</style>
