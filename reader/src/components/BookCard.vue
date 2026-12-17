<template>
  <!-- 外包一层是为了放「删书」按钮与「生成音频」入口：button / a 不能嵌在 a 里（iOS Safari 上会
       连导航一起触发）。卡片本身仍是那棵 router-link，其余书的样式与栅格高度都不变。 -->
  <div class="book-card-wrap">
    <router-link :to="`/reader/${book.id}`" class="book-card">
      <div class="book-cover" v-if="coverSrc">
        <img :src="coverSrc" :alt="book.title" loading="lazy" />
      </div>
      <div class="book-cover placeholder" v-else>
        <span aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
            <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
          </svg>
        </span>
      </div>
      <div class="book-info">
        <h3 class="book-title">{{ book.title }}</h3>
        <p class="book-author" v-if="book.author">{{ book.author }}</p>
        <p class="book-meta">
          {{ book.chapterCount }} 章<template v-if="audioCount !== null"> · 已生成 {{ audioCount }} 章音频</template>
        </p>
        <div v-if="progress !== null" class="book-bar"><i :style="{ width: Math.max(0, Math.min(100, progress)) + '%' }"></i></div>
        <p v-if="progress !== null" class="book-progress">{{ progress > 0 ? '已读 ' + progress + '%' : '未读' }}</p>
        <!-- 「我的书架」栏里自带书不给来源提示时，用户会以为它上了云 -->
        <p class="book-kind" v-if="book.kind === 'byo'">我导入的</p>
      </div>
    </router-link>
    <!-- 书级生成入口（第 17 步块 D-3 ／ D21-b・f）：只对自带书、且三态由父级算好传进来
         —— 判定与文案都在 `utils/genApi.js`（genEntryState），本组件只负责画。
         未登录那一态也走这里：`to` 由父级指到账号页（D21-j 引导登录）。 -->
    <div class="book-actions">
      <router-link :to="`/reader/${book.id}`" class="book-action primary">{{ progress && progress > 0 ? '继续阅读' : '开始阅读' }}</router-link>
      <router-link
        v-if="gen"
        class="book-gen"
        :class="'book-gen-' + gen.kind"
        :to="gen.to"
      >{{ gen.label }}</router-link>
    </div>
    <!-- 「清空该书音频」（第 17 步块 D 的 D4／D25）：与生成入口同一条结构约束 —— 按钮在书卡
         `router-link` **之外**（`button` 不能嵌 `a`，iOS Safari 会连导航一起触发）。
         结果那一行（`clearNote`）与按钮各自独立：清完按钮会消失，这句话要留住。 -->
    <div v-if="clear || clearNote" class="book-clear-wrap">
      <button
        v-if="clear && !confirming"
        type="button"
        class="book-clear"
        :disabled="clear.busy"
        @click="confirming = true"
      >{{ clear.label }}</button>
      <div v-else-if="clear && confirming" class="book-clear-confirm">
        <p class="book-clear-q">清空《{{ book.title }}》的音频？</p>
        <p class="book-clear-d">清空后音频不可恢复，只释放存储空间。</p>
        <p class="book-clear-d">重新生成将按一次新生成计算，占用当日额度并产生合成费用。</p>
        <div class="book-clear-actions">
          <button type="button" class="book-clear-cancel" @click="confirming = false">取消</button>
          <button type="button" class="book-clear-ok" :disabled="clear.busy" @click="doClear">清空</button>
        </div>
      </div>
      <p v-if="clearNote" class="book-clear-note" :class="clearNote.ok ? 'ok' : 'bad'">{{ clearNote.text }}</p>
    </div>
    <!-- 只对自带书出删除（公开书库那栏删不了） -->
    <button
      v-if="removable && book.kind === 'byo'"
      type="button"
      class="book-remove"
      :title="`Remove ${book.title}`"
      :aria-label="`Remove ${book.title}`"
      @click="$emit('remove', book)"
    >✕</button>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'

const props = defineProps({
  book: { type: Object, required: true },
  /** 要不要出「删书」按钮（第 16 步块 4）—— 公开书库那栏传 false（默认） */
  removable: { type: Boolean, default: false },
  /**
   * 生成入口（第 17 步块 D-3）：`{ kind, label, to }`（`genEntryState` 的结果 ＋ 父级补的 `to`）。
   * `null` ＝ 不给入口（公开书、或这本书没资格）。本组件**不判定**，只画。
   */
  gen: { type: Object, default: null },

  /**
   * 「清空该书音频」（第 17 步块 D 的 D4）：`{ label, busy }`（`genApi.clearEntryState` 的结果）。
   * `null` ＝ 不出这个按钮（未登录／这本书还没有音频）。本组件**不判定**，只画。
   */
  clear: { type: Object, default: null },
  /** 清空的结果那一行 `{ ok, text }`（`genApi.clearResultText`）。与按钮各自独立显示。 */
  clearNote: { type: Object, default: null },

  /** 阅读进度（0–100）；`null` ＝ 父级没给，不画进度条。 */
  progress: { type: Number, default: null },
  /** 已生成音频章数；`null` ＝ 父级没给。 */
  audioCount: { type: Number, default: null }
})

const emit = defineEmits(['remove', 'clear'])
const confirming = ref(false)

function doClear() {
  confirming.value = false
  emit('clear', props.book)
}

// book-index.json 里的 coverUrl 是站点相对路径（books/<id>/cover.svg）。
// 将来 BASE_URL 若从 '/' 挪回子路径，这里跟着走，不会指到域名根上。
const coverSrc = computed(() => {
  const url = String(props.book?.coverUrl || '').trim()
  if (!url) return ''
  if (/^(https?:|data:|blob:|\/)/.test(url)) return url
  return `${import.meta.env.BASE_URL}${url}`
})
</script>

<style scoped>
.book-card-wrap {
  position: relative;
  display: flex;
  /* 竖排：卡片在上、生成入口在下；卡片仍**撑满整格高度**（`flex: 1 1 auto`），
     于是同一行里的入口底边对齐 —— 与改版前「卡片填满一格」的观感一致。 */
  flex-direction: column;
}

.book-card-wrap .book-card {
  flex: 1 1 auto;
}

/* 生成入口：贴在卡片下方，与卡片同宽（栅格里一格宽）；三态用左侧那道色条区分 */
.book-gen {
  display: flex;
  align-items: center;
  min-height: 44px;
  margin-top: 6px;
  padding: 0 8px;
  border: 1px solid var(--line, #e5e5e5);
  border-left: 3px solid var(--accent);
  border-radius: 12px;
  background: var(--surface, #f5f5f5);
  color: var(--ink, #000);
  font-size: 12px;
  line-height: 1.35;
  text-decoration: none;
}

.book-gen:hover {
  border-color: var(--ink, #000);
}

/* 有章在排队／跑：左边色条换成暖色，一眼能看出「这台正在干活」 */
.book-gen-busy {
  border-left-color: var(--warning, #8a5a00);
  color: var(--warning, #8a5a00);
}

/* 未登录：引导登录那一格不抢视觉，但句子要读得清 */
.book-gen-login {
  border-left-color: var(--line, #e5e5e5);
  color: var(--muted, #666);
}

/* 「清空该书音频」：次级动作，平时低调；悬停才转危险色（与「删书」同一条颜色口径） */
.book-clear-wrap {
  margin-top: 6px;
}

.book-clear {
  width: 100%;
  min-height: 44px;
  padding: 0 8px;
  border: 1px solid var(--line, #e5e5e5);
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--muted, #666);
  font-size: 12px;
  line-height: 1.35;
  cursor: pointer;
}

.book-clear:hover:not(:disabled) {
  border-color: var(--danger, #b3261e);
  color: var(--danger, #b3261e);
}

.book-clear:disabled {
  opacity: 0.6;
  cursor: default;
}

.book-clear-note {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.4;
}

.book-clear-note.ok { color: var(--muted, #666); }
.book-clear-note.bad { color: var(--danger, #b3261e); }

.book-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.45);
  color: var(--bg, #fff);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.book-remove:hover {
  background: var(--danger, #b3261e);
}

.book-card {
  text-decoration: none;
  border-radius: var(--radius-card);
  overflow: hidden;
  background: var(--card);
  box-shadow: var(--shadow-card);
  transition: transform 0.2s, box-shadow 0.2s;
  cursor: pointer;
  display: flex;
  flex-direction: column;
}

.book-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-card);
}

.book-cover {
  aspect-ratio: 2 / 3;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, var(--soft-pine), var(--surface));
}

.book-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.book-cover.placeholder span {
  display: flex;
  width: 22px;
  height: 22px;
  color: var(--muted, #666);
}
.book-cover.placeholder svg { width: 100%; height: 100%; }

.book-info {
  padding: 12px;
}

.book-title {
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 600;
  margin: 0 0 4px;
  color: var(--ink, #000);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.book-author {
  font-size: 13px;
  color: var(--muted, #666);
  margin: 0;
}

.book-kind {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--muted, #666);
}
/* UI-01 书架卡片：横排（封面左、信息右） */
.book-card { flex-direction: row; align-items: stretch; }
.book-cover { width: 46px; height: 62px; aspect-ratio: auto; flex: 0 0 auto; border-radius: 3px; }
.book-info { flex: 1; min-width: 0; padding: 8px 10px; display: flex; flex-direction: column; justify-content: center; }
.book-title { font-size: 14px; -webkit-line-clamp: 1; margin-bottom: 2px; }
.book-author { font-size: 12px; }
.book-meta { margin: 2px 0 0; font-size: 12px; color: var(--muted, #666); }
.book-bar { height: 4px; margin-top: 6px; background: var(--line, #e5e5e5); border-radius: 2px; overflow: hidden; }
.book-bar i { display: block; height: 100%; background: var(--accent); }
.book-progress { margin: 4px 0 0; font-size: 12px; color: var(--muted, #666); }
.book-clear-confirm { margin-top: 6px; padding: 8px 10px; border: 1px solid var(--line, #e5e5e5); border-radius: 3px; background: var(--surface, #f5f5f5); }
.book-clear-q { margin: 0; font-size: 12px; font-weight: 600; color: var(--ink, #000); }
.book-clear-d { margin: 4px 0 0; font-size: 12px; line-height: 1.5; color: var(--muted, #666); }
.book-clear-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.book-clear-cancel, .book-clear-ok { min-height: 44px; padding: 0 10px; border-radius: var(--radius-btn); font: inherit; font-size: 12px; cursor: pointer; }
.book-clear-cancel { border: 1px solid var(--line, #e5e5e5); background: transparent; color: var(--muted, #666); }
.book-clear-ok { border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); box-shadow: var(--btn-shadow); }
.book-actions { display: flex; gap: 6px; margin-top: 8px; }
.book-action { flex: 1; display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 10px; border-radius: var(--radius-btn); font-size: 12px; text-decoration: none; }
.book-action.primary { border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); box-shadow: var(--btn-shadow); }
.book-actions .book-gen { flex: 1; margin-top: 0; display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 10px; text-align: center; }
</style>
