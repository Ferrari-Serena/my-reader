<template>
  <Teleport to="body">
    <Transition name="popup">
      <div v-if="visible" class="popup-overlay" @click.self="$emit('close')">
        <div class="popup-card">
          <div class="popup-handle"></div>
          <div class="popup-header">
            <div class="popup-title">
              <h3 class="popup-word">{{ word }}</h3>
              <span v-if="dictEntry?.phonetic" class="popup-ipa">{{ dictEntry.phonetic }}</span>
              <span v-if="dictEntry?.partOfSpeech" class="popup-pos">{{ dictEntry.partOfSpeech }}</span>
            </div>
            <div class="popup-header-actions">
              <button class="popup-speak" @click="speakWord">听发音</button>
              <button class="popup-close" @click="$emit('close')">✕</button>
            </div>
          </div>

          <!-- 词组义项弹窗（细案 v3 §5.4 三分支）：有可见 senses 时替代单词义区域 -->
          <div v-if="hasSenses" class="phrase-sense-panel">
            <section v-if="currentSense" class="sense-block">
              <h4 class="sense-label">本句义<span v-if="showReferenceNote">（仅供参考）</span></h4>
              <p class="sense-current">{{ currentSense.zh }}</p>
              <p v-if="cloudSourceText" class="sense-source">{{ cloudSourceText }}</p>
            </section>
            <!-- 显示门不过：正在判断本句义时显示轻提示，否则回落句 -->
            <p v-else-if="cloudLoading" class="sense-unresolved sense-loading">正在确定本句义…</p>
            <p v-else class="sense-unresolved sense-fallback">{{ fallbackLine }}</p>
            <!-- Wave 2：本地 zero ＋ 云端 uncertain 时的弱措辞提醒（非断言） -->
            <p v-if="hintVisible" class="sense-hint">{{ hintText }}</p>

            <!-- Wave 2：本地纠正入口（只写本机缓存，不上报服务端） -->
            <div class="sense-correct">
              <button
                type="button"
                class="correct-toggle"
                :aria-expanded="correctOpen ? 'true' : 'false'"
                @click="correctOpen = !correctOpen"
              >📝 纠正义项</button>
              <div v-if="correctOpen" class="correct-list" role="group" aria-label="选择正确的义项">
                <button
                  v-for="s in correctOptions"
                  :key="s.rank"
                  type="button"
                  class="correct-option"
                  :class="{ on: currentSense && currentSense.rank === s.rank }"
                  @click="pickCorrection(s.rank)"
                >{{ s.rank }}. {{ s.zh }}</button>
              </div>
            </div>

            <section class="sense-block">
              <h4 class="sense-label">词典义</h4>
              <ol class="sense-list">
                <li
                  v-for="s in visibleSenses"
                  :key="s.rank"
                  class="sense-item"
                  :class="{ 'sense-hit': isHitSense(s), 'sense-current': isCurrentSense(s) }"
                >
                  <span>{{ s.zh }}</span>
                  <span v-if="isCurrentSense(s)" class="sense-star">（★ ＝ 本句用的这条<template v-if="showReferenceNote">，仅供参考</template>）</span>
                </li>
              </ol>
            </section>
            <p v-if="cloudUsed" class="sense-note">本句将用于模型释义</p>

            <!-- 搭配与例句：默认折叠；闸 B 放行且已有非空 pattern/examples 才渲染 -->
            <section v-if="fold.available" class="sense-block phrase-fold">
              <div class="fold-head">
                <h4 class="sense-label fold-title">{{ foldTitle }}</h4>
                <button
                  type="button"
                  class="fold-toggle"
                  :aria-expanded="foldOpen ? 'true' : 'false'"
                  @click="foldOpen = !foldOpen"
                >{{ foldOpen ? foldCollapseText : foldExpandText }}</button>
              </div>
              <div v-if="foldOpen" class="fold-body">
                <div v-if="fold.pattern" class="fold-group">
                  <p class="fold-sub">{{ foldPatternLabel }}</p>
                  <p class="sense-pattern">{{ fold.pattern }}</p>
                </div>
                <div v-if="fold.examples.length" class="fold-group">
                  <p class="fold-sub">{{ foldExamplesLabel }}</p>
                  <ul class="fold-examples">
                    <li v-for="(ex, i) in fold.examples" :key="i" class="sense-literal">
                      <template v-for="(seg, j) in ex.segments" :key="j">
                        <span v-if="seg.hit" class="ex-phrase">{{ seg.text }}</span>
                        <span v-else>{{ seg.text }}</span>
                      </template>
                      <span v-if="ex.attribution" class="fold-attr">{{ ex.attribution }}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </section>

            <details class="sense-debug">
              <summary class="fold-toggle">查看判定详情</summary>
              <p class="fold-sub">{{ debugDetail }}</p>
            </details>
          </div>

          <!-- 无 senses 但有 defs 的词组：直接显示词组义，不再落单词义 -->
          <div v-else-if="hasSimpleDefs" class="phrase-sense-panel">
            <section class="sense-block">
              <h4 class="sense-label">词组义</h4>
              <ol class="sense-list">
                <li v-for="(def, i) in phraseInfo.defs" :key="i" class="sense-item">
                  <span>{{ def }}</span>
                </li>
              </ol>
            </section>
          </div>

          <!-- 无 senses 的词组/普通词：保留旧弹窗内容 -->
          <template v-else>
            <div v-if="phraseInfo" class="phrase-banner">
              <span class="phrase-text">{{ phraseInfo.phrase }}</span>
              <span class="phrase-defs">{{ phraseInfo.defs.join('；') }}</span>
            </div>

            <!-- dict-zh 六态（D2）：loading／hit／english／miss／error／offline。
                 词组走专用值 'phrase'，六态不参与（前置 guard）；hasSenses／hasSimpleDefs 两支在上方。 -->
            <template v-if="lookupState !== 'phrase'">
              <div v-if="lookupState === 'loading'" class="popup-loading">
                <div class="spinner-sm"></div>
                <span>查词中…</span>
              </div>

              <template v-else-if="lookupState === 'hit' || lookupState === 'english'">
                <div v-if="dictEntry?.level" class="popup-meta">
                  <span class="level-tag" :class="dictEntry.level.toLowerCase()">
                    ★ {{ dictEntry.level }}
                  </span>
                </div>

                <ol v-if="dictEntry?.definitions?.length" class="def-list">
                  <li v-for="(def, i) in dictEntry.definitions" :key="i" class="def-item">
                    {{ def }}
                  </li>
                </ol>
                <p v-else-if="dictEntry?.notFound" class="notfound-hint">
                  该词条暂无本地释义，可跳转至 Merriam-Webster 外部词典查询（第三方网站，请遵守其服务条款）。
                  <template v-if="dictEntry.suggestions?.length">
                    你是不是想查：{{ dictEntry.suggestions.slice(0, 3).join('、') }}？
                  </template>
                </p>

                <div class="popup-chapters" v-if="dictEntry?.chapters?.length">
                  <span class="chapters-label">出现章节：</span>
                  <span v-for="ch in dictEntry.chapters" :key="ch" class="chapter-badge">{{ ch }}</span>
                </div>
              </template>

              <div v-else-if="lookupState === 'miss'" class="popup-state">
                <p>{{ missCopy }}</p>
              </div>

              <div v-else-if="lookupState === 'error'" class="popup-state">
                <p>网络或限额，请稍后重试。</p>
              </div>

              <div v-else-if="lookupState === 'offline'" class="popup-state">
                <p>{{ OFFLINE_COPY }}</p>
              </div>

              <div v-if="showActions" class="popup-actions">
                <button v-if="isSaved" class="action-btn saved wide" @click="$emit('remove-vocab', word)">
                  ✓ 已在生词本
                </button>
                <button v-else class="action-btn primary wide" @click="addToVocab">
                  ＋ 加入生词本
                </button>
                <button
                  v-if="lookupState === 'miss' || lookupState === 'error'"
                  class="action-btn"
                  @click="lookupOnline"
                >
                  🌐 在线查词
                </button>
              </div>
            </template>
          </template>
          <p v-if="dictEntry?.phonetic" class="popup-foot">音标仅供参考</p>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup>
import { ref, watch } from 'vue'
import { useTTS } from '../composables/useTTS.js'
import {
  buildPopupModel,
  cloudNoteVisible,
  missingSenseHint,
  PHRASE_MISSING_SENSE_HINT,
  PHRASE_FOLD_TITLE,
  PHRASE_FOLD_PATTERN_LABEL,
  PHRASE_FOLD_EXAMPLES_LABEL,
  PHRASE_FOLD_EXPAND,
  PHRASE_FOLD_COLLAPSE,
} from '../utils/phraseDisplay.js'

const props = defineProps({
  word: { type: String, default: '' },
  dictEntry: { type: Object, default: null },
  // 六态唯一来源（'idle'|'loading'|'hit'|'english'|'miss'|'error'|'offline'|'phrase'）
  lookupState: { type: String, default: 'idle' },
  zhReason: { type: String, default: '' }, // 'miss_dict'|'miss_empty'|'miss_shard'|'miss_net'|命中 result
  isSaved: { type: Boolean, default: false },
  phraseInfo: { type: Object, default: null } // { phrase, defs: [] }
})

const emit = defineEmits(['close', 'add-vocab', 'remove-vocab', 'speak', 'online', 'correct-sense'])

// 三句未收/离线文案（冻结包 §1⑥ 候选句，终稿归 PD）
const MISS_DICT_COPY = '词典已加载，里面没有这个词。'
const MISS_EMPTY_COPY = '词典里有这个词，但没有释义。'
const OFFLINE_COPY = '这个词所在的字母分片还没到本机。'

const tts = useTTS()
const visible = computed(() => !!props.word)

// 显示门与三分支（细案 v3 §5.4／PD delta §1）：纯函数在 utils/phraseDisplay.js
const model = computed(() => buildPopupModel(props.phraseInfo))

const hasSenses = computed(() => model.value.mode === 'senses')

const hasSimpleDefs = computed(() =>
  model.value.mode === 'defs' &&
  Array.isArray(props.phraseInfo?.defs) &&
  props.phraseInfo.defs.length > 0
)

const resolution = computed(() =>
  props.phraseInfo?.resolution || { state: 'zero', rank: null, hits: [] }
)
const cloudLoading = computed(() => resolution.value.cloudStatus === 'loading')
// 「★ 仅供参考」：模型/规则判定都只是参考；用户自己纠正义项（corrected）不标。
const showReferenceNote = computed(() => resolution.value.cloudSource !== 'corrected')
const cloudUsed = computed(() => cloudNoteVisible(resolution.value))
const debugDetail = computed(() => {
  const r = resolution.value || {}
  const parts = [`本地：${r.state || 'zero'}`]
  if (r.cloudStatus) parts.push(`云端：${r.cloudStatus}${r.cloudReason ? `(${r.cloudReason})` : ''}`)
  if (r.cloudSource) parts.push(`来源：${r.cloudSource}`)
  return parts.join(' ｜ ')
})
const hintVisible = computed(() => missingSenseHint(resolution.value))
const hintText = PHRASE_MISSING_SENSE_HINT
const correctOpen = ref(false)
const correctOptions = computed(() => (Array.isArray(props.phraseInfo?.senses) ? props.phraseInfo.senses : []))
function pickCorrection(rank) {
  correctOpen.value = false
  emit('correct-sense', rank)
}

const visibleSenses = computed(() => model.value.senses)
const currentSense = computed(() => model.value.currentSense)
const fallbackLine = computed(() => model.value.fallbackLine)
const fold = computed(() => model.value.fold)
const foldTitle = PHRASE_FOLD_TITLE
const foldPatternLabel = PHRASE_FOLD_PATTERN_LABEL
const foldExamplesLabel = PHRASE_FOLD_EXAMPLES_LABEL
const foldExpandText = PHRASE_FOLD_EXPAND
const foldCollapseText = PHRASE_FOLD_COLLAPSE
const foldOpen = ref(false)
watch(() => props.word, () => { foldOpen.value = false; correctOpen.value = false })

const hitRanks = computed(() => (resolution.value.hits || []).map(hit => hit.rank))

const isHitSense = (sense) => hitRanks.value.includes(sense.rank)
const isCurrentSense = (sense) => currentSense.value?.rank === sense.rank

/** 未收态文案：miss_dict／miss_empty 各一句，别把「词不在词典」说成「没缓存」 */
const missCopy = computed(() => (
  props.zhReason === 'miss_empty' ? MISS_EMPTY_COPY : MISS_DICT_COPY
))

/** 动作条只在六态中的五个态出现（loading／idle 不出现） */
const showActions = computed(() => (
  ['hit', 'english', 'miss', 'error', 'offline'].includes(props.lookupState)
))

/** 来源标签：说「这话从哪来」，不说「有多确定」（仅本句义确实展示时出现）。 */
const cloudSourceText = computed(() => {
  if (resolution.value.state !== 'cloud' || resolution.value.cloudStatus !== 'cloud') return ''
  const source = resolution.value.cloudSource
  if (source === 'cache') return '缓存判断'
  if (source === 'legacy') return '旧版判断'
  if (source === 'model') return '模型判断'
  if (source === 'corrected') return '已纠正'
  return ''
})

function speakWord() {
  tts.speak(props.word)
  emit('speak')
}

function addToVocab() {
  emit('add-vocab', props.word)
}

function lookupOnline() {
  emit('online')
  window.open(`https://www.merriam-webster.com/dictionary/${props.word}`, '_blank')
}
</script>

<script>
import { computed } from 'vue'
export default { inheritAttrs: false }
</script>

<style>
.popup-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  z-index: 300;
  display: flex;
  justify-content: center;
  align-items: flex-end;
  padding: 16px;
}

.popup-card {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--line);
  border-bottom: none;
  border-radius: var(--radius-card) var(--radius-card) 0 0;
  width: 100%;
  max-width: 500px;
  max-height: 60vh;
  overflow-y: auto;
  padding: 12px 16px 0;
  box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.12);
}

.popup-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 12px;
}

.popup-word {
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 600;
  line-height: 28px;
  margin: 0;
  color: var(--ink);
}

.popup-close {
  background: none;
  border: none;
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  color: var(--muted);
  cursor: pointer;
  padding: 0;
}

.popup-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  padding: 16px 0;
}

/* 词组信息行 */
.phrase-banner {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  margin-bottom: 12px;
  background: var(--surface);
  border-left: 3px solid var(--pine);
  border-radius: var(--radius-btn);
}

.phrase-text {
  font-weight: 600;
  font-size: 15px;
  color: var(--ink);
}

.phrase-defs {
  font-size: 13px;
  color: var(--muted);
}

/* 词组义项四块弹窗（§5.7） */
.phrase-sense-panel {
  margin-bottom: 4px;
}

.sense-block {
  padding: 12px 0;
  border-bottom: 1px solid var(--line);
}

.sense-block:last-child {
  border-bottom: none;
  padding-bottom: 0;
}

.sense-label {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}

.sense-current {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  line-height: 1.4;
  color: var(--ink);
}

.sense-unresolved {
  margin: 0;
  font-size: 14px;
  line-height: 1.5;
  color: var(--muted);
}

.sense-source {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.sense-note {
  margin: 6px 0 0;
  font-size: 11px;
  color: var(--muted);
}

.sense-list {
  margin: 0;
  padding-left: 20px;
}

.sense-item {
  margin-bottom: 6px;
  font-size: 15px;
  line-height: 1.5;
  color: var(--text);
}

.sense-item.sense-hit {
  font-weight: 600;
}

.sense-item.sense-current {
  font-weight: 700;
  color: var(--pine);
}

.sense-star {
  margin-left: 4px;
  font-size: 12px;
  color: var(--pine);
  white-space: nowrap;
}

.sense-fallback {
  padding: 10px 0 2px;
  border-bottom: 1px solid var(--line);
}

.phrase-fold .fold-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.phrase-fold .fold-title {
  margin: 0;
}

.fold-toggle {
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-btn);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
}

.fold-sub {
  margin: 8px 0 4px;
  font-size: 12px;
  color: var(--muted);
}

.fold-examples {
  margin: 0;
  padding-left: 18px;
}

.sense-pattern {
  margin: 0 0 6px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}

.sense-literal {
  margin: 0;
  font-size: 14px;
  line-height: 1.5;
  color: var(--text);
}

.fold-attr {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--muted);
}

/* Wave 2：缺失义项弱提示（灰色小字，非断言） */
.sense-hint {
  margin: 4px 0 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

/* Wave 2：本地纠正入口（低频低权重） */
.sense-correct {
  margin: 2px 0 8px;
}

.correct-toggle {
  min-height: 32px;
  padding: 0 6px;
  border: none;
  background: none;
  color: var(--muted);
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}

.correct-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}

.correct-option {
  min-height: 32px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-btn);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.correct-option.on {
  border-color: var(--accent-color);
  color: var(--accent-color);
}

/* 例句内词组高亮：与正文词组高亮同一套底色／下划线（全局设计，不针对某条） */
.ex-phrase {
  background: var(--phrase-bg, rgba(52, 199, 89, 0.10));
  border-bottom: 2px solid var(--success-color);
  border-radius: 2px;
  padding: 0 2px;
}

.spinner-sm {
  width: 16px;
  height: 16px;
  border: 2px solid var(--line);
  border-top-color: var(--ink);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.popup-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.phonetic {
  color: var(--muted);
  font-size: 14px;
}

.pos-tag {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  font-style: italic;
}

.level-tag {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  font-weight: 600;
}

.def-list {
  margin: 0 0 16px;
  padding-left: 20px;
}

.def-item {
  margin-bottom: 6px;
  font-size: 15px;
  line-height: 1.5;
  color: var(--text);
}

.popup-chapters {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.chapters-label {
  font-size: 12px;
  color: var(--muted);
}

.chapter-badge {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
}

.popup-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-btn);
  background: var(--bg);
  font-size: 14px;
  cursor: pointer;
  color: var(--text);
  transition: background 0.2s;
}

.action-btn:hover {
  background: var(--surface);
}

.action-btn.saved {
  border-color: var(--success);
  color: var(--success);
  background: transparent;
}

.notfound-hint {
  font-size: 13px;
  color: var(--muted);
  font-style: italic;
  margin: 4px 0 12px;
}

.action-btn.primary {
  background: var(--ink);
  color: var(--bg);
  border-color: var(--ink);
  box-shadow: var(--btn-shadow);
  box-shadow: var(--btn-shadow);
}

.popup-notfound {
  text-align: center;
  padding: 16px 0;
  color: var(--muted);
}

/* 六态：未收／网络·限额／离线 */
.popup-state {
  padding: 12px 0;
  color: var(--muted);
  font-size: 14px;
  line-height: 1.5;
}

.popup-state p {
  margin: 0 0 12px;
}

.popup-notfound .action-btn {
  margin-top: 8px;
}

/* Transitions */
.popup-enter-active,
.popup-leave-active {
  transition: opacity 0.25s ease;
}

.popup-enter-active .popup-card,
.popup-leave-active .popup-card {
  transition: transform 0.25s ease;
}

.popup-enter-from,
.popup-leave-to {
  opacity: 0;
}

.popup-enter-from .popup-card,
.popup-leave-to .popup-card {
  transform: translateY(100%);
}

/* Desktop: center card */
@media (min-width: 768px) {
  .popup-overlay {
    align-items: center;
  }
  .popup-card {
    border-radius: 12px;
    border-bottom: 1px solid var(--line);
    max-height: 70vh;
  }
}
.popup-handle { width: 36px; height: 4px; background: var(--line); border-radius: 2px; margin: 0 auto 10px; }
.popup-title { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.popup-ipa { font-size: 12px; color: var(--muted); }
.popup-pos { font-size: 12px; border: 1px solid var(--line); border-radius: 3px; padding: 1px 4px; color: var(--muted); }
.popup-header-actions { display: flex; align-items: center; gap: 8px; }
.popup-speak { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; border: 1px solid var(--line); background: transparent; border-radius: 3px; padding: 0 8px; font-size: 12px; color: var(--text); cursor: pointer; }
.cloud-note { border: 1px dashed var(--line); border-radius: 3px; padding: 8px 10px; margin: 10px 0; background: var(--surface); }

.popup-close:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.cloud-note .sense-unresolved { margin: 0; }
.action-btn.wide { flex: 1; padding: 0 12px; font-size: 13px; }
.popup-foot { border-top: 1px solid var(--line); text-align: center; font-size: 12px; color: var(--muted); padding: 8px 0 12px; margin-top: 10px; }
</style>
