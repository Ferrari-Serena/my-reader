<template>
  <div class="account-view">
    <p v-if="auth.notice.value" class="banner notice">{{ auth.notice.value }}</p>
    <p v-if="auth.claimNotice.value" class="banner notice">{{ auth.claimNotice.value }}</p>

    <!-- ① 账号（产品方案 v1 §3.1）：邮箱／状态／退出或登录；冷静期撤销也在这块 -->
    <section class="blk acct-block">
      <template v-if="auth.user.value">
        <div class="idrow">
          <div class="av" aria-hidden="true">{{ initial }}</div>
          <div class="idmain">
            <div class="nm">{{ auth.user.value.email }}</div>
            <div class="st">
              已登录 · 体验期免费<span v-if="!auth.user.value.emailVerified"> · 邮箱未验证</span>
            </div>
          </div>
          <button class="lnk lnk-tap" type="button" @click="confirmingOut = true">退出登录</button>
        </div>
        <div v-if="!auth.user.value.emailVerified" class="krow verify-row">
          <span>邮箱还没验证</span>
          <button class="lnk lnk-tap" type="button" :disabled="auth.busy.value" @click="doResend">
            {{ auth.busy.value ? '发送中…' : '重新发送验证' }}
          </button>
        </div>
      </template>

      <template v-else-if="auth.pendingDeletion.value">
        <h2 class="blk-title">账号已安排删除</h2>
        <p class="sub">
          {{ auth.pendingDeletion.value.email }} 已安排删除，约 {{ auth.pendingDeletion.value.daysLeft }} 天后永久清除。
          输入密码可撤销，生词和进度会恢复。
        </p>
        <form novalidate @submit.prevent="doCancelDeletion">
          <label class="label" for="restore-pw">密码</label>
          <input
            id="restore-pw" v-model="restorePassword" class="input" type="password"
            autocomplete="current-password" :disabled="auth.busy.value"
          />
          <p v-if="auth.error.value" class="error">{{ auth.error.value }}</p>
          <button class="btn" type="submit" :disabled="auth.busy.value || !restorePassword">
            {{ auth.busy.value ? '处理中…' : '撤销注销' }}
          </button>
        </form>
        <p class="switch">
          <button class="lnk" type="button" @click="forgetPending">换一个账号</button>
        </p>
      </template>

      <template v-else>
        <div class="idrow">
          <div class="av" aria-hidden="true">?</div>
          <div class="idmain">
            <div class="nm">未登录</div>
            <div class="st">登录后可跨设备同步书架、生词、笔记和进度；不登录也能继续读本机的书。</div>
          </div>
          <router-link class="btn primary login-btn" :to="registerLink">登录 / 注册</router-link>
        </div>
      </template>
    </section>

    <!-- 退出确认：紧贴账号块下方（旧版在页尾，点「退出登录」要拉到最底才看得到） -->
    <div v-if="confirmingOut" class="confirm confirm-out" role="alertdialog" aria-label="确认退出登录">
      <p class="confirm-text">退出这台设备？</p>
      <div class="actions">
        <button class="btn" type="button" :disabled="auth.busy.value" @click="confirmingOut = false">取消</button>
        <button class="btn strong" type="button" :disabled="auth.busy.value" @click="doSignOut">
          {{ auth.busy.value ? '退出中…' : '确认退出' }}
        </button>
      </div>
    </div>

    <!-- ② 学习与同步（产品方案 v1 §3.1）：学习统计入口条所有账号状态可见；同步行只登录后
         「我的」页折叠（2026-12-27 裁 · §8.11.4）：点标题项才展开详情（默认收起） -->
    <details class="fold">
      <summary class="sec"><b>学习与同步</b><span class="fold-mark" aria-hidden="true">›</span></summary>
      <div class="blk">
        <router-link class="entry-strip" to="/stats" aria-label="学习统计">
          <span class="entry-label">学习统计</span>
          <span class="entry-text">{{ entryText }}</span>
        </router-link>
        <template v-if="auth.user.value">
          <div class="sync-line">
            <span class="sync-text">{{ syncText }}</span>
            <button class="lnk lnk-tap" type="button" :disabled="syncing" @click="sync.syncNow()">
              {{ syncing ? '同步中…' : '立即同步' }}
            </button>
          </div>
          <p v-if="sync.error.value" class="error">{{ sync.error.value }}</p>
        </template>
      </div>
    </details>

    <template v-if="auth.user.value">
      <!-- ③ 音频额度与任务 -->
      <details class="fold">
        <summary class="sec"><b>音频额度与任务</b><span class="fold-mark" aria-hidden="true">›</span></summary>
        <div class="blk">
        <p v-if="partialText" class="sub warn">{{ partialText }}</p>

        <template v-if="quota.known">
          <div class="krow"><span>今日逐章生成</span><b>{{ quota.used }}／{{ quota.max }} 章</b></div>
          <div class="bar"><i :style="{ width: quota.pct + '%' }"></i></div>
          <div v-if="charQuota.known" class="krow"><span>今日字符</span><b>{{ charQuota.used.toLocaleString() }}／{{ charQuota.max.toLocaleString() }} 字符</b></div>
        </template>
        <div v-else class="krow"><span>今日逐章生成</span><span>{{ quotaUnknownText }}</span></div>

        <div class="krow"><span>整本生成</span>
          <router-link v-if="firstBookId" class="lnk" :to="'/generate/' + firstBookId">{{ campaignLine }}</router-link>
          <span v-else>{{ campaignLine }}</span>
        </div>
        <div v-if="campaignQuota.known" class="krow"><span>本月整本额度</span><b>{{ campaignQuota.used }}／{{ campaignQuota.max }} 本</b></div>

        <template v-if="storage.known">
          <div class="krow"><span>音频存储</span><b>{{ storage.usedText }}／{{ storage.limitText }}</b></div>
          <div class="bar"><i :style="{ width: storage.pct + '%' }"></i></div>
          <div v-if="storage.full" class="sub warn">
            音频存储已满（已用 {{ storage.usedText }}／上限 {{ storage.limitText }}）。在书架清空某本书的音频后可继续生成。
          </div>
        </template>
        <div v-else class="krow"><span>音频存储</span><span>{{ storageUnknownText }}</span></div>

        <div class="sub">额度每天北京时间 8 点重置。清空音频不会返还额度。</div>

        <div class="task-head">最近任务</div>
        <div v-if="!taskRows.length" class="sub">{{ tasksEmptyText }}</div>
        <template v-for="row in taskRows" :key="row.bookId + ':' + row.chapterId">
          <div class="task">
            <div class="task-main">
              <div class="tl">{{ taskTitle(row) }}</div>
              <div class="ts">
                {{ row.atText }}<template v-if="row.status === 'failed' && row.error"> · {{ row.error }}</template>
              </div>
            </div>
            <div class="tr" :class="{ bad: row.status === 'failed' }">{{ row.label }}</div>
          </div>
          <div v-if="row.canRetry" class="retry">
            <span class="rd">{{ RETRY_NOTE }}</span>
            <button class="rbtn" type="button" :disabled="retrying === row.chapterId" @click="retryTask(row)">
              {{ retrying === row.chapterId ? '重试中…' : '重试' }}
            </button>
          </div>
        </template>
        <p v-if="retryError" class="error">{{ retryError }}</p>
        </div>
      </details>
    </template>

    <!-- ④ 数据与帮助：导出文件／法律与隐私／发送反馈／注销账号 -->
    <details class="fold">
      <summary class="sec"><b>数据与帮助</b><span class="fold-mark" aria-hidden="true">›</span></summary>
      <div class="blk">
        <template v-if="auth.user.value">
          <div class="krow">
            <span>笔记与卡片</span>
            <button class="lnk lnk-tap" type="button" :disabled="exportEmpty || exporting" @click="confirmingExport = true">
              {{ exporting ? '导出中…' : '导出文件' }}
            </button>
          </div>
          <div class="sub">
            {{ exportEmpty ? '暂无可导出的笔记或卡片。' : exportCountsText({ counts: exportCounts }) }}
          </div>
          <div class="sub">
            {{ lastExport ? '上次导出：' + formatWhen(lastExport) : '尚未导出过。文件含笔记与卡片，不含音频。' }}
          </div>
          <p v-if="exportError" class="error">{{ exportError }}</p>
        </template>
        <div class="more">
          <router-link to="/legal">法律与隐私</router-link>
          <span>·</span>
          <router-link to="/feedback">发送反馈</router-link>
          <template v-if="auth.user.value">
            <span>·</span>
            <button class="lnk lnk-tap" type="button" @click="openDelete">注销账号</button>
          </template>
        </div>
      </div>
    </details>

    <!-- 导出前提示（W-07 律师文案，原样使用） -->
    <div v-if="confirmingExport" class="confirm">
      <p class="confirm-text">
        导出文件将在你的设备本地生成，不经过我们的服务器。文件包含你的生词本、笔记与复习记录，不包含音频文件。请自行妥善保管，平台不备份、不恢复丢失的导出文件。
      </p>
      <div class="actions">
        <button class="btn" type="button" :disabled="exporting" @click="confirmingExport = false">取消</button>
        <button class="btn strong" type="button" :disabled="exporting" @click="doExport">
          {{ exporting ? '导出中…' : '继续导出' }}
        </button>
      </div>
    </div>

    <!-- 注销确认（重输密码 + 30 天冷静期） -->
    <div v-if="confirmingDelete" class="confirm">
      <p class="confirm-text">
        要注销这个账号吗？账号会先进入 30 天删除期，期间重新登录即可撤销。30 天后，账号以及同步到账号的生词和进度将被永久删除。本机的书籍和生词不受影响。
      </p>
      <label class="label" for="del-pw">输入密码确认</label>
      <input
        id="del-pw" v-model="deletePassword" class="input" type="password"
        autocomplete="current-password" :disabled="auth.busy.value"
      />
      <p v-if="auth.error.value" class="error">{{ auth.error.value }}</p>
      <div class="actions">
        <button class="btn" type="button" :disabled="auth.busy.value" @click="closeDelete">取消</button>
        <button class="btn danger" type="button" :disabled="auth.busy.value || !deletePassword" @click="doDelete">
          {{ auth.busy.value ? '注销中…' : '确认注销账号' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import { useAuth } from '../composables/useAuth.js'
import { useSync } from '../composables/useSync.js'
import { useBookShelf } from '../composables/useBookShelf.js'
import { useNotes } from '../composables/useNotes.js'
import { loadVocabulary } from '../storage/index.js'
import { readStatSources, statsFromSources, entryStripText } from '../utils/studyStats.js'
import { bookSyncState } from '../sync/bookSync.js'
import { nsKey } from '../storage/namespace.js'
import {
  fetchGenStatus, submitGenChapters, submitErrorText, campaignStatusLabel,
} from '../utils/genApi.js'
import {
  RECENT_BOOK_LIMIT, RETRY_NOTE,
  quotaSummary, charQuotaSummary, campaignQuotaSummary, storageSummary, recentTasks, taskTitle, formatWhen,
} from '../utils/accountData.js'
import {
  buildExport, exportFileName, exportCountsText, isEmptyExport, downloadJson, LAST_EXPORT_KEY,
} from '../utils/exportData.js'

const auth = useAuth()
const sync = useSync()
const shelf = useBookShelf()
const notes = useNotes()

const confirmingOut = ref(false)
const confirmingExport = ref(false)
const confirmingDelete = ref(false)
const deletePassword = ref('')
const restorePassword = ref('')
const retrying = ref('')
const retryError = ref('')
const exportCounts = ref({ notes: 0, cards: 0 })
const exporting = ref(false)
const exportError = ref('')
const lastExport = ref('')

const statuses = ref([])     // 每本书的归一 status（最多 RECENT_BOOK_LIMIT 本）
const quotaRaw = ref(null)
const campaignQuotaRaw = ref(null)
const storageRaw = ref(null)
const statusFailures = ref(0)
const dataState = ref('idle') // idle | loading | no-books | ready | error

const syncing = computed(() => sync.pulling.value || sync.pushing.value || bookSyncState.prefetching)
const initial = computed(() => {
  const email = auth.user.value ? String(auth.user.value.email || '') : ''
  return email ? email.slice(0, 1).toUpperCase() : '?'
})
const registerLink = computed(() => ({ path: '/register', query: { mode: 'signin' } }))
const syncText = computed(() => {
  const last = sync.lastSync.value
  const pending = sync.pending.value
  if (pending > 0) return '待上传 ' + pending + ' 条'
  if (last) return '已同步 · ' + last.toLocaleString()
  return '同步已就绪'
})

const quota = computed(() => quotaSummary(quotaRaw.value))
const charQuota = computed(() => charQuotaSummary(quotaRaw.value))
const campaignQuota = computed(() => campaignQuotaSummary(campaignQuotaRaw.value))
const storage = computed(() => storageSummary(storageRaw.value))
const taskRows = computed(() => recentTasks(statuses.value))
const firstBookId = computed(() => (statuses.value[0] ? statuses.value[0].bookId : ''))
const partialText = computed(() => (statusFailures.value > 0 ? '部分书的生成状态暂时读不到。' : ''))

const campaignLine = computed(() => {
  for (const s of statuses.value) {
    const c = s.data && s.data.campaign
    if (c) return campaignStatusLabel(c)
  }
  return '整本生成时显示额度'
})
const quotaUnknownText = computed(() => {
  if (dataState.value === 'no-books') return '导入一本书后可查看'
  if (dataState.value === 'error') return '暂时读不到'
  return '读取中…'
})
const storageUnknownText = computed(() => quotaUnknownText.value)
const tasksEmptyText = computed(() => {
  if (dataState.value === 'no-books') return '还没有本机书；导入后可在这里看到生成任务。'
  if (dataState.value === 'error') return '暂时读不到任务状态。'
  if (dataState.value === 'loading' || dataState.value === 'idle') return '读取中…'
  return '最近没有生成任务。'
})

async function loadAccountData() {
  retryError.value = ''
  statusFailures.value = 0
  if (!auth.user.value) {
    statuses.value = []
    quotaRaw.value = null
    campaignQuotaRaw.value = null
    storageRaw.value = null
    dataState.value = 'idle'
    return
  }
  dataState.value = 'loading'
  try { await shelf.refresh() } catch { /* 书库打不开也继续：下面按空处理 */ }
  const books = (shelf.myBooks.value || []).slice(0, RECENT_BOOK_LIMIT)
  if (!books.length) {
    statuses.value = []
    quotaRaw.value = null
    campaignQuotaRaw.value = null
    storageRaw.value = null
    dataState.value = 'no-books'
    return
  }
  const rows = await Promise.all(books.map(async (b) => {
    try {
      const r = await fetchGenStatus(b.id)
      return r.ok ? { bookId: b.id, bookTitle: b.title, chapterIds: b.chapterIds, data: r.data } : null
    } catch { return null }
  }))
  const ok = rows.filter(Boolean)
  statusFailures.value = rows.length - ok.length
  statuses.value = ok
  quotaRaw.value = ok[0] ? ok[0].data.quota : null
  campaignQuotaRaw.value = ok[0] ? ok[0].data.campaignQuota : null
  storageRaw.value = ok[0] ? ok[0].data.storage : null
  dataState.value = ok.length ? 'ready' : 'error'
}

const exportEmpty = computed(() => exportCounts.value.notes + exportCounts.value.cards === 0)

// 学习统计入口条（产品方案 v1 §3.1）：五态；点开 → /stats。只读本机，不上传。
const entryState = ref('loading') // loading | ready | partial | error
const entryStats = ref(null)
const entryText = computed(() => entryStripText({ state: entryState.value, stats: entryStats.value }))
function loadEntryStats() {
  let src
  try { src = readStatSources() } catch { src = { error: true } }
  if (src.error) { entryState.value = 'error'; entryStats.value = null; return }
  entryStats.value = statsFromSources(src)
  entryState.value = src.partial ? 'partial' : 'ready'
}
onMounted(loadEntryStats)

async function refreshExportMeta() {
  let vocab = null
  try { vocab = await loadVocabulary() } catch { /* 读不到就按空处理，导出时再报错 */ }
  const noteRows = notes.all()
  try {
    exportCounts.value = buildExport({ notes: noteRows, vocab }).counts
  } catch {
    exportCounts.value = { notes: 0, cards: 0 }
  }
  try { lastExport.value = localStorage.getItem(nsKey(LAST_EXPORT_KEY)) || '' } catch { lastExport.value = '' }
}

async function doExport() {
  exportError.value = ''
  confirmingExport.value = false
  exporting.value = true
  try {
    const vocab = await loadVocabulary()
    const data = buildExport({ notes: notes.all(), vocab, exportedAt: new Date().toISOString() })
    if (isEmptyExport(data)) {
      exportError.value = '暂无可导出的笔记或卡片。'
      return
    }
    if (!downloadJson(exportFileName(data.exportedAt), data)) throw new Error('download-unavailable')
    exportCounts.value = data.counts
    try { localStorage.setItem(nsKey(LAST_EXPORT_KEY), data.exportedAt) } catch { /* 私密模式：不记时间也不影响文件 */ }
    lastExport.value = data.exportedAt
  } catch {
    exportError.value = '导出失败，请稍后再试。'
  } finally {
    exporting.value = false
  }
}

watch(() => auth.user.value, loadAccountData, { immediate: true })
watch(() => auth.user.value, refreshExportMeta, { immediate: true })
// 切账号分区（§8.11）后 recordRevision 自增：学习统计入口条与导出元信息按新分区重读
watch(() => sync.recordRevision.value, () => { loadEntryStats(); refreshExportMeta() })

async function retryTask(row) {
  retrying.value = row.chapterId
  retryError.value = ''
  const r = await submitGenChapters(row.bookId, [row.chapterId])
  retrying.value = ''
  if (!r.ok) { retryError.value = submitErrorText(r); return }
  await loadAccountData()
}

function doResend() { auth.resendVerify() }

function doSignOut() {
  confirmingOut.value = false
  auth.signOut()
}

function openDelete() {
  confirmingDelete.value = true
  deletePassword.value = ''
  auth.clearMessages()
}

function closeDelete() {
  confirmingDelete.value = false
  deletePassword.value = ''
  auth.clearMessages()
}

async function doDelete() {
  if (!deletePassword.value) return
  const r = await auth.deleteAccount(deletePassword.value)
  if (r.ok) {
    confirmingDelete.value = false
    deletePassword.value = ''
    const days = (r.data && r.data.daysLeft) || 30
    auth.note('账号已安排删除。若未在期限内登录撤销，约 ' + days + ' 天后将永久清除。')
  }
}

async function doCancelDeletion() {
  if (!restorePassword.value) return
  const pending = auth.pendingDeletion.value
  const r = await auth.cancelDeletion(pending ? pending.email : '', restorePassword.value)
  if (r.ok) {
    restorePassword.value = ''
    auth.note('欢迎回来 —— 账号已恢复。')
  }
}

function forgetPending() {
  auth.clearPendingDeletion()
  restorePassword.value = ''
  auth.clearMessages()
}
</script>

<style scoped>
.account-view {
  max-width: 390px;
  margin: 0 auto;
  padding: 12px 14px 32px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
}
.banner {
  margin: 0 0 12px;
  padding: 8px 10px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  font-size: 12px;
}
.banner.notice { background: var(--surface); color: var(--text); }

.acct-block { padding-bottom: 12px; }

.idrow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 0 4px;
}
.av {
  width: 38px;
  height: 38px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--avatar-line);
  background: var(--avatar-bg);
  color: var(--avatar-ink);
  border-radius: 50%;
  font-size: 15px;
  font-weight: 600;
}
.idmain { flex: 1; min-width: 0; }
.idmain .nm {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.idmain .st { font-size: 12px; color: var(--muted); line-height: 1.5; }
/* ⚠️ 本页下方 `.btn` 带 width:100%；这里必须用更高优先级压回 auto，否则未登录卡片的
   文案被挤成一字一列、按钮冲出卡片（2026-12-27 手机实测）。窄屏上允许换行堆叠。 */
.idrow .login-btn { width: auto; flex: 0 0 auto; margin-top: 0; padding: 0 12px; white-space: nowrap; }
.idrow { flex-wrap: wrap; }
.idrow .idmain { flex: 1 1 140px; }
@media (max-width: 340px) {
  .idrow .login-btn { flex: 1 1 100%; margin-left: 48px; min-height: 44px; }
}

.verify-row { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--faint); }

.entry-strip {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  text-decoration: none;
  color: var(--text);
}
.entry-label { font-size: 12px; color: var(--muted); }
.entry-text { font-size: 12px; color: var(--ink); text-align: right; }

.sync-line {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--faint);
  font-size: 12px;
  color: var(--muted);
}
.sync-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.stat-rows { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--faint); }
.stat-head { margin-bottom: 4px; font-size: 12px; color: var(--muted); }

.sec {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin: 16px 0 6px;
  font-size: 12px;
  color: var(--muted);
}
.sec b { font-size: 12px; color: var(--ink); font-weight: 600; }

/* 折叠块（§8.11.4）：标题行即开关，点开才展开详情；44px 触达区 */
.fold { margin: 16px 0 0; }
.fold > summary.sec {
  margin: 0;
  min-height: 44px;
  align-items: center;
  cursor: pointer;
  list-style: none;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.fold > summary.sec::-webkit-details-marker { display: none; }
.fold > summary.sec:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 8px; }
.fold-mark {
  font-size: 14px;
  line-height: 1;
  color: var(--muted);
  transition: transform 0.15s ease;
}
.fold[open] > summary .fold-mark { transform: rotate(90deg); }
.fold > .blk { margin-top: 2px; }

.blk {
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  background: var(--card);
  box-shadow: var(--shadow-card);
}
.blk-title { margin: 0 0 6px; font-family: var(--font-display); font-size: 22px; line-height: 28px; color: var(--ink); font-weight: 600; }

.krow {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 10px;
  font-size: 12px;
  color: var(--text);
}
.krow b { font-size: 12px; color: var(--ink); font-weight: 600; }
.krow .muted { color: var(--faint); }

.bar {
  height: 4px;
  background: var(--line);
  border-radius: 2px;
  overflow: hidden;
  margin: 6px 0 8px;
}
.bar i { display: block; height: 100%; background: var(--text); }

.sub { margin: 4px 0 0; font-size: 12px; color: var(--muted); line-height: 1.6; }
.sub.warn { color: var(--text); }

.task-head { margin: 12px 0 4px; padding-top: 8px; border-top: 1px solid var(--faint); font-size: 12px; color: var(--muted); }

.task {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid var(--faint);
}
.task:last-of-type { border-bottom: 0; padding-bottom: 0; }
.task-main { min-width: 0; }
.task .tl { font-size: 12px; color: var(--ink); }
.task .ts { margin-top: 1px; font-size: 12px; color: var(--muted); }
.task .tr { flex: 0 0 auto; font-size: 12px; color: var(--text); text-align: right; white-space: nowrap; }
.task .tr.bad { color: var(--danger); font-weight: 600; }

.retry {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--faint);
}
.retry .rd { font-size: 12px; color: var(--text); line-height: 1.6; }
.rbtn {
  flex: 0 0 auto;
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--text);
  background: var(--bg);
  color: var(--text);
  border-radius: var(--radius-btn);
  font-size: 12px;
  font-family: inherit;
}
.rbtn:disabled { opacity: 0.55; }

.more {
  margin-top: 4px;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.9;
}
.more a { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
.more span { margin: 0 4px; }

.lnk {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.lnk:disabled { opacity: 0.55; cursor: default; }
.lnk-tap { display: inline-flex; align-items: center; min-height: 44px; min-width: 44px; padding: 0 8px; }

.label { display: block; margin: 10px 0 4px; font-size: 12px; color: var(--ink); font-weight: 600; }
.input {
  width: 100%;
  box-sizing: border-box;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  font-size: 13px;
  color: var(--text);
  background: var(--bg);
}
.error { margin: 8px 0 0; font-size: 12px; color: var(--danger); font-weight: 600; }

.btn {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  margin-top: 10px;
  border: 1px solid var(--faint);
  border-radius: var(--radius-btn);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  box-sizing: border-box;
  text-decoration: none;
}
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); box-shadow: var(--btn-shadow); }
.btn.strong { background: var(--accent); border-color: var(--accent); color: var(--accent-text); box-shadow: var(--btn-shadow); }
.btn.danger { background: var(--danger); border-color: var(--danger); color: var(--bg); }
.btn:disabled { opacity: 0.55; }

.confirm {
  margin-top: 14px;
  border: 1px solid var(--faint);
  background: var(--surface);
  border-radius: var(--radius-card);
  padding: 10px;
}
.confirm-out {
  margin-top: 8px;
  border-color: var(--accent);
  box-shadow: 0 4px 14px rgba(24, 32, 26, 0.08);
}
.confirm-text { margin: 0 0 8px; font-size: 12px; color: var(--ink); line-height: 1.6; }
.actions { display: flex; gap: 8px; }
.actions .btn { margin-top: 0; }
.switch { margin: 10px 0 0; font-size: 12px; color: var(--muted); }
</style>
