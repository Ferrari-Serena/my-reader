<template>
  <!-- 目录遮罩（产品方案 v1 §3.3）：顶栏「目录」是唯一入口；头部书名＋全书进度；
       点章 emit jump（换路由参数、不销毁 Reader）后自动关闭；Esc／点遮罩关闭。 -->
  <div
    class="toc-overlay"
    role="dialog"
    aria-modal="true"
    aria-label="目录"
    @click.self="close"
  >
    <div class="toc-dropdown" @keydown.esc.stop="close">
      <div class="toc-header">
        <div class="toc-head-main">
          <span class="toc-book">{{ bookTitle }}</span>
          <!-- 目录只列正文章节（方案台账 §8.2）；当前在前置/后置页时目录内无当前项（currentIndex=-1），只报已读 -->
          <span v-if="bookProgress !== null" class="toc-progress">
            全书已读 {{ bookProgress }}%<template v-if="currentIndex >= 0"> · 第 {{ currentIndex + 1 }} / {{ total }} 章</template>
          </span>
        </div>
        <button ref="closeBtn" class="toc-close" type="button" aria-label="关闭目录" @click="close">✕</button>
      </div>
      <div class="toc-list">
        <button
          v-for="(ch, i) in tocItems"
          :key="ch.id"
          class="toc-item"
          :class="{ active: i === currentIndex }"
          type="button"
          :aria-current="i === currentIndex ? 'true' : undefined"
          @click="selectChapter(i)"
        >
          <span class="toc-num">{{ i + 1 }}</span>
          <span class="toc-title">{{ ch.title }}</span>
          <span
            v-if="missingAudio[ch.id]"
            class="toc-noaudio"
            :title="noAudioTooltip(missingAudio[ch.id])"
          >{{ noAudioLabel(missingAudio[ch.id]) }}</span>
          <span class="toc-check" v-if="i === currentIndex" aria-hidden="true">●</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { noAudioLabel, noAudioTooltip } from '../utils/audioIndex.js'

const props = defineProps({
  bookTitle: { type: String, default: '' },
  tocItems: { type: Array, default: () => [] },
  currentIndex: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  // 全书已读百分比（真实正文章节表＋本机存档；null＝还不知道，不显示进度句）
  bookProgress: { type: Number, default: null },
  // 章 id → 无音频原因（生成端 audio-index.json）；空对象＝不标
  missingAudio: { type: Object, default: () => ({}) },
})

const emit = defineEmits(['jump', 'close'])

const closeBtn = ref(null)

function close() { emit('close') }

function selectChapter(index) {
  emit('jump', index)
  close()
}

function onKeydown(e) {
  if (e.key === 'Escape') close()
}

onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown)
  if (closeBtn.value) closeBtn.value.focus()
})
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown)
})
</script>

<style scoped>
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
  background: var(--paper);
  color: var(--paper-ink);
  border: 1px solid var(--paper-line);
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
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--paper-line);
  font-weight: 600;
}

.toc-head-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toc-book {
  font-family: var(--font-display);
  font-size: 15px;
  color: var(--paper-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toc-progress {
  font-size: 12px;
  font-weight: 400;
  color: var(--paper-muted);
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
  color: var(--paper-muted);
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
  color: var(--paper-ink);
  text-align: left;
  transition: background 0.15s;
}

.toc-item:hover {
  background: var(--paper-surface);
}

.toc-item.active {
  background: var(--paper-highlight);
  font-weight: 600;
}

.toc-num {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--paper-surface);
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
  color: var(--pine);
  font-size: 12px;
}

.toc-noaudio {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--paper-muted);
  background: var(--paper-surface);
  border: 1px solid var(--paper-line);
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}
</style>
