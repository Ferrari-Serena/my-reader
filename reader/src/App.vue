<template>
  <div id="app-shell">
    <!-- 第 14 步 块 A：SW 的新版本不会自己接管（见 utils/swUpdate.js）——
         用户点了才换，免得读到一半整页重载丢进度。 -->
    <div class="update-banner" v-if="swUpdateReady">
      <span class="update-text">{{ SW_UPDATE_MSG }}</span>
      <button type="button" class="update-btn" @click="applySwUpdate">{{ SW_UPDATE_ACTION }}</button>
    </div>
    <!-- 第 14 步 块 C：明确离线时的一行「手感」。第 4 步已经保证改动落在本机、联网即补推，
         缺的只是让用户看得见（不然断网记了生词，用户会以为丢了）。 -->
    <div class="offline-banner" v-if="isOffline">
      <span class="offline-text">{{ OFFLINE_MSG }}</span>
      <span class="offline-text muted" v-if="offlinePendingLine">{{ offlinePendingLine }}</span>
    </div>
    <header class="app-header" v-if="showHeader">
      <button type="button" class="back-btn" v-if="showBack" @click="goBack">
        ← {{ backLabel }}
      </button>
      <h1 class="app-title">{{ currentTitle }}</h1>
    </header>

    <main class="app-main">
      <!-- 不给 router-view 加 :key="$route.fullPath"：Reader 内换章只改路由参数，
           加 key 会导致整个 ReaderView 销毁重建（重新下载书数据 + 重排全部单词），
           移动端表现为滑动后正文白屏。换书/换章由 ReaderView 内部 watch 处理。 -->
      <router-view />
    </main>

    <nav class="app-tabbar" v-if="showTabbar">
      <router-link to="/books" class="tab-item">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 0-3 3V4z" />
          <path d="M5 20a3 3 0 0 1 3-3h9" />
        </svg>
        <span class="tab-label">书架</span>
      </router-link>
      <router-link to="/vocabulary" class="tab-item">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 20l4-1 10-10-3-3L5 16l-1 4z" />
          <path d="M13 6l3 3" />
        </svg>
        <span class="tab-label">生词本</span>
      </router-link>
      <router-link to="/flashcards" class="tab-item">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 12a8 8 0 1 1-2.3-5.7" />
          <path d="M20 4v5h-5" />
        </svg>
        <span class="tab-label">复习</span>
      </router-link>
      <router-link to="/quiz" class="tab-item">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 12l5 5L20 6" />
        </svg>
        <span class="tab-label">测验</span>
      </router-link>
      <router-link to="/account" class="tab-item">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="8" r="3.2"></circle>
          <path d="M5 20c1.5-4 4-6 7-6s5.5 2 7 6" />
        </svg>
        <span class="tab-label">我的</span>
      </router-link>
    </nav>
  </div>
</template>

<script setup>
import { computed, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useSync } from './composables/useSync'
import { useAuth } from './composables/useAuth'
import { reconcileTenant, leaveAccountNamespace } from './sync/tenant.js'
import { initNamespace } from './storage/namespace.js'
import { migrateAudioPositions } from './sync/progressMigrate.js'
import { swUpdateReady, applySwUpdate, SW_UPDATE_MSG, SW_UPDATE_ACTION } from './utils/swUpdate.js'
import { isOffline, OFFLINE_MSG, offlinePendingMsg } from './utils/offline.js'
import { authGateDecision, hasLocalFootprint, wasAuthSeen } from './utils/authGate.js'

const router = useRouter()
const route = useRoute()

// 账号分区（§8.11）：main.js 的第一个 import 已调过 initNamespace()（早于任何 localStorage 读取）；
// 这里再调一次是幂等的保险（万一入口换了）。
initNamespace()

// 一次性迁移必须跑在 useSync() 之前：同步一启动就会采集进度载荷，
// 而旧格式的续播位置（裸秒数、无 updatedAt）在采集时是直接被跳过的。
migrateAudioPositions()

// 启动即触发一次自动拉取（未配对时是空操作）。
// 以前只有 VocabularyView mount 时才拉，等于「不打开生词本页就永不同步」——
// 阅读进度和生词都得等用户想起来点那个 tab 才会跨设备更新。
const sync = useSync()

// 启动就问一次「我是谁」：账号页（第 5 个 tab）打开就是热的，不必等一次往返。
// 失败一律吞（见 useAuth.js）：没登录 / 离线都不该影响读书。
const auth = useAuth()

// 登录 ↔ 数据（第 3 步）＋账号分区（§8.11）：
//   · 账号出现 → 对账（首次＝认领游客区；之后＝切到账号自己的分区并接管主码）；
//   · 确认未登录（在线 401 / 登出）→ 切回游客区（不显示上一账号的内容）；
//   · 离线 `/me` 失败（authUnknown）**不算登出**：保持上次会话的分区，离线照常读。
// 放在这里而不是 useAuth / useSync 里：这是「身份」与「同步」两个模块的接缝，谁都不该 import 对方。
watch(() => auth.user.value, (u) => {
  if (u) reconcileTenant(auth)
  else if (auth.ready.value && !auth.authUnknown.value) leaveAccountNamespace()
})
watch(() => auth.ready.value, (ready) => {
  if (ready && !auth.user.value && !auth.authUnknown.value) leaveAccountNamespace()
})

// UI-09 三态登录守卫：authenticated 放行；unknown（加载中/网络失败）放行本机阅读；
// 只有「在线、未登录、无本机足迹、未引导过」才去 /register。宁少弹一次，不误锁人。
function evalAuthGate() {
  if (!auth.ready.value) return
  const decision = authGateDecision({
    online: !isOffline.value,
    authReady: true,
    authUnknown: auth.authUnknown.value,
    user: auth.user.value,
    hasLocal: hasLocalFootprint(),
    seen: wasAuthSeen()
  })
  if (decision === 'register' && route.name !== 'Register') {
    const next = route.fullPath && route.fullPath !== '/' && route.fullPath !== '/register' ? route.fullPath : '/books'
    router.replace({ path: '/register', query: { next } })
  }
}
watch(
  [() => auth.ready.value, () => auth.user.value, () => auth.authUnknown.value],
  evalAuthGate
)
if (typeof window !== 'undefined') {
  window.addEventListener('online', evalAuthGate)
  // 离线启动时 /me 失败（authUnknown）→ 网络恢复后重问一次「我是谁」：
  // 登录了就切到账号分区、没登录就切回游客区（§8.11）。
  window.addEventListener('online', () => { auth.loadMe() })
}

// 断网提示的第二行：待上传条数（0 条时 offlinePendingMsg 回空串 ⇒ 整行不出现）
const offlinePendingLine = computed(() => offlinePendingMsg(sync.pending.value))

// 壳层（标题／parent／isTab／showBack）只从 route.meta 读（产品方案 v1 §2.2-1），
// 每屏在 router/index.js 声明一次；这里不再按 route.name 维护第二份映射。
// 阅读页自带一行顶栏（← 书架／章名·共 N 章／目录／⋯，见 ReaderView .reader-topbar），
// meta.title 为空 ⇒ 外壳不画标题，也不画返回条，免得出现两条。
const showHeader = computed(() => !!route.meta.title)
// tabbar 只在 5 个根 tab 显示（书架／生词本／复习／测验／我的）
const showTabbar = computed(() => route.meta.isTab === true)
const showBack = computed(() => route.meta.showBack === true)
// 返回永远去 meta.parent（§2.2-2）：/stats、/feedback、/legal → 我的；/import、/generate → 书架
const backLabel = computed(() => (route.meta.parent === '/account' ? '我的' : '书架'))
const currentTitle = computed(() => route.meta.title || 'my-reader')

function goBack() {
  // /register 例外：?next= 合法 → next，否则 ← 书架（§2.2-2／§2.2-4）
  if (route.name === 'Register') {
    const raw = String(route.query.next || '')
    const safe = raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/register')
    return router.push(safe ? raw : '/books')
  }
  router.push(route.meta.parent || '/books')
}
</script>

<style scoped>
#app-shell {
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
}

.app-header {
  display: flex;
  align-items: center;
  padding: 12px 16px;
  background: var(--bg);
  border-bottom: 1px solid var(--line);
  position: sticky;
  top: 0;
  z-index: 100;
  min-height: 48px;
}

.back-btn {
  background: none;
  border: none;
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ink);
  font-size: 16px;
  cursor: pointer;
  padding: 0 8px;
  margin-right: 8px;
}

.app-title {
  font-size: 20px;
  font-weight: 600;
  margin: 0;
  color: var(--ink);
}

.app-main {
  flex: 1;
  overflow-y: auto;
}

.app-tabbar {
  display: flex;
  justify-content: space-around;
  align-items: center;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 8px 0;
  padding-bottom: max(8px, env(safe-area-inset-bottom));
  background: var(--bg);
  border-top: 1px solid var(--line);
  position: sticky;
  bottom: 0;
  z-index: 100;
}

.app-tabbar::-webkit-scrollbar { display: none; }

@media (max-width: 260px) {
  .app-tabbar { justify-content: flex-start; }
  .tab-item { flex-shrink: 0; }
}

.tab-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-decoration: none;
  color: var(--muted);
  font-size: 12px;
  gap: 3px;
  padding: 4px 12px;
  min-height: 44px;
  transition: color 0.2s;
}

.tab-item.router-link-active {
  color: var(--ink);
  font-weight: 600;
}

.tab-icon {
  width: 20px;
  height: 20px;
  display: block;
}

.tab-label {
  font-size: 12px;
  line-height: 14px;
}

.update-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  color: var(--text);
  font-size: 14px;
}

.update-text {
  flex: 1;
}

.offline-banner {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 16px;
  background: rgba(138, 90, 0, 0.08);
  border-bottom: 1px solid var(--line);
  color: var(--warning);
  font-size: 13px;
}

.offline-text.muted {
  color: var(--muted);
}

.update-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  background: var(--ink);
  color: var(--bg);
  border: none;
  border-radius: 3px;
  padding: 0 12px;
  font-size: 14px;
  cursor: pointer;
}
</style>
