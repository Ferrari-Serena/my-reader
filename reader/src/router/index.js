import { createRouter, createWebHashHistory } from 'vue-router'
import ReaderView from '../views/ReaderView.vue'

// 壳层单一来源（产品方案 v1 §2.2-1）：每屏在这里声明 标题／parent／isTab／showBack。
// App.vue 只读 route.meta，不再自己维护 name → 标题／返回的混排映射。
const routes = [
  {
    path: '/',
    redirect: '/books'
  },
  {
    path: '/books',
    name: 'BookList',
    component: () => import('../views/BookListView.vue'),
    meta: { title: '书架', parent: null, isTab: true, showBack: false }
  },
  {
    path: '/import',
    name: 'Import',
    component: () => import('../views/ImportView.vue'),
    meta: { title: '导入', parent: '/books', isTab: false, showBack: true }
  },
  {
    path: '/reader/:bookId/:chapterId?',
    name: 'Reader',
    component: ReaderView,
    // 阅读页自带顶栏（← 书架／章名·共 N 章／目录／⋯），壳层不重复画标题与返回。
    meta: { title: '', parent: '/books', isTab: false, showBack: false }
  },
  {
    // 第 17 步块 D · D-2：生成页（章节多选／进度／排队位次／剩余额度）。
    // 懒加载 ＋ **只引 `utils/genApi.js`**：主包不许静态引 `src/generate/`
    // （体积 ＋ lamejs 的 LGPL 边界，见 verify-generate.mjs 的卫生断言）。
    path: '/generate/:bookId',
    name: 'GenerateAudio',
    component: () => import('../views/GenerateAudioView.vue'),
    meta: { title: '生成音频', parent: '/books', isTab: false, showBack: true }
  },
  {
    path: '/vocabulary',
    name: 'Vocabulary',
    component: () => import('../views/VocabularyView.vue'),
    meta: { title: '生词本', parent: null, isTab: true, showBack: false }
  },
  {
    path: '/flashcards',
    name: 'Flashcards',
    component: () => import('../views/FlashcardsView.vue'),
    meta: { title: '复习', parent: null, isTab: true, showBack: false }
  },
  {
    path: '/quiz',
    name: 'Quiz',
    component: () => import('../views/QuizView.vue'),
    meta: { title: '测验', parent: null, isTab: true, showBack: false }
  },
  {
    // 第 13 步块 B：反馈页。入口在账号页（这一页也能直接开）。
    // 懒加载 —— 它是「出事了才去」的一页，没理由进主包。
    path: '/feedback',
    name: 'Feedback',
    component: () => import('../views/FeedbackView.vue'),
    meta: { title: '发送反馈', parent: '/account', isTab: false, showBack: true }
  },
  {
    // UI-09：独立注册/登录/重置一屏（三模式同屏）。入口：在线首启守卫、我的未登录态、生成被拦的 ?next=。
    path: '/register',
    name: 'Register',
    component: () => import('../views/RegisterView.vue'),
    meta: { title: '登录或注册', parent: '/books', isTab: false, showBack: true }
  },
  {
    path: '/account',
    name: 'Account',
    component: () => import('../views/AccountView.vue'),
    meta: { title: '我的', parent: null, isTab: true, showBack: false }
  },
  {
    // 学习统计（产品方案 v1 §3.2）：懒加载，只读本机记录，不拉 phrases.json。
    // 入口：「我的」页首入口条（所有账号状态可见）；壳返回固定 ← 我的（§2.2-2）。
    path: '/stats',
    name: 'Stats',
    component: () => import('../views/StatsView.vue'),
    meta: { title: '学习统计', parent: '/account', isTab: false, showBack: true }
  },
  {
    // UI-35：法律与隐私（占位页，条款待法律审阅）。入口在账号页。
    // 懒加载：同反馈页，属于「偶尔才去」的一页。
    path: '/legal',
    name: 'Legal',
    component: () => import('../views/LegalView.vue'),
    meta: { title: '法律与帮助', parent: '/account', isTab: false, showBack: true }
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior() {
    return { top: 0 }
  }
})

/**
 * 部署更新后旧 hash chunk 已被删除，浏览器缓存中的旧 index.html
 * 引用的懒加载 chunk 会 404 → Vue Router 静默中止导航。
 * 此处检测该错误并强制全页刷新加载新版本，避免"点标签无反应"。
 */
router.onError((error, to) => {
  const isStaleChunk = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported/i.test(error.message)
  if (isStaleChunk && !sessionStorage.getItem('chunk-reload')) {
    sessionStorage.setItem('chunk-reload', '1')
    location.assign(to.fullPath)
  } else {
    sessionStorage.removeItem('chunk-reload')
  }
})

export default router
