<template>
  <div class="gen-view">
    <!-- 壳标题已是「生成音频」，页内只留书名·章数（产品方案 v1 §2.3） -->
    <header class="gen-head">
      <p class="gen-sub gen-book">
        《{{ bookTitle }}》<span v-if="chapters.length"> · {{ chapters.length }} 章</span>
      </p>
    </header>

    <!-- 常规说明收成页底一行＋可展开额度说明（产品方案 v1 §2.3）；文案只在 utils/genApi.js。 -->

    <p v-if="loading" class="gen-note">正在读取这本书…</p>

    <div v-else-if="loadError" class="gen-note gen-note-bad">
      <p>{{ loadError }}</p>
      <router-link class="gen-link" to="/books">← 书架</router-link>
    </div>

    <div v-else-if="needLogin" class="gen-note gen-note-bad">
      <p>登录后才能生成音频。音频只保存在你的账号里。</p>
      <router-link class="gen-link" :to="loginLink">去登录 / 注册 →</router-link>
    </div>

    <template v-else>
      <p v-if="!indexKnown" class="gen-note">
        暂时读不到已生成的清单 —— 已经生成过的章这会儿可能显示成「未生成」。重复提交不会白扣额度。
      </p>

      <!-- 账号存储满了（**不等于**额度不够）：出在最上面 —— 它是「现在什么都生成不了」的硬原因，
           且指向能点的那件事（书架的「清空该书音频」）。数字全部来自服务端，前端不自算。 -->
      <p v-if="storageText" class="gen-msg gen-msg-bad">{{ storageText }}</p>

      <!-- 进度：只复读服务端任务表（D21-g）。没有前端自算秒数的假进度条 —— 服务端耗时一波动，条就卡住或回跳。 -->
      <section v-if="progressVisible" class="gen-card gen-progress">
        <p class="gen-progress-head">
          <strong>已完成 {{ doneCount }}/{{ activeTotal }} 章</strong>
          <span v-if="runningIds.length" class="gen-pill gen-pill-run">正在合成</span>
          <span v-else-if="queuedIds.length" class="gen-pill">排队中</span>
        </p>
        <p class="gen-line">{{ queueText }}</p>
        <p v-if="runningIds.length" class="gen-line">正在合成：{{ runningIds.join('、') }}</p>
        <p v-if="queuedIds.length" class="gen-line">排队中：{{ queuedIds.join('、') }}</p>
        <p class="gen-line gen-line-dim">关掉页面也会继续生成，回来时进度照旧。</p>
      </section>

      <!-- 整本生成（W11-5a）：一条 campaign job 由 hub 后台跑完一本书，单本 ≤60 章。
           进度只复读服务端 campaign 的 chaptersDone／chaptersTotal —— 不画百分比、不自算秒数。 -->
      <section class="gen-card gen-campaign">
        <div class="gen-campaign-head">
          <strong class="gen-campaign-title">整本生成</strong>
          <span v-if="campaign" class="gen-pill" :class="'gen-cmp-' + campaign.status">
            {{ campaignStatusLabel(campaign) }}
          </span>
        </div>

        <template v-if="campaign">
          <p class="gen-line"><strong>{{ campaignProgressText(campaign) }}</strong></p>
          <p class="gen-line">{{ campaignNote(campaign) }}</p>
          <p v-if="campaign.failed.length" class="gen-line gen-line-bad">
            失败章：{{ campaign.failed.join('、') }}
          </p>
          <p class="gen-line gen-line-dim">同书同月只能有一个整本任务；关掉页面也会继续。</p>
          <div v-if="campaignLive" class="gen-campaign-actions">
            <button type="button" class="gen-btn gen-btn-ghost" :disabled="campaignBusy" @click="cancelCampaign">
              {{ campaignBusy ? '取消中…' : '取消整本任务' }}
            </button>
          </div>
        </template>

        <template v-else>
          <p class="gen-line">{{ campaignQuotaLine }}</p>
          <p class="gen-line">
            一次提交这本书里所有未生成的章（最多 {{ CAMPAIGN_MAX_CHAPTERS }} 章），整本一起生成。
          </p>
          <p v-if="campaignTooMany" class="gen-line gen-line-bad">
            这本书有 {{ chapters.length }} 章，超过整本生成上限 {{ CAMPAIGN_MAX_CHAPTERS }} 章 —— 请在下方逐章勾选。
          </p>
          <p v-else-if="!campaignPickCount" class="gen-line">这本书可生成的章已经没有了。</p>
          <div class="gen-campaign-actions">
            <button type="button" class="gen-btn" :disabled="!canStartCampaign" @click="startCampaign">
              {{ campaignButtonText }}
            </button>
          </div>
        </template>

        <p v-if="campaignError" class="gen-msg gen-msg-bad">{{ campaignError }}</p>
        <p v-if="campaignLine" class="gen-msg">{{ campaignLine }}</p>
      </section>

      <!-- 章节多选（D21-c）：单章／多章／连续区间／全选未生成 -->
      <section class="gen-card">
        <p class="gen-line">
          逐章生成：每天最多 {{ MAX_CHAPTERS_PER_SUBMIT }} 章（{{ quotaText }}），一次最多提交 {{ MAX_CHAPTERS_PER_SUBMIT }} 章。
        </p>
        <div class="gen-tools">
          <button type="button" class="gen-btn gen-btn-ghost" @click="selectAllTodo">
            {{ selectAllTodoText }}
          </button>
          <button
            type="button"
            class="gen-btn gen-btn-ghost"
            :disabled="!selectedIds.length"
            @click="clearSelection"
          >清空勾选</button>
          <span class="gen-range">
            第
            <select v-model="rangeFrom" class="gen-select">
              <option v-for="ch in chapters" :key="ch.id" :value="ch.id">{{ ch.id }}</option>
            </select>
            到第
            <select v-model="rangeTo" class="gen-select">
              <option v-for="ch in chapters" :key="ch.id" :value="ch.id">{{ ch.id }}</option>
            </select>
            <button type="button" class="gen-btn gen-btn-ghost" @click="applyRange">选这一段</button>
          </span>
        </div>
        <p v-if="pickNotice" class="gen-line">{{ pickNotice }}</p>

        <ul class="gen-list">
          <li
            v-for="row in rows"
            :key="row.id"
            class="gen-row"
            :class="{ 'gen-row-on': row.selected, 'gen-row-off': !row.selectable }"
          >
            <label class="gen-row-label">
              <input
                type="checkbox"
                class="gen-check"
                :checked="row.selected"
                :disabled="!row.selectable"
                @change="toggle(row.id)"
              />
              <span class="gen-row-no">{{ row.id }}</span>
              <span class="gen-row-title">{{ row.title || '（无标题）' }}</span>
              <span class="gen-row-chars">{{ row.chars }} 字</span>
              <span class="gen-badge" :class="'gen-badge-' + row.state">{{ row.stateLabel }}</span>
            </label>
          </li>
        </ul>
      </section>

      <!-- 底部：本次将生成 N 章（今天剩余 M 章） -->
      <footer class="gen-foot">
        <span class="gen-count">本次将生成 {{ selectedIds.length }} 章（{{ quotaText }}）</span>
        <button type="button" class="gen-btn" :disabled="!canSubmit" @click="submit">
          {{ submitting ? '提交中…' : '开始生成' }}
        </button>
      </footer>
      <p v-if="blockedByQuota" class="gen-msg gen-msg-bad">{{ blockedText }}</p>
      <p v-if="submitError" class="gen-msg gen-msg-bad">{{ submitError }}</p>
      <p v-if="submitLine" class="gen-msg">{{ submitLine }}</p>
      <ul v-if="skipLines.length" class="gen-msg gen-msg-bad">
        <li v-for="s in skipLines" :key="s.chapterId">{{ s.chapterId }} —— {{ s.text }}</li>
      </ul>

      <!-- 页底一行说明＋可展开的额度说明 -->
      <p class="gen-foot-note">体验期免费（单账号每日限额）· 约 1–2 分钟／章 · 音频只存在你自己的账号空间。</p>
      <details class="gen-quota-help">
        <summary>额度说明</summary>
        <ul class="gen-notes">
          <li v-for="n in GEN_PAGE_NOTES" :key="n">{{ n }}</li>
          <li>{{ QUOTA_RESET_NOTE }}</li>
          <li>{{ SPACE_VS_QUOTA_NOTE }}</li>
        </ul>
      </details>
    </template>
  </div>
</template>

<script setup>
/**
 * 第 17 步块 D · D-2 —— **生成页**（`/generate/:bookId`，2026-10-08）。
 *
 * 为什么单开一页（D21-b／c／g／l）：生成入口从「阅读器章内」收进 My Books，剩下的三件事
 * 需要一块能久留的地方 —— ① 章节多选（单章／多章／连续区间／全选未生成）；② 服务端复读的
 * 真进度（章级已完成数 ＋ 当前章状态 ＋ 排队位次）；③ 剩余额度。阅读器那边只留「云端音色
 * 就绪 → 就地热切」（§13.1 判据 1）。
 *
 * 硬约束（都要守）：
 *   · **只引 `utils/genApi.js` ＋ `utils/`／`storage/`／`composables/`** —— `src/views/` 下不许
 *     静态引 `src/generate/`（`verify-generate.mjs` 的卫生断言，构建级会咬 chunk）；
 *   · **不画假进度**（D21-g）：所有数字都是服务端 `GET /api/gen/book/<id>` 复读的，前端不算秒；
 *   · **整本 campaign**（W11-5a）：只对 ≤60 章的书开放；状态／进度同样只复读 GET 的
 *     `campaign` 字段，提交／取消／错误文案全走 `utils/genApi.js`；
 *   · **不提供「重新生成」**（D21-l）：已就绪的章不可勾；要换就清空该书音频再来（D4）。
 *
 * 口径只在两处：服务端契约（`worker/src/audiogen.js`）与 `utils/genApi.js`。这里只负责画。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { loadBook as loadByoRecord, BookStoreError } from '../storage/index.js'
import { fetchCloudIndex, indexUsable } from '../utils/audioCloud.js'
import { effectiveRole } from '../utils/audioIndex.js'
import { isBookId } from '../utils/bookId.js'
import { useAuth } from '../composables/useAuth.js'
import {
  CH_STATE, CH_STATE_LABEL, GEN_PAGE_NOTES, GEN_POLL_MS, MAX_CHAPTERS_PER_SUBMIT,
  CAMPAIGN_MAX_CHAPTERS, CAMPAIGN_MONTH_BOOKS,
  chapterRowState, chapterSelectable, fetchGenStatus, normalizeQuota, quotaLeftText,
  queueLine, rangeSelection, skipReasonText, submitGenChapters, submitResultLine,
  storageLine, submitErrorText, QUOTA_RESET_NOTE, SPACE_VS_QUOTA_NOTE,
  campaignActive, campaignStatusLabel, campaignProgressText, campaignNote,
  campaignErrorText, campaignSubmitLine, campaignCancelConfirm, campaignCancelResultText,
  submitBookCampaign, cancelBookCampaign
} from '../utils/genApi.js'

const route = useRoute()
const auth = useAuth()

const bookId = computed(() => String(route.params.bookId || ''))
const bookTitle = ref('')
/** 本机正文数出来的全章表：`{ id, title, chars, role, source }`。服务端那份行要提交后才有，字数本机算。 */
const allChapters = ref([])
const roleIndex = ref(null) // 云端就绪索引：拿 missing.front_matter 判前置页（effectiveRole 唯一口径）
/** 可生成的章表 = 仅正文章节（阅读器 v2 P0 · §8.4.1：前置/后置不进生成入口） */
const chapters = computed(() => allChapters.value.filter((ch) => effectiveRole(ch, roleIndex.value) === 'body'))
const genStatus = ref(null)     // fetchGenStatus 的归一答复；null ＝ 还没问过
const readySet = ref(new Set()) // 索引里「已经有音频」的章
const indexKnown = ref(false)   // 索引问过没有：404（还没生成过）也算问过 —— 那是「确知为空」
const loading = ref(true)
const loadError = ref('')
const blocked401 = ref(false)   // 服务端说过未登录（会话过期那种，与「没登录」合并成一个门）

const selectedIds = ref([])
const rangeFrom = ref('')
const rangeTo = ref('')
const pickNotice = ref('')
const submitting = ref(false)
const submitLine = ref('')
const skipLines = ref([])
const submitError = ref('')

// 整本 campaign（W11-5a）：提交／取消的忙碌态与两句反馈。进度本身不进这里 —— 它只从
// `genStatus.campaign` 复读（轮询会刷新），前端不另存一份会漂开的副本。
const campaignBusy = ref(false)
const campaignError = ref('')
const campaignLine = ref('')

let pollTimer = null
let pollBusy = false

const needLogin = computed(() => !auth.user.value || blocked401.value)
// 未登录 → /register?mode=signin&next=/generate/:bookId（产品方案 v1 §2.2-4）
const loginLink = computed(() => ({ path: '/register', query: { mode: 'signin', next: `/generate/${bookId.value}` } }))

// ── 章表（本机正文 ＋ 服务端台账 ＋ 就绪索引 三份合一）────────────────────────

const rows = computed(() => chapters.value.map((ch) => {
  const row = genStatus.value && genStatus.value.chapters ? genStatus.value.chapters[ch.id] : null
  const state = chapterRowState(row, readySet.value.has(ch.id), ch.chars)
  return {
    id: ch.id,
    title: ch.title,
    chars: ch.chars,
    state,
    stateLabel: CH_STATE_LABEL[state] || state,
    selectable: chapterSelectable(state),
    selected: selectedIds.value.includes(ch.id),
  }
}))

const selectableIds = computed(() => rows.value.filter((r) => r.selectable).map((r) => r.id))
const runningIds = computed(() => rows.value.filter((r) => r.state === CH_STATE.running).map((r) => r.id))
const queuedIds = computed(() => rows.value.filter((r) => r.state === CH_STATE.queued).map((r) => r.id))

// ── 整本 campaign（W11-5a）──────────────────────────────────────────────────

/** 服务端台账里的整本任务（每月一条；null ＝ 本月还没开过／旧 worker 没这个字段） */
const campaign = computed(() => (genStatus.value && genStatus.value.campaign) || null)
const campaignLive = computed(() => campaignActive(campaign.value))
/** 单本 campaign 硬上限 60 章（与 worker 同值）；整本只对 ≤60 章的书开放 */
const campaignTooMany = computed(() => chapters.value.length > CAMPAIGN_MAX_CHAPTERS)
/** 「整本」勾的是所有还能生成的章（已生成／在跑／太长的不算，与章节表同一判定） */
const campaignPickCount = computed(() => selectableIds.value.length)
const campaignButtonText = computed(() =>
  (campaignBusy.value ? '提交中…' : `整本生成（${campaignPickCount.value} 章）`))
/** 月度整本额度（GET 的 campaignQuota；旧 worker 没这个字段 → null，不编数字） */
const campaignBooksLeft = computed(() => {
  const q = genStatus.value && genStatus.value.campaignQuota
  return q && typeof q.booksLeft === 'number' && Number.isFinite(q.booksLeft) ? q.booksLeft : null
})
/** 整本卡的额度说明：把「月度整本」与「每日逐章」两套额度在文案上分开（2026-12-29） */
const campaignQuotaLine = computed(() => {
  const left = campaignBooksLeft.value
  if (left === null) {
    return `整本生成不受每天 ${MAX_CHAPTERS_PER_SUBMIT} 章限制：每月 ${CAMPAIGN_MONTH_BOOKS} 本、每本 ≤${CAMPAIGN_MAX_CHAPTERS} 章。`
  }
  return `本月整本额度还剩 ${left} 本（每月 ${CAMPAIGN_MONTH_BOOKS} 本、每本 ≤${CAMPAIGN_MAX_CHAPTERS} 章）；不受每天 ${MAX_CHAPTERS_PER_SUBMIT} 章限制。`
})
/** 「全选未生成（N 章）」按按钮的真实行为写：能一次勾完才叫全选，否则写清只勾前 5 章 */
const selectAllTodoText = computed(() => {
  const n = selectableIds.value.length
  if (n <= MAX_CHAPTERS_PER_SUBMIT) return `全选未生成（${n} 章）`
  return `勾选前 ${MAX_CHAPTERS_PER_SUBMIT} 章（共 ${n} 章未生成）`
})

// ── 进度（服务端任务表：done／pending／running／failed 的行）──────────────────

const summary = computed(() => (genStatus.value && genStatus.value.summary) || {
  total: 0, pending: 0, running: 0, done: 0, failed: 0,
})
/** 分母 ＝ **这本书提交过、且没被清空作废**的章（`purged` 行不算：音频已经没了、额度也放回了） */
const activeTotal = computed(() =>
  summary.value.done + summary.value.pending + summary.value.running + summary.value.failed)
const doneCount = computed(() => summary.value.done)
const progressVisible = computed(() => !!genStatus.value && activeTotal.value > 0)
const queueText = computed(() => queueLine(genStatus.value ? genStatus.value.queue : null))
/** 「有活要等」：逐章任务在跑 **或** 整本 campaign 还在排队／生成（后者没落 task 行时要靠它轮询） */
const inFlight = computed(() => (summary.value.pending + summary.value.running) > 0 || campaignLive.value)

// ── 额度（D21-e：只有数，不写死 5 章）────────────────────────────────────────

const quotaText = computed(() => quotaLeftText(genStatus.value ? genStatus.value.quota : null))
const chaptersLeft = computed(() => normalizeQuota(genStatus.value ? genStatus.value.quota : null).chaptersLeft)
const blockedByQuota = computed(() => (
  !!selectedIds.value.length && chaptersLeft.value !== null && selectedIds.value.length > chaptersLeft.value))
// 额度不够那句（预算闸）：只说**额度**这一条账的事（2026-10-09 修正 —— 旧文案把「清空音频」
// 当成额度不够的解，其实清空只腾空间、不退额度，是错的指路）
const blockedText = computed(() =>
  `今天只剩 ${chaptersLeft.value} 章可生成 —— 少勾几章，或明天再来。${QUOTA_RESET_NOTE}`)

// 账号**存储**（另一条账）：满了就别让用户白点提交 —— 服务端也会回 403，这里先不出手。
// 报的是服务端复读的字节数，前端不自算（列举在服务端那边，前端算不出来也不该猜）。
const storageText = computed(() => storageLine(genStatus.value ? genStatus.value.storage : null))
const blockedByStorage = computed(() => !!(genStatus.value && genStatus.value.storage && genStatus.value.storage.full))
const canSubmit = computed(() => (
  !submitting.value && !!selectedIds.value.length && !blockedByQuota.value && !blockedByStorage.value && !needLogin.value))
/** 整本：≤60 章、还有可生成的章、本月这本书还没开过任务、空间没满 */
const canStartCampaign = computed(() => (
  !campaignBusy.value && !campaign.value && !campaignTooMany.value && campaignPickCount.value > 0
  && !blockedByStorage.value && !needLogin.value))

// ── 勾选（单章／多章／区间／全选未生成；一次最多 MAX_CHAPTERS_PER_SUBMIT 章）───

/** 勾／取消一章。**一次最多 5 章**在这里就拦住（服务端回 400 之前先不让用户白等） */
function toggle(id) {
  const cur = selectedIds.value
  if (cur.includes(id)) {
    selectedIds.value = cur.filter((x) => x !== id)
    pickNotice.value = ''
    return
  }
  if (cur.length >= MAX_CHAPTERS_PER_SUBMIT) {
    pickNotice.value = `一次最多提交 ${MAX_CHAPTERS_PER_SUBMIT} 章 —— 想去掉某章，先把它取消勾选。`
    return
  }
  selectedIds.value = [...cur, id]
  pickNotice.value = ''
}

function clearSelection() {
  selectedIds.value = []
  pickNotice.value = ''
}

/** 全选未生成：勾**前 MAX 章**可生成的（多的不静默吞掉，说清「已勾前 N 章」） */
function selectAllTodo() {
  const all = selectableIds.value
  const picks = all.slice(0, MAX_CHAPTERS_PER_SUBMIT)
  selectedIds.value = picks
  pickNotice.value = all.length > picks.length
    ? `一次最多提交 ${MAX_CHAPTERS_PER_SUBMIT} 章 —— 已勾选前 ${picks.length} 章未生成的。`
    : ''
}

/** 「第 X 到第 Y 章」：区间里的章若已生成／在排队／太长，跳过它们并如实说明 */
function applyRange() {
  const span = rangeSelection(chapters.value, rangeFrom.value, rangeTo.value)
  if (!span.length) { pickNotice.value = '这两个章号认不出来。'; return }
  const allowed = span.filter((id) => selectableIds.value.includes(id))
  if (!allowed.length) {
    selectedIds.value = []
    pickNotice.value = '这一段里的章都已经生成过或在排队了。'
    return
  }
  const picks = allowed.slice(0, MAX_CHAPTERS_PER_SUBMIT)
  selectedIds.value = picks
  const notes = []
  if (allowed.length < span.length) notes.push(`其中 ${span.length - allowed.length} 章已生成／在排队／太长，已跳过`)
  if (allowed.length > picks.length) notes.push(`一次最多提交 ${MAX_CHAPTERS_PER_SUBMIT} 章，已勾前 ${picks.length} 章`)
  pickNotice.value = notes.join('；')
}

// ── 网络（恒不抛：拿不到就退回「没有在跑」，与 utils/genApi.js 同姿态）──────

/** 拉就绪索引。`404` ＝ 这本书**还没生成过**音频（正常态）→ 确知为空；别的错 → 仍然是「不知道」 */
async function pullIndex() {
  const id = bookId.value
  const res = await fetchCloudIndex(id)
  if (id !== bookId.value) return
  if (res.ok && indexUsable(res.index, id)) {
    readySet.value = new Set(((res.index && res.index.withAudio) || []).map(String))
    roleIndex.value = res.index || null // front_matter 标记也参与「是不是正文」判定
    indexKnown.value = true
  } else if (res.status === 404) {
    readySet.value = new Set()
    roleIndex.value = null
    indexKnown.value = true
  }
}

/**
 * 问一次服务端台账。过期答复（换了书）一律丢弃。
 * 顺带做「台账说 done、手上索引还没跟上」的追平：done 数比手上的就绪章多 → 拉一次真索引
 * （别的设备刚生成完／本机这份旧了）。这条与阅读器章内那条同姿态，都靠服务端复读。
 */
async function refreshStatus() {
  const id = bookId.value
  if (!id || !auth.user.value) return null
  const r = await fetchGenStatus(id)
  if (id !== bookId.value) return null
  if (!r.ok) {
    if (r.status === 401) blocked401.value = true
    return null
  }
  blocked401.value = false
  genStatus.value = r.data
  if (r.data.summary.done > readySet.value.size) await pullIndex()
  return r.data
}

async function pollOnce() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return // 后台不空转
  if (pollBusy) return
  pollBusy = true
  try {
    const d = await refreshStatus()
    // 逐章任务与整本 campaign 都没在跑 → 停表（campaign 排队时还没有 task 行，别只看 summary）
    if (d && (d.summary.pending + d.summary.running) === 0 && !campaignActive(d.campaign)) stopPoll()
  } catch { /* 恒不抛：下个 tick 再来 */ } finally { pollBusy = false }
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

/** 有在排队／在跑的才起表 —— 空闲时不空转（阅读器那条只在开书时问一次，同一个取向） */
function startPoll() {
  stopPoll()
  pollOnce()
  pollTimer = setInterval(pollOnce, GEN_POLL_MS)
}
onBeforeUnmount(stopPoll)

async function submit() {
  if (!canSubmit.value) return
  const id = bookId.value
  submitting.value = true
  submitLine.value = ''
  skipLines.value = []
  submitError.value = ''
  const r = await submitGenChapters(id, selectedIds.value)
  submitting.value = false
  if (id !== bookId.value) return
  if (!r.ok) {
    submitError.value = submitErrorText(r)
    return
  }
  submitLine.value = submitResultLine(r.data)
  skipLines.value = r.data.skipped.map((s) => ({ chapterId: s.chapterId, text: skipReasonText(s.reason) }))
  selectedIds.value = []
  pickNotice.value = ''
  await refreshStatus()
  if (inFlight.value) startPoll()
}

/**
 * 整本生成：把**所有还能生成的章**交给 campaign（≤60 章由 canStartCampaign ＋ genApi 双重拦）。
 * 409（同书同月已有任务）也刷新一次 —— 让上面那块把已有任务的真实进度画出来，而不是只说一句错。
 */
async function startCampaign() {
  if (!canStartCampaign.value) return
  const id = bookId.value
  campaignBusy.value = true
  campaignError.value = ''
  campaignLine.value = ''
  const r = await submitBookCampaign(id, selectableIds.value)
  campaignBusy.value = false
  if (id !== bookId.value) return
  if (!r.ok) {
    campaignError.value = campaignErrorText(r)
    await refreshStatus()
    return
  }
  campaignLine.value = campaignSubmitLine(r.data)
  await refreshStatus()
  if (inFlight.value) startPoll()
}

/** 取消整本任务（幂等；已转正的章保留 —— 原话只在 genApi 的 campaignCancelConfirm） */
async function cancelCampaign() {
  const c = campaign.value
  if (!c || !campaignActive(c) || campaignBusy.value) return
  if (typeof window !== 'undefined' && !window.confirm(campaignCancelConfirm(bookTitle.value))) return
  const id = bookId.value
  campaignBusy.value = true
  campaignError.value = ''
  campaignLine.value = ''
  const r = await cancelBookCampaign(id, c.id)
  campaignBusy.value = false
  if (id !== bookId.value) return
  if (r.ok) campaignLine.value = campaignCancelResultText(r)
  else campaignError.value = campaignCancelResultText(r)
  await refreshStatus()
}

// ── 装载 ─────────────────────────────────────────────────────────────────────

const NOT_HERE = '这本书不在本机 —— 自带书只存在导入它的那台设备上。要生成音频，先在导入它的设备上打开，或在另一台设备导入同一本书。'

onMounted(async () => {
  loading.value = true
  loadError.value = ''
  const id = bookId.value
  if (!isBookId(id)) { loadError.value = '这本书的地址不对。'; loading.value = false; return }

  let record = null
  try {
    record = await loadByoRecord(id)
  } catch (e) {
    loadError.value = (e instanceof BookStoreError && e.code === 'UNAVAILABLE')
      ? '这台浏览器挡住了本机存储，打不开自带书。'
      : NOT_HERE
  }
  if (!loadError.value && !record) loadError.value = NOT_HERE
  if (loadError.value) { loading.value = false; return }

  bookTitle.value = record.title || 'Untitled'
  allChapters.value = (Array.isArray(record.chapters) ? record.chapters : [])
    .map((ch) => ({
      id: String((ch && ch.id) || ''),
      title: String((ch && ch.title) || ''),
      role: String((ch && ch.role) || ''),
      source: String((ch && ch.source) || ''),
      chars: (Array.isArray(ch && ch.paragraphs) ? ch.paragraphs : [])
        .reduce((n, p) => n + String((p && p.text) || '').length, 0),
    }))
    .filter((ch) => ch.id)
  if (!chapters.value.length) { loadError.value = '这本书没有可读的章节。'; loading.value = false; return }
  rangeFrom.value = chapters.value[0].id
  rangeTo.value = chapters.value[chapters.value.length - 1].id

  if (auth.user.value) {
    await pullIndex()
    // 索引到位后前置页可能被剔除：区间两端失效则落回当前正文章表两端
    if (!chapters.value.some((ch) => ch.id === rangeFrom.value)) rangeFrom.value = chapters.value[0]?.id || ''
    if (!chapters.value.some((ch) => ch.id === rangeTo.value)) rangeTo.value = chapters.value[chapters.value.length - 1]?.id || ''
    const d = await refreshStatus()
    if (d && inFlight.value) startPoll()
  }
  loading.value = false
})

// 登录态一变就重问（这一页最容易「停在未登录的界面上」）：上了登录 → 拉索引 ＋ 问台账。
watch(() => auth.user.value, async (u) => {
  if (!u || !chapters.value.length || loadError.value) return
  await pullIndex()
  const d = await refreshStatus()
  if (d && inFlight.value) startPoll()
})
</script>

<style scoped>
.gen-view {
  max-width: 720px;
  margin: 0 auto;
  padding: 16px 16px 40px;
}

.gen-head { margin-bottom: 12px; }
.gen-book { font-family: var(--font-display); font-size: 16px; line-height: 24px; font-weight: 600; color: var(--ink); }
.gen-sub { margin: 0; font-size: 13px; color: var(--muted); }

.gen-foot-note {
  margin: 14px 0 6px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.6;
}
.gen-quota-help {
  margin-bottom: 12px;
  font-size: 12px;
  color: var(--muted);
}
.gen-quota-help summary {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.gen-notes {
  margin: 0 0 12px;
  padding: 10px 12px 10px 28px;
  border-radius: 3px;
  background: var(--surface);
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}

.gen-note {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: 3px;
  background: var(--surface);
  color: var(--muted);
  font-size: 13px;
  line-height: 1.6;
}
.gen-note p { margin: 0 0 6px; }
.gen-note-bad { border-left: 3px solid var(--warning); color: var(--text); }
.gen-link { color: var(--ink); font-size: 13px; text-decoration: underline; text-underline-offset: 2px; }

.gen-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  padding: 12px;
  margin-bottom: 12px;
  background: var(--card);
  box-shadow: var(--shadow-card);
}

.gen-progress-head { display: flex; align-items: baseline; gap: 8px; margin: 0 0 6px; font-size: 14px; color: var(--text); }
.gen-pill {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--chip-bg);
  color: var(--chip-ink);
}
.gen-pill-run { background: rgba(47, 93, 70, 0.10); color: var(--pine); border-color: rgba(47, 93, 70, 0.35); }

/* 整本生成：状态胶囊沿用 .gen-pill，只按 campaign 状态换色 */
.gen-campaign-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; }
.gen-campaign-title { font-size: 14px; color: var(--text); }
.gen-campaign-actions { margin-top: 8px; }
.gen-campaign-actions .gen-btn { width: 100%; }
.gen-cmp-queued, .gen-cmp-running { background: rgba(47, 93, 70, 0.10); color: var(--pine); border-color: rgba(47, 93, 70, 0.35); }
.gen-cmp-done { background: rgba(26, 127, 55, 0.10); color: var(--success); border-color: rgba(26, 127, 55, 0.35); }
.gen-cmp-failed, .gen-cmp-blocked { background: rgba(179, 38, 30, 0.08); color: var(--danger); border-color: rgba(179, 38, 30, 0.30); }
.gen-cmp-cancelled { background: var(--surface); color: var(--muted); border-color: var(--line); }

.gen-line { margin: 0 0 4px; font-size: 13px; color: var(--muted); line-height: 1.5; }
.gen-line-dim { font-size: 12px; }
.gen-line-bad { color: var(--danger); }

.gen-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.gen-range { display: inline-flex; align-items: center; gap: 4px; font-size: 13px; color: var(--muted); }
.gen-select {
  font: inherit;
  font-size: 13px;
  min-height: 44px;
  padding: 0 6px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  background: var(--bg);
  color: var(--text);
}

.gen-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 12px;
  border-radius: var(--radius-btn);
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-text);
  box-shadow: var(--btn-shadow);
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
.gen-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.gen-btn-ghost { background: transparent; color: var(--ink); border-color: var(--faint); }

/* 章节表：行多了自己滚（27 章的书不该把提交条推出去） */
.gen-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 46vh;
  overflow-y: auto;
  border-top: 1px solid var(--line);
}
.gen-row { border-bottom: 1px solid var(--line); }
.gen-row-label { display: flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 2px; cursor: pointer; font-size: 14px; }
.gen-row-off > .gen-row-label { cursor: default; }
.gen-row-on { background: var(--soft-pine); }
.gen-check { flex: none; align-self: center; }
.gen-row-no { flex: none; font-variant-numeric: tabular-nums; color: var(--muted); }
.gen-row-title {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.gen-row-off .gen-row-title { color: var(--muted); }
.gen-row-chars { flex: none; font-size: 12px; color: var(--muted); }
.gen-badge {
  flex: none;
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--chip-bg);
  color: var(--chip-ink);
}
.gen-badge-ready { background: rgba(26, 127, 55, 0.10); color: var(--success); border-color: rgba(26, 127, 55, 0.35); }
.gen-badge-running, .gen-badge-queued { background: rgba(47, 93, 70, 0.10); color: var(--pine); border-color: rgba(47, 93, 70, 0.35); }
.gen-badge-failed, .gen-badge-tooLong { background: rgba(179, 38, 30, 0.08); color: var(--danger); border-color: rgba(179, 38, 30, 0.30); }

.gen-foot {
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--surface);
}
.gen-count { font-size: 13px; color: var(--text); }

.gen-msg { margin: 8px 0 0; font-size: 13px; color: var(--muted); line-height: 1.5; }
.gen-msg-bad { color: var(--danger); }
.gen-msg ul { margin: 0; padding-left: 18px; }

/* 手机（390×844）：底部条折行、按钮占满一行 —— 章数文案不该把提交按钮挤出屏幕 */
@media (max-width: 480px) {
  .gen-view { padding: 12px 12px 32px; }
  .gen-foot { flex-wrap: wrap; }
  .gen-foot .gen-btn { width: 100%; }
}
</style>
