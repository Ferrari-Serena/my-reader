<template>
  <div class="stats-view">
    <p class="stats-lead">今日按这台设备的本地日期计算。</p>

    <div v-if="state === 'loading'" class="placeholder-state">
      <div class="spinner"></div>
      <p>正在统计…</p>
    </div>

    <!-- error：两者皆读失败（产品方案 v1 §2.4） -->
    <div v-else-if="state === 'error'" class="placeholder-state">
      <p>暂时读不到学习记录。</p>
      <button class="action-btn primary" type="button" @click="load">重新读取</button>
    </div>

    <template v-else>
      <!-- partial：只读到一个存储源 -->
      <div v-if="state === 'partial'" class="partial-bar">
        <span>部分记录暂时读不到，已有数字不含这部分。</span>
        <button class="lnk" type="button" @click="load">重新读取</button>
      </div>

      <!-- empty：无单词、无词组卡、无笔记 -->
      <div v-if="stats && stats.empty" class="empty-state">
        <p class="empty-title">还没有学习记录</p>
        <p class="empty-body">读一本书、收藏第一个生词或完成一次复习，这里就会有记录。</p>
        <router-link class="action-btn primary" to="/books">去书架</router-link>
      </div>

      <template v-else-if="stats">
        <!-- 今日 -->
        <section class="stat-block">
          <h2 class="stat-title">今日</h2>
          <div class="krow"><span>今日新学</span><b>{{ stats.todayNew }} 个</b></div>
          <div class="krow"><span>今日已复习</span><b>{{ stats.todayReviewed }} 张</b></div>
        </section>

        <!-- 明细 -->
        <section class="stat-block">
          <h2 class="stat-title">明细</h2>
          <div class="krow"><span>生词总量</span><b>{{ stats.total }} 个</b></div>
          <div class="krow">
            <span>掌握分层</span>
            <span>新 {{ stats.mastery.new }} · 学习中 {{ stats.mastery.learning }} · 复习中 {{ stats.mastery.review }}</span>
          </div>
          <div class="krow"><span>已到期</span><b>{{ stats.due }} 张</b></div>
          <div class="krow"><span>未来 7 天到期</span><b>{{ stats.due7 }} 张</b></div>
          <div class="krow"><span>连续学习</span><b>{{ stats.streakDays }} 天</b></div>
          <div class="krow">
            <span>测验正确率</span>
            <b v-if="stats.accuracy.pct !== null">{{ stats.accuracy.pct }}%（已答 {{ stats.accuracy.attempts }} 道）</b>
            <span v-else>—　<span class="muted">还没有测验记录</span></span>
          </div>
          <div class="krow"><span>笔记</span><b>{{ stats.notes }} 条</b></div>
        </section>
      </template>

      <!-- 趋势 A 期不渲染（B 期再加近 7 天） -->
      <p class="stats-foot">只统计这台设备上的学习记录，不上传。</p>
    </template>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import { readStatSources, statsFromSources } from '../utils/studyStats.js'

const state = ref('loading') // loading | ready | partial | error
const stats = ref(null)

function load() {
  let src
  try { src = readStatSources() } catch { src = { error: true } }
  if (src.error) {
    state.value = 'error'
    stats.value = null
    return
  }
  stats.value = statsFromSources(src)
  state.value = src.partial ? 'partial' : 'ready'
}

onMounted(load)
</script>

<style scoped>
.stats-view {
  max-width: 390px;
  margin: 0 auto;
  padding: 12px 14px 32px;
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
  background: var(--bg);
}

.stats-lead {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--muted);
}

.placeholder-state,
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 48px 16px;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}

.empty-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 18px;
  color: var(--ink);
  font-weight: 600;
}

.empty-body { margin: 0; font-size: 12px; color: var(--muted); }

.partial-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  background: var(--surface);
  font-size: 12px;
  color: var(--text);
}

.stat-block {
  margin-bottom: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  background: var(--card);
  box-shadow: var(--shadow-card);
}

.stat-title {
  margin: 0 0 8px;
  font-family: var(--font-display);
  font-size: 16px;
  line-height: 22px;
  color: var(--ink);
  font-weight: 600;
}

.krow {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 10px;
  padding: 3px 0;
  font-size: 12px;
  color: var(--text);
}
.krow b { font-size: 12px; color: var(--ink); font-weight: 600; }
.muted { color: var(--muted); }

.stats-foot {
  margin: 14px 0 0;
  font-size: 12px;
  color: var(--muted);
  text-align: center;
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
  min-height: 44px;
  min-width: 44px;
}
</style>
