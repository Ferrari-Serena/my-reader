<template>
  <div class="vocabulary-view">
    <!-- Header: count + overflow menu -->
    <div class="vocab-header">
      <span class="vocab-count">共 {{ vocab.count.value }} 个生词 · 当前 {{ filtered.length }} 个</span>
      <div class="menu-wrap">
        <button class="menu-btn" @click.stop="menuOpen = !menuOpen">⋯</button>
        <div v-if="menuOpen" class="menu-dropdown" @click.stop>
          <button class="menu-item" @click="doExportBackup">⬇ 导出备份</button>
          <button class="menu-item" @click="fileInput?.click(); menuOpen = false">⬆ 导入备份</button>
          <button class="menu-item" @click="showSyncPanel = true; menuOpen = false">↻ 同步</button>
          <button class="menu-item danger" @click="doClearAll">清空全部</button>
        </div>
      </div>
      <input ref="fileInput" type="file" accept=".json,application/json" style="display:none" @change="doImportBackup" />
    </div>

    <!-- 18.1 本机统计：本周新增＋掌握度分层；只读已有数据，不上传 -->
    <div class="vocab-stats" v-if="vocabStats">
      <span>本周新增 <b>{{ vocabStats.weekNew }}</b></span>
      <span>新学 <b>{{ vocabStats.mastery.new }}</b></span>
      <span>学习中 <b>{{ vocabStats.mastery.learning }}</b></span>
      <span>复习中 <b>{{ vocabStats.mastery.review }}</b></span>
    </div>

    <!-- Sync Panel -->
    <Teleport to="body">
      <Transition name="popup">
        <div v-if="showSyncPanel" class="popup-overlay" @click.self="showSyncPanel = false">
          <div class="popup-card sync-panel">
            <div class="popup-header">
              <h3>↻ 同步</h3>
              <button class="popup-close" @click="showSyncPanel = false">✕</button>
            </div>
            <div v-if="sync.paired.value" class="sync-status">
              <p>✅ 已同步到账号</p>
              <p class="sync-hint" v-if="sync.lastSync.value">
                上次同步：{{ sync.lastSync.value.toLocaleString() }}
              </p>
              <!-- 4.4 同步可见：待上传数 / 拒收 / 冲突账本 -->
              <p class="sync-hint" v-if="sync.pending.value > 0">
                待上传：<strong>{{ sync.pending.value }}</strong>
              </p>
              <p v-else class="sync-hint">所有改动已上传 ✓</p>
              <p class="sync-hint warn" v-if="sync.rejected.value > 0">
                本机有 {{ sync.rejected.value }} 项改动比另一台设备旧，已采用较新的版本。
              </p>
              <p v-if="sync.error.value" class="sync-error">{{ sync.error.value }}</p>
              <!-- 拉 + 推都做：只 pull 的话，本机这次的改动要等下一次变异才会上去 -->
              <button class="action-btn primary" @click="sync.syncNow(); showSyncPanel = false" :disabled="sync.pulling.value || sync.pushing.value">
                {{ (sync.pulling.value || sync.pushing.value) ? '同步中…' : '立即同步' }}
              </button>
              <details v-if="sync.conflicts.value.length" class="sync-conflicts">
                <summary>最近的同步事件（{{ sync.conflicts.value.length }}）</summary>
                <ul class="sync-conflict-list">
                  <li v-for="(c, i) in sync.conflicts.value" :key="i">{{ conflictText(c) }}</li>
                </ul>
                <button class="action-btn" type="button" @click="sync.clearConflicts()">清空</button>
              </details>
            </div>
            <div v-else>
              <div class="sync-section">
                <p class="sync-label">登录后可在多台设备间同步生词、笔记和书籍。</p>
                <p class="sync-hint">到「我的」页登录即可，不需要同步码。</p>
              </div>
              <p v-if="sync.error.value" class="sync-error">{{ sync.error.value }}</p>
            </div>
          </div>
        </div>
      </Transition>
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
          @click="filter = f.value"
        >{{ f.label }}</button>
        <select v-if="chapterOptions.length" v-model="chapterFilter" class="chapter-select" aria-label="按章节筛选">
          <option value="">全部章节</option>
          <option v-for="ch in chapterOptions" :key="ch" :value="ch">{{ ch }}</option>
        </select>
      </div>
      <select v-model="sortBy" class="sort-select" aria-label="排序方式">
        <option value="recent">最近添加</option>
        <option value="alpha">A – Z</option>
        <option value="chapter">按章节排序</option>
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
      <p>还没有收藏生词。</p>
      <p class="empty-hint">阅读时点任意单词，选择「+ 加入生词本」。</p>
      <div class="empty-actions">
        <router-link to="/books" class="action-btn primary">去书架</router-link>
        <button class="action-btn" @click="fileInput?.click()">导入备份</button>
      </div>
    </div>

    <!-- No match -->
    <div v-else-if="filtered.length === 0" class="empty-state">
      <p>没有符合当前筛选条件的生词。</p>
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
              {{ entry.snapshot.definitions[0] || '释义待补全 —— 联网打开一次这个词即可' }}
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
          <p v-else class="def-pending">释义待补全 —— 联网时在阅读页点一下这个词即可补上。</p>
          <div v-if="entry.snapshot.chapters.length" class="card-chapters">
            <span class="chapters-label">出现章节：</span>
            <span v-for="ch in entry.snapshot.chapters" :key="ch" class="chapter-badge">{{ ch }}</span>
          </div>
          <div class="card-footer">
            <span class="added-at">添加于 {{ formatDate(entry.addedAt) }}</span>
            <button
              :class="['remove-btn', { confirming: removeConfirm === entry.word }]"
              @click.stop="onRemove(entry.word)"
            >{{ removeConfirm === entry.word ? '确认删除？' : '删除' }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useVocabulary } from '../composables/useVocabulary'
import { useSync } from '../composables/useSync'
import { useTTS } from '../composables/useTTS.js'

const tts = useTTS()
const vocab = useVocabulary()

const vocabStats = computed(() => {
  const words = Object.values(vocab.words.value || {})
  const cutoff = Date.now() - 7 * 864e5
  let weekNew = 0
  const mastery = { new: 0, learning: 0, review: 0 }
  for (const e of words) {
    if (e.addedAt && Date.parse(e.addedAt) >= cutoff) weekNew++
    const st = e.srs ? e.srs.state : undefined
    if (st === 1) mastery.learning++
    else if (st === 2 || st === 3) mastery.review++
    else mastery.new++
  }
  return { weekNew, mastery }
})
vocab.init()

const sync = useSync()
const showSyncPanel = ref(false)

// 4.4 同步可见：把事件账本里的一条翻成一句人话
const CONFLICT_TEXT = {
  rejected: n => `本机 ${n} 项改动比另一台设备旧，已采用较新的版本`,
  'remote-delete': n => `另一台设备删除了 ${n} 项`,
  repush: n => `本机 ${n} 项改动已与另一台设备合并并重新上传`
}
function conflictText(c) {
  const make = CONFLICT_TEXT[c && c.kind]
  const what = make ? make((c && c.n) || 0) : ((c && c.kind) || '同步事件')
  const at = c && c.at ? new Date(c.at).toLocaleString() : ''
  return at ? `${at} — ${what}` : what
}


// ---- controls state ----

const searchInput = ref('')
const search = ref('') // debounced
const filter = ref('all')
const chapterFilter = ref('')
const sortBy = ref('recent')
const expanded = ref(null)
const menuOpen = ref(false)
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
  { value: 'due', label: '7 天内到期' },
  { value: 'learning', label: '学习中' },
  { value: 'review', label: '复习中' },
  { value: 'SAT', label: 'SAT' },
  { value: 'AP', label: 'AP' }
  // 7.2/7.3 解锁：Due today / Wrong answers
]

const chapterOptions = computed(() => {
  const set = new Set()
  for (const e of Object.values(vocab.words.value)) {
    if (e.chapterId) set.add(e.chapterId)
  }
  return [...set].sort()
})

const filtered = computed(() => {
  let list = Object.values(vocab.words.value)
  if (filter.value === 'due') {
    const horizon = Date.now() + 7 * 864e5
    list = list.filter(e => e.srs && e.srs.due && Date.parse(e.srs.due) <= horizon)
  } else if (filter.value === 'learning') {
    list = list.filter(e => e.srs && e.srs.state === 1)
  } else if (filter.value === 'review') {
    list = list.filter(e => e.srs && (e.srs.state === 2 || e.srs.state === 3))
  } else if (filter.value !== 'all') {
    list = list.filter(e => e.snapshot.level === filter.value)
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
  menuOpen.value = false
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
  menuOpen.value = false
  const n = vocab.count.value
  if (!n) return
  // 低频毁灭性操作用原生 confirm
  if (window.confirm(`删除全部 ${n} 个生词？此操作无法撤销。`)) {
    await vocab.clearAll()
    showToast('已清空全部生词')
  }
}

function closeMenu() { menuOpen.value = false }
onMounted(() => document.addEventListener('click', closeMenu))
onUnmounted(() => {
  document.removeEventListener('click', closeMenu)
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
  color: var(--text, #333);
  font-size: 14px;
}

.vocab-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 4px 0 12px;
  font-size: 12px;
  color: var(--muted, #666);
}
.vocab-stats b { color: var(--ink, #000); font-weight: 600; }

/* ---- header ---- */
.vocab-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.vocab-count {
  font-size: 13px;
  color: var(--muted, #666);
}

.menu-wrap { position: relative; }

.menu-btn {
  border: 1px solid var(--faint, #767676);
  background: var(--bg, #fff);
  color: var(--text, #333);
  border-radius: var(--radius-btn);
  width: 44px;
  height: 44px;
  font-size: 16px;
  cursor: pointer;
}

.menu-dropdown {
  position: absolute;
  right: 0;
  top: 50px;
  background: var(--bg, #fff);
  border: 1px solid var(--line, #e5e5e5);
  border-radius: 12px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  z-index: 50;
  min-width: 150px;
  overflow: hidden;
}

.menu-item {
  display: block;
  width: 100%;
  padding: 10px 14px;
  border: none;
  background: none;
  text-align: left;
  font-size: 14px;
  color: var(--text, #333);
  cursor: pointer;
}

.menu-item:hover { background: var(--surface, #f5f5f5); }
.menu-item.danger { color: var(--danger, #b3261e); }

/* ---- search & controls ---- */
.vocab-search {
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--faint, #767676);
  border-radius: 12px;
  font-size: 14px;
  background: var(--bg, #fff);
  color: var(--text, #333);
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
  border: 1px solid var(--line, #e5e5e5);
  background: var(--bg, #fff);
  color: var(--text, #333);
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
  border: 1px solid var(--line, #e5e5e5);
  background: var(--bg, #fff);
  color: var(--text, #333);
  font-size: 13px;
}

/* ---- toast ---- */
.vocab-toast {
  padding: 10px 14px;
  border-radius: 3px;
  background: var(--surface, #f5f5f5);
  color: var(--text, #333);
  font-size: 14px;
  margin-bottom: 12px;
}

/* ---- empty state ---- */
.empty-state {
  text-align: center;
  padding: 48px 16px;
  color: var(--muted, #666);
}

.empty-icon {
  width: 48px;
  height: 48px;
  margin: 0 auto 8px;
  color: var(--muted, #666);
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
  border: 1px solid var(--faint, #767676);
  border-radius: var(--radius-btn);
  background: var(--bg, #fff);
  font-size: 14px;
  cursor: pointer;
  color: var(--text, #333);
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
  border: 1px solid var(--line, #e5e5e5);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  background: var(--card);
  box-shadow: var(--shadow-card);
  cursor: pointer;
  transition: border-color 0.15s;
}

.word-card:hover { border-color: var(--faint, #767676); }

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
  color: var(--ink, #000);
}

.phonetic {
  font-size: 13px;
  color: var(--muted, #666);
}

.pos-tag, .chapter-badge {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  border: 1px solid var(--line, #e5e5e5);
  border-radius: 999px;
}

.level-tag {
  font-size: 12px;
  padding: 2px 8px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  border: 1px solid var(--line, #e5e5e5);
  border-radius: 999px;
}

.card-def-preview {
  font-size: 14px;
  color: var(--muted, #666);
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
  color: var(--muted, #666);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}
.speak-btn:hover { color: var(--ink, #000); }
.speak-btn svg { width: 20px; height: 20px; }

/* ---- expanded detail ---- */
.card-detail {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line, #e5e5e5);
  cursor: default;
}

.def-list {
  margin: 0 0 10px;
  padding-left: 20px;
}

.def-list li {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text, #333);
  margin-bottom: 4px;
}

.def-pending {
  font-size: 13px;
  color: var(--muted, #666);
  font-style: italic;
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
  color: var(--muted, #666);
}

.card-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.added-at {
  font-size: 12px;
  color: var(--muted, #666);
}

.remove-btn {
  min-height: 44px;
  padding: 0 14px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--line, #e5e5e5);
  background: var(--bg, #fff);
  color: var(--muted, #666);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}

.remove-btn.confirming {
  background: var(--danger, #b3261e);
  border-color: var(--danger, #b3261e);
  color: var(--bg, #fff);
}

/* ---- sync panel ---- */
.sync-panel { max-height: 80vh; }
.sync-section { margin-bottom: 16px; }
.sync-label { font-size: 14px; color: var(--muted, #666); margin-bottom: 8px; }
.sync-code-big {
  font-size: 28px; font-weight: 700; letter-spacing: 6px;
  color: var(--ink, #000); text-align: center;
  margin: 12px 0; font-family: monospace;
}
.sync-hint { font-size: 12px; color: var(--muted, #666); margin-top: 6px; }
.sync-divider { border: none; border-top: 1px solid var(--line, #e5e5e5); margin: 16px 0; }
.sync-input-row { display: flex; gap: 8px; }
.sync-code-input {
  flex: 1; min-height: 44px; padding: 0 14px; border: 1px solid var(--line, #e5e5e5);
  border-radius: 3px; font-size: 16px; text-transform: uppercase; font-family: monospace;
  letter-spacing: 4px; text-align: center;
  background: var(--bg, #fff); color: var(--text, #333);
}
.sync-status { text-align: center; }
.sync-error { color: var(--danger, #b3261e); font-size: 13px; margin-top: 8px; text-align: center; }
.sync-hint.warn { color: var(--warning, #8a5a00); }
.sync-conflicts {
  margin-top: 14px;
  text-align: left;
  font-size: 12px;
  color: var(--muted, #666);
}
.sync-conflicts summary { cursor: pointer; }
.sync-conflict-list { margin: 8px 0; padding-left: 18px; line-height: 1.6; }
</style>
