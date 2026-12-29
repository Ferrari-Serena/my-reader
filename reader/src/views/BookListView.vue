<template>
  <div class="book-list-view">
    <div v-if="myBooks.length" class="shelf-actions">
      <router-link to="/import" class="add-book">＋ 添加书</router-link>
    </div>

    <!-- 两个来源各自降级：一个坏掉，另一个照常显示，但要说清楚缺了什么 -->
    <p v-if="byoError || error" class="shelf-note">
      书架暂时打不开。
      <button type="button" class="shelf-retry" @click="refresh()">重试</button>
    </p>

    <div v-if="loading" class="shelf-loading">正在加载书架…</div>

    <div v-else-if="isEmpty" class="empty-state">
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      </div>
      <h2>书架还是空的</h2>
      <p>把老师发的书、自己买的书放进来</p>
      <router-link to="/import" class="empty-import">＋ 导入第一本书</router-link>
      <p class="empty-formats">支持 EPUB／PDF（含扫描件 OCR）；DRM 加密书不支持</p>
    </div>

    <div v-else class="shelf-tabs">
      <section class="shelf-pane">
        <div v-if="myBooks.length" class="shelf-sec">
          <span class="shelf-sec-title">书架 · {{ myBooks.length }}</span>
          <button type="button" class="shelf-sec-link" @click="managing = !managing">{{ managing ? '完成' : '管理' }}</button>
        </div>

        <p v-if="myBooks.length === 0" class="shelf-note">
          {{ shelfEmptyHint }}
        </p>
        <div v-else class="book-grid my-books-list">
          <BookCard
            v-for="book in myBooks"
            :key="book.id"
            :book="book"
            :removable="managing"
            :gen="genOf(book)"
            :audio-count="audioOf(book)"
            :progress="progressOfBook(book, loadPosition, loadAudioIndex(book.id))"
            :clear="clearOf(book)"
            :clear-note="clearNoteOf(book)"
            @remove="removeBook"
            @clear="clearAudio"
          />
        </div>
      </section>
    </div>

    <!-- 缺书区（第 9 步 9.4 ＋ 第 16 步块 3 ＋ 第 16.6 步）：正文不在本机的书 —— 不给空白，给一条能走的行。
         正常路径是**同步后自动加载**（对账里的预取）；这一区是不自动下来时的兜底，手点一下即可。
         账号里只有笔记、没有正文的，还得自己导入那一本。 -->
    <section v-if="missingRows.length" class="missing-column">
      <h2 class="shelf-heading">
        待加载
        <span class="shelf-count">{{ missingRows.length }}</span>
      </h2>
      <p class="shelf-note">
        这些书在你的账号里、这台设备还没有。同步后会自动加载；也可以点「加载」。
      </p>
      <div v-for="row in missingRows" :key="row.bookId" class="missing-row">
        <span class="missing-row-title">《{{ row.title || row.bookId }}》</span>
        <span class="missing-row-meta">{{ rowMeta(row) }}</span>
        <span class="missing-row-actions">
          <button
            v-if="row.cloud"
            class="missing-row-go as-button"
            :disabled="row.downloading"
            @click="download(row.bookId)"
          >{{ row.downloading ? '加载中…' : (row.broken ? '重试' : (row.failed ? '重试 →' : '加载 →')) }}</button>
          <router-link v-else class="missing-row-go" :to="'/reader/' + row.bookId">查看 →</router-link>
          <button
            v-if="row.cloud"
            class="missing-row-del"
            type="button"
            @click="removeCloudRow(row)"
          >移除</button>
          <!-- 只有笔记、书不在本机（Divergent／The Giver 这类）：云端书记录已移除，这行只剩笔记 → 给「移除笔记」 -->
          <button
            v-else-if="row.noteCount > 0"
            class="missing-row-del"
            type="button"
            @click="removeNoteRow(row)"
          >移除笔记</button>
        </span>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useBookShelf } from '../composables/useBookShelf'
import { notOnDeviceRows } from '../utils/bookShelf.js'
import { importCopy } from '../utils/importFlow.js'
import { useNotes } from '../composables/useNotes'
import { missingBookGroups } from '../utils/notes.js'
import BookCard from '../components/BookCard.vue'
import { useAuth } from '../composables/useAuth.js'
import { useSync } from '../composables/useSync.js'
import { clearAudioIndex, loadAudioIndex, saveAudioIndex } from '../sync/audioIndexCache.js'
import { fetchCloudIndex, indexUsable } from '../utils/audioCloud.js'
import {
  GEN_POLL_MS,
  clearAudioConfirm, clearBookAudioRemote, clearEntryState, clearResultText,
  fetchGenStatus, genEntryState, genEntryTo, shelfIndexStale, withAudioCount
} from '../utils/genApi.js'
import { loadPosition } from '../composables/useReadingPosition.js'
import { progressOfBook } from '../utils/readingProgress.js'
import { queueProgressReset } from '../sync/progress.js'

// 数据源在组合式里：静态 book-index.json（公开书库，已退役）＋ IndexedDB 书库（我的书架），
// 合成与排序口径全在 utils/bookShelf.js，这里只负责画。
const {
  publicBooks, myBooks, cloudBooks, loading, error, byoError,
  downloading, downloadFailed, prefetching, failedIds, missingBodyIds, refresh, fetchCloudBook, removeByoBook
} = useBookShelf()

// 公开书库栏已撤（PD-13）；死模板与英文错已删（产品方案 v1 §2.3）

// 「空」要连账号里的书一起算：本机没有、但账号里有 —— 那不是空书架，是一条能点的「加载」
const isEmpty = computed(() =>
  publicBooks.value.length === 0 && myBooks.value.length === 0 && cloudBooks.value.length === 0)

// 缺书占位（第 9 步 9.4）：有笔记、但本机没有这本书（别的设备划的线同步过来了）。
// 任一来源没读上来（error / byoError）就分不清「缺书」和「读不到」→ 不摆这行，别误导。
const notes = useNotes()
const knownBookIds = computed(() => [
  ...publicBooks.value.map(b => b.id),
  ...myBooks.value.map(b => b.id)
])
// 整批预取在飞时，云书那几行也算「加载中」（后台正在拉，按钮别催）
const busyIds = computed(() => (
  prefetching.value ? [...downloading.value, ...cloudBooks.value.map((b) => b.bookId)] : downloading.value
))

const missingRows = computed(() => (
  (error.value || byoError.value)
    ? []
    : notOnDeviceRows(
      missingBookGroups(notes.all(), knownBookIds.value),
      cloudBooks.value,
      busyIds.value,
      // 手动重试失败的 ∪ 上一趟对账没拉下来的：两种都画成「重试 →」
      [...downloadFailed.value, ...failedIds.value],
      // 云端正文 404（账号里只剩元信息）的：重试不会好，提示「可移除」
      missingBodyIds.value
    )
))

/** 一行说清「为什么它不在本机，以及下一步该干什么」 */
function rowMeta(row) {
  const notes = row.noteCount ? `${row.noteCount} 条笔记 · ` : ''
  if (row.broken) return `${notes}账号里没有这本书的正文（加载不了），可以移除`
  if (row.failed) return `${notes}上次没加载成功，点「重试 →」`
  return notes + (row.cloud ? '在你的账号里 · 本机没有' : '书不在本机')
}

function download(bookId) { fetchCloudBook(bookId) }

/**
 * 清掉一条「只有笔记、书不在本机」的缺书行（2026-12-27 补：账号里删了 Cloud meta 后留下的
 * Divergent／The Giver 笔记行）。逐条删笔记记录（recordStore.removeRecord → 墓碑＋待发布），
 * 别的设备同步后也跟着没了；只删笔记，不碰任何书。先问一句再动（与 removeCloudRow 同一姿态）。
 */
function removeNoteRow(row) {
  if (!row) return
  const name = row.title || row.bookId
  const list = notes.forBook(row.bookId)
  const n = list.length
  const ok = window.confirm(
    `要移除《${name}》的 ${n} 条笔记吗？\n\n这些划线笔记会从账号里删除，其它设备同步后也会移除。删了就找不回来。`
  )
  if (!ok) return
  for (const note of list) notes.remove(note.id)
  // 笔记编辑本身不触发推送（走页面隐藏/下次变异补推）；这里删完立刻推一次，墓碑马上上云
  useSync().pushSoon(0)
}

/**
 * 从账号里移除一条「待加载」记录（缺书行上的「移除」）。
 * 账号里只有元信息、云端正文已没有（或本机就是不要这本了）：删记录 + 推墓碑 + 尽力删云对象；
 * 本机本来没有正文，deleteLocal 是幂等的。先确认再动（与 removeBook 同一姿态）。
 */
function removeCloudRow(row) {
  const name = (row && (row.title || row.bookId)) || ''
  const ok = window.confirm(
    row && row.broken
      ? `要从账号里移除《${name}》吗？\n\n账号里只有这本书的记录、没有可加载的正文。移除后这条记录会从账号里删掉，不再出现在书架上。`
      : `要从账号里移除《${name}》吗？\n\n账号里的这份也会一起删除，其它设备同步后也会移除。删了就找不回来。`
  )
  if (ok) removeByoBook(row.bookId)
}

/**
 * 删一本自带书（第 16 步块 4 / D14-c）：本机 ＋ 账号一起删。**不可逆** —— 删完这台机器与
 * 账号里都没了（2026-12-27 裁 A：其它设备拉到云墓碑后本地副本也会跟着删，§8.11.3），所以先问
 * 一句再动手，与词表页「全清」同一姿态；用户点了取消就什么都不做。
 */
function removeBook(book) {
  const name = (book && (book.title || book.id)) || ''
  const ok = window.confirm(
    `要从书架移除《${name}》吗？\n\n账号里的这份也会一起删除，删了就找不回来。`
  )
  if (ok) removeByoBook(book.id)
}

// ── 书级生成入口（第 17 步块 D-3 ／ D21-b・e・f・g・i・j・m）──────────────────
// 判定与文案都在 `utils/genApi.js`（`genEntryState` 三态 ＋ `genEntryTo`），这里只负责取数与画。
// 取数顺序：**本机缓存先垫**（一帧就有数）→ 登录后逐本问一次服务端台账（「生成中」的唯一来源）
// → 台账的 `done` 与本机缓存对不上时，才补拉一次真索引。空闲不请求、未登录不请求。

const auth = useAuth()
const genInfo = ref({})        // bookId → { summary, withAudioCount }
const cachedCounts = ref({})   // bookId → 本机缓存里的已就绪章数（null ＝ 没缓存）
const managing = ref(false)
// 书架空态说明句按登录态分两支（产品方案 v1 §3.6）
const shelfEmptyHint = computed(() => importCopy(!!auth.user.value).deviceHint)

/** 本机缓存里的已就绪章数；没缓存 → null（与 0 不是一回事：只有 null 才可能要去拉真索引） */
function cachedAudioCount(bookId) {
  const idx = loadAudioIndex(bookId)
  return indexUsable(idx, bookId) ? withAudioCount(idx) : null
}

function refreshCachedCounts() {
  const m = {}
  for (const b of myBooks.value) m[b.id] = cachedAudioCount(b.id)
  cachedCounts.value = m
}

/** 已生成音频章数：API 最新值优先，其次本机缓存；都没有 → null（卡片不出这段） */
function audioOf(book) {
  const info = genInfo.value[book.id]
  const n = info && typeof info.withAudioCount === 'number' ? info.withAudioCount : cachedCounts.value[book.id]
  return typeof n === 'number' ? n : null
}



/** 一本书的入口三态（未登录时 `genEntryState` 直接给 login 那一格，不看去数） */
function genOf(book) {
  const info = genInfo.value[book.id] || null
  const e = genEntryState({
    isByo: true,
    loggedIn: !!auth.user.value,
    chapterCount: book.chapterCount,
    withAudioCount: info ? info.withAudioCount : cachedCounts.value[book.id],
    summary: info ? info.summary : null
  })
  if (e.kind === 'none') return null
  return { ...e, to: genEntryTo(e.kind, book.id) }
}

// ── 书级「清空该书音频」（第 17 步块 D 的 D4）────────────────────────────────
// 判定与文案都在 genApi（`clearEntryState`／`clearAudioConfirm`／`clearResultText`），这里只负责
// 「先问一句 → 发一次 DELETE → 把结果原样说出来 → 成了就重取这本书的数」。

const clearingIds = ref(new Set())   // 正在清的书（按钮转「清空中…」并禁用；一次只清一本）
const clearNotes = ref({})           // bookId → { ok, text }：就地那一行结果

/** 书卡上要不要出「清空该书音频」（判定在 genApi；这里只把三个输入凑齐） */
function clearOf(book) {
  const info = genInfo.value[book.id] || null
  return clearEntryState({
    loggedIn: !!auth.user.value,
    withAudioCount: info ? info.withAudioCount : cachedCounts.value[book.id],
    clearing: clearingIds.value.has(book.id)
  })
}

/** 结果那一行 —— 与按钮各自独立：清完按钮就没了，这句话要留住 */
function clearNoteOf(book) { return clearNotes.value[book.id] || null }

function setClearing(bookId, on) {
  const s = new Set(clearingIds.value)
  if (on) s.add(bookId)
  else s.delete(bookId)
  clearingIds.value = s
}

/**
 * 清空一本书的音频（D4）。**只删音频**：正文与笔记不动。
 *
 * 先问一句（不可逆的那类动作都先问，与「删书」／词表页「全清」同一姿态；点取消就什么都不做）。
 * 服务端两道闸原样读回来：还有章在跑 → **409**（说「还有 N 章正在生成」）；任务行作废没跑成
 * → **503**（一个字没动）。成没成、动了什么都没动什么，全交给 `clearResultText` 说 —— 不自己编话。
 */
async function clearAudio(book) {
  const name = (book && (book.title || book.id)) || ''
  if (!window.confirm(clearAudioConfirm(name))) return
  setClearing(book.id, true)
  clearNotes.value = { ...clearNotes.value, [book.id]: null }
  try {
    const r = await clearBookAudioRemote(book.id)
    clearNotes.value = { ...clearNotes.value, [book.id]: clearResultText(book, r) }
    if (r.ok) {
      // 本机那份「有音频」当场过期：删掉缓存再重问一次台账，入口才会退回「去生成音频」
      clearAudioIndex(book.id)
      // 2026-12-29：清空音频连带清该书的音频续播位置（本地 + 排复位标记给别的设备）；
      // 阅读位置不动（正文没变）
      if (queueProgressReset(book.id, 'audio')) useSync().pushSoon()
      refreshCachedCounts()
      await loadGenInfo(book.id)
    }
  } catch {
    // `clearBookAudioRemote` 恒不抛；这里只兜「之后那几句」自己的意外
    clearNotes.value = { ...clearNotes.value, [book.id]: { ok: false, text: '清空没走完（音频可能没动）—— 稍后重试。' } }
  } finally {
    setClearing(book.id, false)
  }
}

// 只有「有章在排队／在跑」的书才值得再问（空闲不空转；后台标签页不发）
// 注意名字：本文件上面另有一个 `busyIds`（缺书区那条「正在下载」的行），这两个不能同名。
const genBusyIds = computed(() => Object.entries(genInfo.value)
  .filter(([, v]) => v.summary && (v.summary.pending + v.summary.running) > 0)
  .map(([id]) => id))
let genPollTimer = null
let genPollBusy = false

async function genPollOnce() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  if (genPollBusy) return
  const ids = genBusyIds.value
  if (!ids.length) { stopGenPoll(); return }
  genPollBusy = true
  try { for (const id of ids) await loadGenInfo(id) }
  catch { /* 恒不抛：下个 tick 再来 */ }
  finally { genPollBusy = false }
  if (!genBusyIds.value.length) stopGenPoll()
}

function stopGenPoll() { if (genPollTimer) { clearInterval(genPollTimer); genPollTimer = null } }
function startGenPoll() { stopGenPoll(); genPollTimer = setInterval(genPollOnce, GEN_POLL_MS) }
onBeforeUnmount(stopGenPoll)

/** 问一本书：台账（进度／排队）＋ 必要时补一次真索引。恒不抛（拿不到就保持原样、不编状态） */
async function loadGenInfo(bookId) {
  const r = await fetchGenStatus(bookId)
  if (!r.ok) return               // 401（没登录）／网络抖动：入口退回「看不到在跑」，不报错
  const summary = r.data.summary
  let count = cachedCounts.value[bookId]
  if (shelfIndexStale(summary, count)) {
    const ci = await fetchCloudIndex(bookId)
    if (ci.ok && indexUsable(ci.index, bookId)) {
      saveAudioIndex(bookId, ci.index)   // 这次拿到的更真：写回缓存，下次首帧用它
      count = withAudioCount(ci.index)
    } else if (ci.status === 404) {
      count = 0                          // 404 ＝ 这本书**确知**没有音频（不是「不知道」）
    }
  }
  genInfo.value = { ...genInfo.value, [bookId]: { summary, withAudioCount: count } }
  cachedCounts.value = { ...cachedCounts.value, [bookId]: count }
}

/** 逐本问，限并发 4（书架最多 20 本自带书，别一次把连接占满；串行又太慢） */
async function loadGenForShelf() {
  refreshCachedCounts()
  if (!auth.user.value || !myBooks.value.length) { genInfo.value = {}; stopGenPoll(); return }
  const queue = myBooks.value.map((b) => b.id)
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const id = queue.shift()
      try { await loadGenInfo(id) } catch { /* 单本失败不影响别的 */ }
    }
  })
  await Promise.all(workers)
  if (genBusyIds.value.length) startGenPoll()
  else stopGenPoll()
}

// 书架重列（预取落盘）／ 登录态一变 → 重取一次
watch(
  [() => myBooks.value, () => auth.user.value],
  () => { loadGenForShelf() }
)

onMounted(refresh)
</script>

<style scoped>
.book-list-view {
  max-width: 720px;
  margin: 0 auto;
  padding: 14px 14px 16px;
  color: var(--text);
  font-size: 14px;
}

.shelf-actions {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 12px;
}

.add-book {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 0;
  padding: 0;
  min-height: 44px;
  font-size: 12px;
  color: var(--text);
  background: none;
  cursor: pointer;
}

.add-book:hover {
  color: var(--ink);
}

.shelf-note {
  margin: 0 0 12px;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--surface);
  color: var(--muted);
  font-size: 13px;
}
.shelf-retry {
  min-height: 44px;
  margin-left: 6px;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

/* 页面级常驻条（第 17 步块 D-3）：首次展开、之后收成一行小字（D21-m） */
.gen-note {
  position: relative;
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: 12px;
  background: var(--surface);
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}

.gen-note-list { margin: 0; padding-left: 18px; }
.gen-note-list li + li { margin-top: 2px; }
.gen-note-line { margin: 0; padding-right: 52px; }

.gen-note-toggle {
  position: absolute;
  top: 8px;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  border: none;
  background: none;
  padding: 2px 4px;
  font: inherit;
  font-size: 12px;
  color: var(--ink);
  cursor: pointer;
}

.shelf-loading {
  padding: 48px 0;
  text-align: center;
  color: var(--muted);
  font-size: 14px;
}

.empty-state {
  text-align: center;
  padding: 64px 16px;
  color: var(--muted);
}

.empty-icon {
  width: 48px;
  height: 48px;
  margin: 0 auto 12px;
  color: var(--muted);
}

.empty-icon svg { display: block; width: 100%; height: 100%; }

.empty-state h2 {
  margin: 0 0 8px;
  font-family: var(--font-display);
  font-size: 22px;
  line-height: 28px;
  color: var(--ink);
}

/* 两个平级的切换标签（原来这里是 1fr/1fr 两栏网格）：按钮同一套样式、同一行，
   选中态用下划线 ＋ 强调色，跟分类 chips 不抢视觉。 */
.shelf-tabbar {
  display: flex;
  gap: 8px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--line);
}

.shelf-tab {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 8px 14px;
  margin-bottom: -1px;
  border: 1px solid transparent;
  border-bottom: 2px solid transparent;
  border-radius: 3px 3px 0 0;
  background: transparent;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  color: var(--muted);
  cursor: pointer;
}

.shelf-tab:hover { color: var(--text); }

.shelf-tab.active {
  color: var(--accent);
  border-bottom-color: var(--accent);
  background: var(--soft-pine);
}

.shelf-pane { min-height: 1px; }

.shelf-heading {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-family: var(--font-display);
  font-size: 20px;
  font-weight: 600;
  margin: 0 0 12px;
  color: var(--text);
  border-bottom: 1px solid var(--line);
  padding-bottom: 8px;
}

.shelf-count {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
}

.category-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}

.chip {
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 12px;
  background: var(--chip-bg);
  color: var(--chip-ink);
  cursor: pointer;
}

.chip.active {
  border-color: var(--accent);
  color: var(--accent);
}

.category-group + .category-group {
  margin-top: 16px;
}

.category-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin: 0 0 8px;
}

.book-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 16px;
}

.missing-column {
  margin-top: 28px;
  padding-top: 4px;
  border-top: 1px solid var(--line);
}

.missing-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  margin-bottom: 8px;
  border: 1px solid var(--line);
  border-left: 3px solid var(--warning);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  text-decoration: none;
}

.missing-row:hover {
  border-color: var(--ink);
}

.missing-row-title { font-size: 14px; font-weight: 600; }
.missing-row-meta { font-size: 12px; color: var(--muted); }
.missing-row-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 2px; flex: 0 0 auto; }
.missing-row-go { font-size: 12px; color: var(--ink); }

/* 同一个位置有时是「查看」链接、有时是「下载」按钮（账号里有正文）——按钮要清掉默认外观 */
.missing-row-go.as-button {
  border: 1px solid var(--line);
  border-radius: 3px;
  background: var(--bg);
  padding: 4px 10px;
  min-height: 44px;
  font: inherit;
  font-size: 12px;
  color: var(--ink);
  cursor: pointer;
}

.missing-row-go.as-button:disabled { opacity: 0.6; cursor: default; }

/* 缺书行「移除」：账号里只剩记录 / 想从账号删掉这一本（§8.11 后补）——44px 触达区 */
.missing-row-del {
  min-height: 44px;
  min-width: 44px;
  padding: 0 6px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--muted);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.empty-state {
  padding-top: 88px;
}

.empty-import {
  display: inline-block;
  margin-top: 16px;
  padding: 0 18px;
  min-height: 44px;
  line-height: 44px;
  border-radius: var(--radius-btn);
  background: var(--accent);
  color: var(--accent-text);
  box-shadow: var(--btn-shadow);
  font-size: 12px;
  text-decoration: none;
}

.empty-import:hover { opacity: 0.9; }

.empty-formats {
  max-width: 360px;
  margin: 14px auto 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}
/* UI-01 我的书：段头 + 单列列表 */
.shelf-sec { display: flex; align-items: center; justify-content: space-between; margin: 10px 0 8px; font-size: 12px; color: var(--muted); }
.shelf-sec-title { font-weight: 600; color: var(--text); }
.shelf-sec-link { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; border: none; background: none; padding: 2px 0; font: inherit; color: var(--ink); cursor: pointer; }
.my-books-list { display: flex; flex-direction: column; gap: 8px; }
</style>
