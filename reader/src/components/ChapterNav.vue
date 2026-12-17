<template>
  <div class="chapter-nav top-nav">
    <div class="nav-row">
      <button
        class="nav-btn"
        :disabled="currentIndex <= 0"
        @click="$emit('prev')"
      >
        ← 上一章
      </button>

      <button
        class="nav-btn toc-btn"
        @click="showToc = !showToc"
      >
        ☰ {{ currentIndex + 1 }} / {{ total }}
      </button>

      <button
        class="nav-btn"
        :disabled="currentIndex >= total - 1"
        @click="$emit('next')"
      >
        下一章 →
      </button>
    </div>

    <!-- Current chapter indicator（右侧 Aa：阅读设置入口，只有顶部那个 nav 显示） -->
    <div class="label-row">
      <div class="current-chapter-label">
        {{ chapterTitle }}
      </div>
      <button
        v-if="showNotes"
        class="nav-btn notes-btn"
        title="划线笔记"
        aria-haspopup="dialog"
        @click="$emit('notes')"
      >笔记 <span class="notes-count">{{ notesCount }}</span></button>
      <button
        v-if="showSettings"
        class="nav-btn aa-btn"
        title="阅读设置"
        aria-haspopup="dialog"
        @click="$emit('settings')"
      >Aa</button>
    </div>

    <!-- TOC 遮罩：全屏遮罩 + 底部目录面板。章节列表来自父级传入的真实 tocItems，
         不写死示例数据；「当前/总数」与无音频标记都按真实章节表渲染。 -->
    <div
      v-if="showToc"
      class="toc-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="目录"
      @click.self="showToc = false"
    >
      <div class="toc-dropdown">
        <div class="toc-header">
          <span>{{ bookTitle }}</span>
          <button class="toc-close" @click="showToc = false">✕</button>
        </div>
        <div class="toc-list">
          <button
            v-for="(ch, i) in tocItems"
            :key="ch.id"
            :class="['toc-item', { active: i === currentIndex }]"
            @click="selectChapter(i)"
          >
            <span class="toc-num">{{ i + 1 }}</span>
            <span class="toc-title">{{ ch.title }}</span>
            <span
              v-if="missingAudio[ch.id]"
              class="toc-noaudio"
              :title="noAudioTooltip(missingAudio[ch.id])"
            >🔇 {{ noAudioLabel(missingAudio[ch.id]) }}</span>
            <span class="toc-check" v-if="i === currentIndex">●</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { noAudioLabel, noAudioTooltip } from '../utils/audioIndex.js'

const props = defineProps({
  currentIndex: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  chapterTitle: { type: String, default: '' },
  bookTitle: { type: String, default: '' },
  tocItems: { type: Array, default: () => [] },
  // 章 id → 无音频原因（生成端 audio-index.json）；空对象 = 不标
  missingAudio: { type: Object, default: () => ({}) },
  // 是否显示「Aa」阅读设置入口（只顶部 nav 传 true；底部那个不传）
  showSettings: { type: Boolean, default: false },
  // 是否显示「Notes」划线笔记入口（同上，只顶部 nav）
  showNotes: { type: Boolean, default: false },
  notesCount: { type: Number, default: 0 },
  // 目录遮罩开合。父级传了就受控 —— 阅读页顶栏的「目录」入口与这里打开的是同一张遮罩；
  // 不传则组件自管（底部那份导航条保持原行为）。用 undefined 判「没传」，
  // 所以不能给 Boolean 默认 false。
  tocOpen: { type: Boolean, default: undefined }
})

const emit = defineEmits(['prev', 'next', 'jump', 'settings', 'notes', 'update:tocOpen'])

const tocOpenLocal = ref(false)
const tocControlled = computed(() => props.tocOpen !== undefined)
const showToc = computed({
  get: () => (tocControlled.value ? props.tocOpen : tocOpenLocal.value),
  set: (v) => {
    tocOpenLocal.value = v
    if (tocControlled.value) emit('update:tocOpen', v)
  }
})

function selectChapter(index) {
  emit('jump', index)
  showToc.value = false
}
</script>

<style scoped>
.chapter-nav {
  padding: 12px 0;
}

.nav-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 16px;
  background: var(--paper, #fbf7ec);
  border: 1px solid var(--paper-line, #d8d2c4);
  border-radius: var(--radius-btn);
  font-size: 14px;
  color: var(--paper-ink, #1e2a22);
  cursor: pointer;
  transition: background 0.2s, color 0.2s;
}

.nav-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.nav-btn:not(:disabled):hover {
  background: var(--pine, #2f5d46);
  color: var(--paper, #fbf7ec);
  border-color: var(--pine, #2f5d46);
}

.toc-btn {
  min-width: 80px;
}

.label-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
}

.current-chapter-label {
  flex: 1;
  text-align: center;
  font-size: 13px;
  font-family: var(--font-display);
  color: var(--paper-muted, #5f6f63);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.aa-btn {
  flex: 0 0 auto;
  padding: 0 10px;
  font-weight: 700;
  line-height: 1;
}

.notes-btn {
  flex: 0 0 auto;
  padding: 0 10px;
  font-size: 12px;
  line-height: 1;
}

.notes-count {
  color: var(--paper-muted, #5f6f63);
  margin-left: 2px;
}

.toc-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  z-index: 200;
  display: flex;
  justify-content: center;
  align-items: flex-end;
}

.toc-dropdown {
  background: var(--paper, #fbf7ec);
  color: var(--paper-ink, #1e2a22);
  border: 1px solid var(--paper-line, #d8d2c4);
  border-bottom: none;
  border-radius: var(--radius-card) var(--radius-card) 0 0;
  max-height: 70vh;
  width: 100%;
  max-width: 500px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.toc-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--paper-line, #d8d2c4);
  font-weight: 600;
}

.toc-close {
  background: none;
  border: none;
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  cursor: pointer;
  color: var(--paper-muted, #5f6f63);
  padding: 0;
}

.toc-list {
  overflow-y: auto;
  padding: 8px 0;
}

.toc-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 44px;
  padding: 8px 16px;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 14px;
  color: var(--paper-ink, #1e2a22);
  text-align: left;
  transition: background 0.15s;
}

.toc-item:hover {
  background: var(--paper-surface, #f1ede2);
}

.toc-item.active {
  background: var(--paper-highlight, #e8e2cf);
  font-weight: 600;
}

.toc-num {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--paper-surface, #f1ede2);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  flex-shrink: 0;
}

.toc-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.toc-check {
  color: var(--pine, #2f5d46);
  font-size: 12px;
}

.toc-noaudio {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--paper-muted, #5f6f63);
  background: var(--paper-surface, #f1ede2);
  border: 1px solid var(--paper-line, #d8d2c4);
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}
</style>
