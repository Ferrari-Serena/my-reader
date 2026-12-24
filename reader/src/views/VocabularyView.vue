<template>
  <div class="vocabulary-view">
    <!-- 五态：loading / error（产品方案 v1 §2.4） -->
    <div v-if="vocabLoading" class="placeholder-state">
      <div class="spinner"></div>
      <p>正在加载生词本…</p>
    </div>
    <div v-else-if="vocabError" class="placeholder-state">
      <p>生词本读取失败，请重试。</p>
      <button class="action-btn primary" type="button" @click="reloadVocab">重试</button>
    </div>
    <template v-else>
      <!-- Header: count + 工具浮层入口（⋯） -->
      <div class="vocab-header">
        <span class="vocab-count">{{ countLabel }}</span>
        <button
          class="menu-btn"
          type="button"
          aria-label="工具与备份"
          aria-haspopup="dialog"
          @click.stop="openTools"
        >⋯</button>
        <input ref="fileInput" type="file" accept=".json,application/json" style="display:none" @change="doImportBackup" />
      </div>

      <!-- 工具浮层：导出备份／导入备份／清空生词本（同步入口只在「我的」） -->
      <Teleport to="body">
        <div v-if="toolsOpen" class="tool-overlay" @click.self="closeTools">
          <div class="tool-sheet" role="dialog" aria-modal="true" aria-label="工具与备份">
            <div class="tool-header">
              <h3>工具与备份</h3>
              <button class="tool-close" type="button" aria-label="关闭" @click="closeTools">✕</button>
            </div>
            <template v-if="!clearConfirming">
              <button class="tool-item" type="button" @click="doExportBackup">导出备份</button>
              <button class="tool-item" type="button" @click="pickImportBackup">导入备份</button>
              <button class="tool-item danger" type="button" :disabled="vocab.count.value === 0" @click="clearConfirming = true">清空生词本</button>
            </template>
            <template v-else>
              <p class="tool-confirm">清空生词本（{{ vocab.count.value }} 个生词）？清空后无法恢复。</p>
              <div class="tool-actions">
                <button class="action-btn" type="button" @click="clearConfirming = false">取消</button>
                <button class="action-btn primary" type="button" @click="doClearAll">清空</button>
              </div>
            </template>
          </div>
        </div>
      </Teleport>

      <!-- 筛选浮层：SAT／AP、章节（chips 只留五档时间/状态） -->
      <Teleport to="body">
        <div v-if="filterOpen" class="tool-overlay" @click.self="filterOpen = false">
          <div class="tool-sheet" role="dialog" aria-modal="true" aria-label="筛选">
            <div class="tool-header">
              <h3>筛选</h3>
              <button class="tool-close" type="button" aria-label="关闭" @click="filterOpen = false">✕</button>
            </div>
            <p class="filter-label">词表</p>
            <div class="filter-row">
              <button
                v-for="lv in levelOptions" :key="lv.value"
                class="chip" :class="{ active: levelFilter === lv.value }"
                type="button" @click="levelFilter = lv.value"
              >{{ lv.label }}</button>
            </div>
            <p class="filter-label">章节</p>
            <div class="filter-row">
              <select
                v-if="chapterOptions.length" v-model="chapterFilter" class="chapter-select" aria-label="按章节筛选"
              >
                <option value="">全部章节</option>
                <option v-for="ch in chapterOptions" :key="ch" :value="ch">{{ ch }}</option>
              </select>
              <span v-else class="filter-empty">还没有带章节的生词</span>
            </div>
            <div class="tool-actions">
              <button class="action-btn" type="button" @click="clearFilters">清除筛选</button>
              <button class="action-btn primary" type="button" @click="filterOpen = false">完成</button>
            </div>
          </div>
        </div>
      </Teleport>

      <!-- Search -->
      <input
        v-model="searchInput"
        class="vocab-search"
        type="search"
        placeholder="搜索生词或释义"
      />

      <!-- Filter chips + sort -->
      <div class="vocab-controls">
        <div class="filter-chips">
          <button
            v-for="f in filterOptions" :key="f.value"
            :class="['chip', { active: filter === f.value }]"
            type="button"
            @click="filter = f.value"
          >{{ f.label }}</button>
          <button
            class="chip"
            :class="{ active: extraFilterCount > 0 }"
            type="button"
            @click="filterOpen = true"
          >筛选{{ extraFilterCount ? '（' + extraFilterCount + '）' : '' }}</button>
        </div>
        <select v-model="sortBy" class="sort-select" aria-label="排序方式">
          <option value="recent">最近添加</option>
          <option value="alpha">A–Z</option>
          <option value="chapter">按章节</option>
        </select>
      </div>

      <!-- Toast -->
      <div v-if="toast" class="vocab-toast">{{ toast }}</div>

      <!-- Empty state -->
      <div v-if="vocab.count.value === 0" class="empty-state">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3z" />
            <path d="M15 3v6h6" />
            <path d="M8 13h8" />
            <path d="M8 17h5" />
          </svg>
        </div>
        <p>还没有生词。</p>
        <p class="empty-hint">阅读时点单词，选「＋ 加入生词本」。</p>
        <div class="empty-actions">
          <router-link to="/books" class="action-btn primary">去书架</router-link>
          <button class="action-btn" type="button" @click="fileInput?.click()">导入备份</button>
        </div>
      </div>

      <!-- No match -->
      <div v-else-if="filtered.length === 0" class="empty-state">
        <p>没有符合条件的生词。</p>
        <div class="empty-actions">
          <button class="action-btn" type="button" @click="clearFilters">清除筛选</button>
        </div>
      </div>

      <!-- Word list -->
      <div v-else class="word-list">
        <div
          v-for="entry in filtered" :key="entry.word"
          :class="['word-card', { expanded: expanded === entry.word }]"
          @click="toggleExpand(entry.word)"
        >
          <div class="card-row">
            <div class="card-main">
              <div class="card-title">
                <span class="card-word">{{ entry.word }}</span>
                <span v-if="entry.snapshot.phonetic" class="phonetic">{{ entry.snapshot.phonetic }}</span>
                <span v-if="entry.snapshot.partOfSpeech" class="pos-tag">{{ entry.snapshot.partOfSpeech }}</span>
                <span v-if="entry.snapshot.level" class="level-tag" :class="entry.snapshot.level.toLowerCase()">
                  ★ {{ entry.snapshot.level }}
                </span>
              </div>
              <div v-if="expanded !== entry.word" class="card-def-preview">
                {{ entry.snapshot.definitions[0] || DEF_MISSING }}
              </div>
            </div>
            <button class="speak-btn" title="朗读" @click.stop="speak(entry.word)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M11 5 6 9H2v6h4l5 4V5z" />
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
              </svg>
            </button>
          </div>

          <div v-if="expanded === entry.word" class="card-detail" @click.stop>
            <ol v-if="entry.snapshot.definitions.length" class="def-list">
              <li v-for="(def, i) in entry.snapshot.definitions" :key="i">{{ def }}</li>
            </ol>
            <p v-else class="def-pending">{{ DEF_MISSING }}</p>
            <div v-if="entry.snapshot.chapters.length" class="card-chapters">
              <span class="chapters-label">出现章节：</span>
              <span v-for="ch in entry.snapshot.chapters" :key="ch" class="chapter-badge">{{ ch }}</span>
            </div>
            <div class="card-footer">
              <span class="added-at">添加于 {{ formatDate(entry.addedAt) }}</span>
              <button
                :class="['remove-btn', { confirming: removeConfirm === entry.word }]"
                type="button"
                @click.stop="onRemove(entry.word)"
              >{{ removeConfirm === entry.word ? '确认删除？' : '删除' }}</button>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useVocabulary } from '../composables/useVocabulary'
import { useTTS } from '../composables/useTTS.js'

const tts = useTTS()
const vocab = useVocabulary()

// partial：释义还缺时的统一句（产品方案 v1 §3.5）
const DEF_MISSING = '释义还没补全。联网时在阅读页点一下这个词即可。'

onMounted(() => { reloadVocab() })

function reloadVocab() {
  return vocab.init().catch(() => {})
}

const vocabLoading = computed(() => !vocab.loaded.value && !vocab.loadError.value)
const vocabError = computed(() => !!vocab.loadError.value)

// ---- controls state ----

const searchInput = ref('')
const search = ref('') // debounced
const filter = ref('all')
const levelFilter = ref('') // '' | 'SAT' | 'AP'
const chapterFilter = ref('')
const sortBy = ref('recent')
const expanded = ref(null)
const toolsOpen = ref(false)
const clearConfirming = ref(false)
const filterOpen = ref(false)
const fileInput = ref(null)
const toast = ref('')
const removeConfirm = ref(null)

let searchTimer = null
watch(searchInput, (v) => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => { search.value = v.trim().toLowerCase() }, 200)
})

const filterOptions = [
  { value: 'all', label: '全部' },
  { value: 'due', label: '已到期' },
  { value: 'due7', label: '7 天内' },
  { value: 'learning', label: '学习中' },
  { value: 'review', label: '复习中' },
]

const levelOptions = [
  { value: '', label: '不限' },
  { value: 'SAT', label: 'SAT' },
  { value: 'AP', label: 'AP' },
]

const chapterOptions = computed(() => {
  const set = new Set()
  for (const e of Object.values(vocab.words.value)) {
    if (e.chapterId) set.add(e.chapterId)
  }
  return [...set].sort()
})

const extraFilterCount = computed(() => (levelFilter.value ? 1 : 0) + (chapterFilter.value ? 1 : 0))
const filtering = computed(() => filter.value !== 'all' || extraFilterCount.value > 0 || !!search.value)

const filtered = computed(() => {
  let list = Object.values(vocab.words.value)
  const now = Date.now()
  const horizon = now + 7 * 864e5
  if (filter.value === 'due') {
    // 已到期：due <= now
    list = list.filter(e => e.srs && e.srs.due && Date.parse(e.srs.due) <= now)
  } else if (filter.value === 'due7') {
    // 7 天内：now < due <= now+7d（与「已到期」互斥）
    list = list.filter(e => {
      if (!e.srs || !e.srs.due) return false
      const t = Date.parse(e.srs.due)
      return t > now && t <= horizon
    })
  } else if (filter.value === 'learning') {
    list = list.filter(e => e.srs && e.srs.state === 1)
  } else if (filter.value === 'review') {
    list = list.filter(e => e.srs && (e.srs.state === 2 || e.srs.state === 3))
  }
  if (levelFilter.value) {
    list = list.filter(e => e.snapshot.level === levelFilter.value)
  }
  if (chapterFilter.value) {
    list = list.filter(e => e.chapterId === chapterFilter.value)
  }
  if (search.value) {
    const q = search.value
    list = list.filter(e =>
      e.word.includes(q) || e.snapshot.definitions.join(' ').toLowerCase().includes(q)
    )
  }
  switch (sortBy.value) {
    case 'alpha':
      return list.sort((a, b) => a.word.localeCompare(b.word))
    case 'chapter':
      return list.sort((a, b) => (a.chapterId || 'zz').localeCompare(b.chapterId || 'zz'))
    default: // recent
      return list.sort((a, b) => b.addedAt.localeCompare(a.addedAt))
  }
})

const countLabel = computed(() => {
  if (filtering.value) return '显示 ' + filtered.value.length + ' 个'
  return '共 ' + vocab.count.value + ' 个生词'
})

function clearFilters() {
  filter.value = 'all'
  levelFilter.value = ''
  chapterFilter.value = ''
  searchInput.value = ''
  search.value = ''
  filterOpen.value = false
}

// ---- 工具浮层 ----

function openTools() {
  clearConfirming.value = false
  toolsOpen.value = true
}
function closeTools() {
  toolsOpen.value = false
  clearConfirming.value = false
}

// ---- interactions ----

function toggleExpand(word) {
  expanded.value = expanded.value === word ? null : word
  removeConfirm.value = null
}

let confirmTimer = null
async function onRemove(word) {
  if (removeConfirm.value !== word) {
    // 两步确认：首点变红，2.5s 未再点自动复原
    removeConfirm.value = word
    clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => { removeConfirm.value = null }, 2500)
    return
  }
  clearTimeout(confirmTimer)
  removeConfirm.value = null
  await vocab.remove(word)
  if (expanded.value === word) expanded.value = null
}

function speak(word) {
  tts.speak(word)
}

function formatDate(iso) {
  try { return new Date(iso).toLocaleDateString() } catch { return '' }
}

let toastTimer = null
function showToast(msg) {
  toast.value = msg
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = '' }, 3000)
}

// localStorage 写失败（配额/私有模式）只提示一次
watch(vocab.persistFailed, (failed) => {
  if (failed) showToast('保存失败 —— 存储可能已满，或正处于隐私模式')
})

// ---- export / import / clear ----

async function doExportBackup() {
  closeTools()
  const envelope = await vocab.exportBackup()
  const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `my-reader-backup-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
  const n = Object.keys(envelope.data.vocabulary.words).length
  const p = Object.keys(envelope.data.progress).length
  showToast(`备份已导出 —— ${n} 个生词、${p} 个阅读位置`)
}

function pickImportBackup() {
  closeTools()
  fileInput.value?.click()
}

async function doImportBackup(event) {
  const file = event.target.files?.[0]
  event.target.value = '' // 允许再次选同一文件
  if (!file) return
  try {
    const r = await vocab.importBackup(file)
    showToast(`备份已恢复 —— ${r.words.applied} 个生词、${r.tombstones} 条删除、${r.progress} 个位置`)
  } catch (e) {
    showToast(`恢复备份失败：${e.message}`)
  }
}

async function doClearAll() {
  const n = vocab.count.value
  if (!n) return
  closeTools()
  await vocab.clearAll()
  showToast('已清空全部生词')
}

function onKeydown(e) {
  if (e.key !== 'Escape') return
  if (toolsOpen.value) closeTools()
  else if (filterOpen.value) filterOpen.value = false
}

onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown)
  clearTimeout(searchTimer)
  clearTimeout(confirmTimer)
  clearTimeout(toastTimer)
})
</script>

<style scoped>
.vocabulary-view {
  max-width: 390px;
  margin: 0 auto;
  padding: 12px 14px 24px;
  color: var(--text);
  font-size: 14px;
}

.placeholder-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 48px 16px;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}

/* ---- header ---- */
.vocab-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.vocab-count {
  font-size: 13px;
  color: var(--muted);
}

.menu-btn {
  border: 1px solid var(--faint);
  background: var(--bg);
  color: var(--text);
  border-radius: var(--radius-btn);
  width: 44px;
  height: 44px;
  font-size: 16px;
  cursor: pointer;
}

/* ---- 工具浮层 / 筛选浮层 ---- */
.tool-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
}

.tool-sheet {
  width: 100%;
  max-width: 500px;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--line);
  border-bottom: none;
  border-radius: var(--radius-card) var(--radius-card) 0 0;
  padding: 12px 16px 16px;
  box-sizing: border-box;
}

.tool-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}

.tool-header h3 {
  margin: 0;
  font-family: var(--font-display);
  font-size: 16px;
  color: var(--ink);
  font-weight: 600;
}

.tool-close {
  min-width: 44px;
  min-height: 44px;
  border: none;
  background: none;
  color: var(--muted);
  font-size: 18px;
  cursor: pointer;
  padding: 0;
}

.tool-item {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 0 4px;
  border: none;
  background: none;
  text-align: left;
  font-size: 14px;
  color: var(--text);
  cursor: pointer;
}

.tool-item:hover { background: var(--surface); }
.tool-item.danger { color: var(--danger); }
.tool-item:disabled { opacity: 0.5; cursor: default; }

.tool-confirm {
  margin: 8px 0 12px;
  font-size: 13px;
  color: var(--ink);
  line-height: 1.6;
}

.tool-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 12px;
}

.filter-label {
  margin: 10px 0 6px;
  font-size: 12px;
  color: var(--muted);
}

.filter-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}

.filter-empty { font-size: 12px; color: var(--muted); }

/* ---- search & controls ---- */
.vocab-search {
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  font-size: 14px;
  background: var(--bg);
  color: var(--text);
  margin-bottom: 12px;
  box-sizing: border-box;
}

.vocab-controls {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.filter-chips {
  display: flex;
  gap: 6px;
  align-items: center;
  overflow-x: auto;
}

.chip {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}

.chip.active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.chapter-select, .sort-select {
  min-height: 44px;
  padding: 0 8px;
  border-radius: 3px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
}

/* ---- toast ---- */
.vocab-toast {
  padding: 10px 14px;
  border-radius: 3px;
  background: var(--surface);
  color: var(--text);
  font-size: 14px;
  margin-bottom: 12px;
}

/* ---- empty state ---- */
.empty-state {
  text-align: center;
  padding: 48px 16px;
  color: var(--muted);
}

.empty-icon {
  width: 48px;
  height: 48px;
  margin: 0 auto 8px;
  color: var(--muted);
}
.empty-icon svg { display: block; width: 100%; height: 100%; }
.empty-hint { font-size: 13px; }

.empty-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
  margin-top: 16px;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid var(--faint);
  border-radius: var(--radius-btn);
  background: var(--bg);
  font-size: 14px;
  cursor: pointer;
  color: var(--text);
  text-decoration: none;
}

.action-btn.primary {
  background: var(--accent);
  color: var(--accent-text);
  border-color: var(--accent);
  box-shadow: var(--btn-shadow);
}

/* ---- word cards ---- */
.word-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.word-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  background: var(--card);
  box-shadow: var(--shadow-card);
  cursor: pointer;
  transition: border-color 0.15s;
}

.word-card:hover { border-color: var(--faint); }

.word-card.expanded {
  border-color: var(--accent);
}

.card-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}

.card-main { flex: 1; min-width: 0; }

.card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.card-word {
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 600;
  color: var(--ink);
}

.phonetic {
  font-size: 13px;
  color: var(--muted);
}

.pos-tag, .chapter-badge {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  border: 1px solid var(--line);
  border-radius: 999px;
}

.level-tag {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  border: 1px solid var(--line);
  border-radius: 999px;
}

.card-def-preview {
  font-size: 14px;
  color: var(--muted);
  margin-top: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.speak-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: none;
  background: none;
  color: var(--muted);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}
.speak-btn:hover { color: var(--ink); }
.speak-btn svg { width: 20px; height: 20px; }

/* ---- expanded detail ---- */
.card-detail {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  cursor: default;
}

.def-list {
  margin: 0 0 10px;
  padding-left: 20px;
}

.def-list li {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text);
  margin-bottom: 4px;
}

.def-pending {
  font-size: 13px;
  color: var(--muted);
}

.card-chapters {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.chapters-label {
  font-size: 12px;
  color: var(--muted);
}

.card-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.added-at {
  font-size: 12px;
  color: var(--muted);
}

.remove-btn {
  min-height: 44px;
  padding: 0 14px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--muted);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}

.remove-btn.confirming {
  background: var(--danger);
  border-color: var(--danger);
  color: var(--bg);
}
</style>
