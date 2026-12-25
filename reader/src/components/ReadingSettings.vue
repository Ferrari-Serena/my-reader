<template>
  <div v-if="open" class="settings-overlay" @click.self="$emit('close')">
    <div class="settings-sheet" role="dialog" aria-modal="true" aria-label="阅读设置">
      <div class="sheet-header">
        <span>阅读设置</span>
        <button class="sheet-close" aria-label="关闭" @click="$emit('close')">✕</button>
      </div>

      <div class="setting-row">
        <div class="setting-label">字号</div>
        <div class="seg">
          <button
            v-for="o in FONT_SIZE_OPTIONS"
            :key="'fs-' + o.value"
            :class="['seg-btn', { on: settings.fontSize === o.value }]"
            @click="$emit('change', { key: 'fontSize', value: o.value })"
          >{{ o.label }}</button>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-label">行距</div>
        <div class="seg">
          <button
            v-for="o in LINE_HEIGHT_OPTIONS"
            :key="'lh-' + o.value"
            :class="['seg-btn', { on: settings.lineHeight === o.value }]"
            @click="$emit('change', { key: 'lineHeight', value: o.value })"
          >{{ o.label }}</button>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-label">页宽</div>
        <div class="seg">
          <button
            v-for="o in PAGE_WIDTH_OPTIONS"
            :key="'w-' + o.value"
            :class="['seg-btn', { on: settings.pageWidth === o.value }]"
            @click="$emit('change', { key: 'pageWidth', value: o.value })"
          >{{ o.label }}</button>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-label">字体</div>
        <div class="seg">
          <button
            v-for="o in FONT_FAMILY_OPTIONS"
            :key="'ff-' + o.value"
            :class="['seg-btn', { on: settings.fontFamily === o.value }]"
            @click="$emit('change', { key: 'fontFamily', value: o.value })"
          >{{ o.label }}</button>
        </div>
      </div>

      <div v-if="phraseConsentEnabled" class="setting-row phrase-consent-row">
        <div class="setting-label">句义判断</div>
        <div class="seg">
          <button
            type="button"
            :class="['seg-btn', { on: phraseConsent === 'on' }]"
            @click="onTogglePhraseConsent"
          >{{ phraseConsent === 'on' ? '开' : '关' }}</button>
        </div>
        <p class="setting-desc">允许在本句义不确定时，把当前句子发送到本地 AI 服务判断。</p>
        <template v-if="phraseConsent === 'on' || phraseConsent === 'never'">
          <button v-if="clearStage === ''" type="button" class="clear-phrase-btn" @click="clearStage = 'confirm'">清除已保存的句义判断记录</button>
          <div v-else class="clear-phrase-confirm">
            <span>确定清除？</span>
            <button type="button" class="clear-phrase-btn" @click="confirmClearPhrase">确认清除</button>
            <button type="button" class="clear-phrase-btn" @click="clearStage = ''">取消</button>
          </div>
          <p v-if="cleared" class="setting-desc">已清除已保存的句义判断记录。</p>
        </template>
      </div>

      <div class="sheet-footer">
        <button class="reset-btn" @click="$emit('reset')">恢复默认</button>
        <small class="sheet-note">改完立即生效，存在本机并随账号同步。</small>
      </div>
    </div>

    <div v-if="consentOpen" class="consent-overlay" role="dialog" aria-modal="true" aria-labelledby="phrase-consent-title" @click.stop.self="consentOpen = false">
      <div class="consent-box">
        <p id="phrase-consent-title" class="consent-title">发送本句帮助判断本句义？</p>
        <p class="consent-text">本地暂时无法确定这个词组在这句话里的意思。发送后，会把当前句子和这个词组经 Cloudflare Worker 转发至平台自有推理节点（内容会离开这台设备）。不会发送你的生词本、笔记和邮箱。请勿提交含他人隐私信息的句子。</p>
        <div class="consent-actions">
          <button type="button" class="consent-btn" @click="consentOpen = false">只看词典义</button>
          <button type="button" class="consent-btn primary" @click="agreePhraseConsent">发送并判断</button>
        </div>
        <button type="button" class="consent-link" @click="neverPhraseConsent">以后不再发送</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import {
  FONT_SIZE_OPTIONS, LINE_HEIGHT_OPTIONS, PAGE_WIDTH_OPTIONS, FONT_FAMILY_OPTIONS,
} from '../utils/readerSettings.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  // 归一化后的设置；null = 该项未设置（沿用各屏默认）
  settings: { type: Object, default: () => ({}) },
  // P1 词组同意 UI：L5/O-7 与 LG 文案复核前默认关（骨架先在代码里）
  phraseConsentEnabled: { type: Boolean, default: false },
})

const emit = defineEmits(['close', 'change', 'reset', 'clear-phrase-cache'])

const consentOpen = ref(false)
const clearStage = ref('')
const cleared = ref(false)
const phraseConsent = computed(() => (props.settings && props.settings.phraseConsent) || 'off')

function onTogglePhraseConsent() {
  cleared.value = false
  if (phraseConsent.value === 'on') {
    emit('change', { key: 'phraseConsent', value: 'off' })
    return
  }
  consentOpen.value = true
}
function agreePhraseConsent() {
  consentOpen.value = false
  emit('change', { key: 'phraseConsent', value: 'on' })
}
function neverPhraseConsent() {
  consentOpen.value = false
  emit('change', { key: 'phraseConsent', value: 'never' })
}
function confirmClearPhrase() {
  emit('clear-phrase-cache')
  clearStage.value = ''
  cleared.value = true
}
</script>

<style scoped>
.settings-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  z-index: 300;
  display: flex;
  justify-content: center;
  align-items: flex-end;
}

.settings-sheet {
  background: var(--paper);
  color: var(--paper-ink);
  width: 100%;
  max-width: 460px;
  border-radius: var(--radius-card) var(--radius-card) 0 0;
  border: 1px solid var(--paper-line);
  border-bottom: none;
  box-shadow: 0 -8px 30px rgba(0, 0, 0, 0.25);
  padding: 14px 16px calc(16px + env(safe-area-inset-bottom));
}

@media (min-width: 520px) {
  .settings-overlay { align-items: center; }
  .settings-sheet { border-radius: var(--radius-card); border-bottom: 1px solid var(--paper-line); }
}

.sheet-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-family: var(--font-display);
  font-weight: 600;
  font-size: 15px;
  margin-bottom: 6px;
}

.sheet-close {
  background: none;
  border: none;
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  cursor: pointer;
  color: var(--paper-muted);
}

.setting-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 0;
  border-top: 1px solid var(--paper-line);
}

.setting-label {
  flex: 0 0 40px;
  font-size: 12px;
  color: var(--paper-muted);
}

.seg {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex: 1;
}

.seg-btn {
  border: 1px solid var(--paper-line);
  background: transparent;
  color: var(--paper-ink);
  border-radius: var(--radius-btn);
  min-height: 44px;
  padding: 0 12px;
  font-size: 13px;
  cursor: pointer;
  min-width: 46px;
}

.seg-btn.on {
  background: var(--pine);
  border-color: var(--pine);
  color: var(--paper);
  font-weight: 600;
}

.sheet-footer {
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.reset-btn {
  border: 1px solid var(--paper-line);
  background: transparent;
  color: var(--paper-ink);
  border-radius: var(--radius-btn);
  min-height: 44px;
  padding: 0 12px;
  font-size: 13px;
  cursor: pointer;
}

.sheet-note {
  color: var(--paper-muted);
  font-size: 12px;
}

/* P1 词组句义判断同意 / 撤回（骨架；phraseConsentEnabled 默认 false） */
.phrase-consent-row { flex-wrap: wrap; }
.setting-desc {
  width: 100%;
  margin: 4px 0 0;
  color: var(--paper-muted);
  font-size: 12px;
  line-height: 1.6;
}
.clear-phrase-btn {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--paper-line);
  border-radius: var(--radius-btn);
  background: transparent;
  color: var(--paper-ink);
  font-size: 12px;
  cursor: pointer;
}
.clear-phrase-confirm {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
  font-size: 12px;
}
.consent-overlay {
  position: fixed;
  inset: 0;
  z-index: 310;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.4);
}
.consent-box {
  width: 100%;
  max-width: 340px;
  padding: 16px;
  border: 1px solid var(--paper-line);
  border-radius: 12px;
  background: var(--paper);
  color: var(--text-primary);
}
.consent-title { margin: 0 0 6px; font-size: 14px; font-weight: 700; }
.consent-text { margin: 0 0 12px; font-size: 12px; line-height: 1.7; color: var(--paper-muted); }
.consent-actions { display: flex; gap: 8px; }
.consent-btn {
  flex: 1;
  min-height: 44px;
  border: 1px solid var(--paper-line);
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.consent-btn.primary { background: var(--pine); border-color: var(--pine); color: var(--paper); }
.consent-link {
  margin-top: 10px;
  padding: 4px 0;
  border: none;
  background: none;
  color: var(--paper-muted);
  font: inherit;
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}
</style>
