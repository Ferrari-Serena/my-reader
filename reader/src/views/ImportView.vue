<template>
  <div class="import-view">
    <div class="steps">
      <span class="step" :class="{ on: stepIndex === 1, done: stepIndex > 1 }">1 选文件</span>
      <span class="step" :class="{ on: stepIndex === 2, done: stepIndex > 2 }">2 解析</span>
      <span class="step" :class="{ on: stepIndex === 3, done: stepIndex > 3 }">3 完成</span>
    </div>
    <!-- 选文件 ＋ 版权勾选。完成/失败后这一块也留着，方便接着再来一本 -->
    <!-- 选文件（空闲／预检） -->
    <section class="card" v-if="step === IMPORT_STEP.IDLE">
      <!-- 选文件：原生 input 透明覆盖在整个虚线框上（点哪都开选择器，不靠 JS `.click()`——
           2026-12-27 手机实测：点按钮没反应/选完回来没动静；原生点击在各移动浏览器最稳）
           2026-12-27 晚：Android 仍无选择器（闪一下）→ **不再绑 accept**：Android 系统选择器对
           accept 的扩展名/MIME 组合解析失败时会直接不弹（Chrome 142 安卓回归 + 扩展名过滤坑）；
           格式仍由 preflightFile 按扩展名挡。`@cancel`＝选择器开了又被关掉时给一句反馈，
           用来区分「选择器没起来（系统侧）」和「起来了没选文件」。 -->
      <div class="drop" v-if="!file">
        <div class="drop-big">选择文件</div>
        <div class="drop-sub">EPUB、PDF、TXT，一次一本</div>
        <span class="btn primary" aria-hidden="true">选择文件</span>
        <input
          class="file-cover"
          type="file"
          @change="onPicked"
          @cancel="onPickCancelled"
          aria-label="选择文件"
        />
      </div>
      <p class="hint" v-if="!file && pickNote">{{ pickNote }}</p>

      <p class="lead" v-if="!file">{{ copy.lead }}</p>

      <div class="frow" v-if="file">
        <span class="fname">{{ file.name }} · {{ sizeText }}</span>
        <label class="link re-pick">
          换一本
          <input class="file-cover-sm" type="file" @change="onPicked" @cancel="onPickCancelled" aria-label="换一本文件" />
        </label>
        <button class="link" @click="removeFile">移除</button>
      </div>

      <div class="checks" v-if="file && !preflightError">
        <div class="check-row"><span>格式</span><span>{{ formatLabel }} ✓</span></div>
        <div class="check-row"><span>大小</span><span>{{ sizeText }} ✓</span></div>
        <div class="check-row"><span>DRM</span><span>导入时校验</span></div>
      </div>

      <div class="heavy-warn" v-if="file && !preflightError && heavy">
        <p class="warn">文件较大（≥50 MB），解析时可能卡顿或页面无响应；建议拆分或换一份更小的文件。</p>
        <label class="consent">
          <input type="checkbox" v-model="heavyConfirmed" :disabled="busy" />
          <span>我了解，仍要导入</span>
        </label>
      </div>

      <p class="error" v-if="preflightError">{{ preflightError.message }}</p>
      <p class="hint" v-if="preflightError">{{ preflightError.hint }}</p>

      <label class="consent" v-if="file && !preflightError">
        <input type="checkbox" v-model="consent" :disabled="busy" />
        <span>我确认有权使用此文件</span>
      </label>

      <button class="btn primary wide" v-if="file && !preflightError" :disabled="!startable" @click="start">开始导入</button>
      <p class="hint" v-if="!file">{{ copy.deviceHint }}</p>
    </section>

    <!-- BYO-OCR 同意屏（b2）：整屏步骤，默认不勾选；禁用原因常显 -->
    <section class="card ocr-consent" v-if="step === IMPORT_STEP.OCR && ocrPhase === 'consent' && ocrPrompt">
      <h2>有 {{ ocrPrompt.pages.length }} 页的正文可能不在文字层</h2>
      <p class="lead">只送出正文可能不在文字层的 {{ ocrPrompt.pages.length }} 页图像（全书共 {{ ocrPrompt.total }} 页），不送整本 PDF。</p>
      <ul class="ocr-terms">
        <li>识别成功即删页图；只有出错的页会保留，最多 24 小时，到期自动删除。</li>
        <li>识别过程中可以停止，停止后不再送新的页；已经送出的页收不回。没识别的页只有原文字层可读。</li>
        <li>识别到的文字会尝试补进这本书；原文字更完整的页保留原文。原始文件不会存进应用。</li>
      </ul>
      <label class="consent">
        <input type="checkbox" v-model="ocrConsent" :disabled="!loggedIn" />
        <span>我同意把这 {{ ocrPrompt.pages.length }} 页图像送出做文字识别</span>
      </label>
      <p class="hint" v-if="!loggedIn">登录后才能使用在线识别。</p>
      <p class="hint" v-else-if="!ocrConsent">先勾选同意</p>
      <button class="btn primary wide" :disabled="!loggedIn || !ocrConsent" @click="startOcr">开始识别</button>
      <button class="btn ghost wide" :disabled="!ocrPrompt.textChars" @click="skipOcr">不识别，只读文字层</button>
      <p class="hint" v-if="!ocrPrompt.textChars">这本书没有可读的文字层。</p>
      <p class="hint" v-else>扫描页的正文不会出现在书里，之后也不能补识别。</p>
      <p class="hint"><button class="link" @click="cancel">取消导入</button></p>
    </section>

    <!-- BYO-OCR 部分失败 / 已停止 / 零成功（态 4／5／8） -->
    <section class="card ocr-outcome" v-if="step === IMPORT_STEP.OCR && ocrPhase === 'outcome' && ocrOutcome">
      <template v-if="ocrOutcome.type === 'partial'">
        <h2>已识别 {{ ocrOutcome.blocks.size }} 页，{{ ocrOutcome.failed.length }} 页没成功</h2>
        <button class="btn primary wide" @click="continueWithOcr">继续读这 {{ ocrOutcome.blocks.size }} 页</button>
        <button class="btn ghost wide" @click="retryFailedOcr">重试没成功的 {{ ocrOutcome.failed.length }} 页</button>
        <p class="hint"><button class="link" @click="cancel">放弃并取消导入</button></p>
      </template>
      <template v-else-if="ocrOutcome.type === 'stopped'">
        <h2>已停止识别</h2>
        <p class="lead">已停止：第 {{ ocrOutcome.sent }} 页之后不再送；已送出的 {{ ocrOutcome.sent }} 页收不回。</p>
        <button class="btn primary wide" @click="continueWithOcr">继续读已识别的页</button>
        <p class="hint"><button class="link" @click="cancel">放弃并取消导入</button></p>
      </template>
      <template v-else-if="ocrOutcome.type === 'zero'">
        <h2>没有一页识别成功</h2>
        <button class="btn primary wide" v-if="ocrOutcome.textChars > 0" @click="skipOcrFromOutcome">只读文字层</button>
        <p class="hint"><button class="link" @click="cancel">{{ ocrOutcome.textChars > 0 ? '取消导入' : '返回' }}</button></p>
      </template>
    </section>

    <!-- 解析中 -->
    <section class="card" v-if="busy">
      <div class="frow">
        <span class="fname">{{ file && file.name }} · {{ sizeText }}</span>
      </div>
      <div class="stage-list">
        <div class="stage-row" v-for="s in stageRows" :key="s.key">
          <span class="mark" :class="s.state"></span>
          <span>{{ s.label }}</span>
          <span class="stage-s">{{ s.text }}</span>
        </div>
      </div>
      <div class="bar" :class="{ indeterminate: percent === null }">
        <div class="fill" :style="fillStyle"></div>
      </div>
      <div class="pct" v-if="percent !== null"><span>{{ stageLabel }}</span><span>{{ Math.round(percent) }}%</span></div>
      <div class="row" style="margin-top:16px">
        <button class="btn ghost wide" v-if="ocrRunning" @click="stopOcr">停止识别</button>
        <button class="btn ghost wide" @click="cancel">取消导入</button>
      </div>
      <p class="hint" v-if="ocrRunning">停止后不再送新的页；已送出的页收不回。</p>
      <p class="hint" v-else>取消后本次导入作废，需重新选择文件。</p>
    </section>

    <!-- 完成 -->
    <section class="card outcome" v-if="step === IMPORT_STEP.DONE">
      <div class="cent">
        <div class="done-art">✓</div>
        <h2>{{ result.existed ? '已在书架里' : '已加入书架' }}</h2>
        <p class="outcome-title">{{ result.title }}</p>
        <p class="outcome-meta">{{ result.chapterCount }} 章</p>
        <router-link class="btn primary wide" :to="`/reader/${result.id}`">去阅读</router-link>
        <button class="btn ghost wide" @click="resetAll">再导一本</button>
        <p class="hint" v-if="skippedOcrNote">已按文字层导入；扫描页的正文不在书里。</p>
        <p class="hint"><router-link to="/books">回书架</router-link></p>
      </div>
    </section>

    <!-- 失败 -->
    <section class="card outcome error-state" v-if="step === IMPORT_STEP.ERROR">
      <div class="cent">
        <div class="fail-art">!</div>
        <h2>{{ isNoText ? '这些页是扫描图，本版本无法识别' : '这个文件没能导入' }}</h2>
        <p class="outcome-title" v-if="!isNoText">{{ error.message }}</p>
        <p class="hint" v-if="isNoText">这一类扫描页暂时不能识别。有文字层的页可以照常导入。</p>
        <p class="hint" v-else>{{ error.hint }}</p>
        <button class="btn primary wide" v-if="!isNoText" @click="resetAll">换个文件试试</button>
        <button class="btn ghost wide" v-if="isNoText" @click="resetAll">取消导入</button>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { importBook } from '../import/index.js'
import { runOcrPages } from '../import/ocrClient.js'
import { ImportError } from '../import/errors.js'
import { loadBook, saveBook } from '../storage/index.js'
import { metaOf } from '../utils/bookShelf.js'
import {
  IMPORT_STEP,
  canStart,
  errorText,
  formatBytes,
  isCancelled,
  isHeavy,
  preflightFile,
  progressPercent,
  importCopy,
  recordFromBook,
  stepText,
  stripExt
} from '../utils/importFlow.js'
import { publishByoBookInBackground } from '../sync/bookSync.js'
import { useAuth } from '../composables/useAuth.js'

// 文案按登录态分叉（第 16 步块 2）：登录 → 会上云；未登录 → 只在本机（行为与承诺一致）
const auth = useAuth()
const copy = computed(() => importCopy(!!auth.user.value))

const consent = ref(false)
const heavyConfirmed = ref(false)
const file = ref(null)
const preflightError = ref(null)
// 选择器开了又没选文件时的反馈（`cancel` 事件／空 change）——不弹窗，只在虚线框下说一句
const pickNote = ref('')
const step = ref(IMPORT_STEP.IDLE)
const progress = ref(null)
const result = ref(null)
const error = ref(null)
// BYO-OCR 同意层（b2）：ocrPhase = '' | 'consent'（待同意屏）| 'running'（识别中）
const ocrPrompt = ref(null)
const ocrPhase = ref('') // '' | 'consent' | 'running' | 'outcome'
const ocrConsent = ref(false)
const ocrOutcome = ref(null) // { type: 'partial'|'stopped'|'zero', ... }
const skippedOcrNote = ref(false)

// 只有一次在飞的导入：取消就是 abort 它
let controller = null
let ocrStop = false
let ocrPending = null // { resolve, reject } —— importBook 的 requestOcr 钩子在这里等用户决定

const loggedIn = computed(() => !!auth.user.value)
const ocrRunning = computed(() => step.value === IMPORT_STEP.OCR && ocrPhase.value === 'running')
const busy = computed(() =>
  [IMPORT_STEP.READING, IMPORT_STEP.PARSING, IMPORT_STEP.SAVING].includes(step.value) || ocrRunning.value)
const percent = computed(() => progressPercent(progress.value))
const fillStyle = computed(() => (percent.value === null ? {} : { width: `${percent.value}%` }))
const stageLabel = computed(() => stepText(step.value))
const sizeText = computed(() => formatBytes(file.value && file.value.size))
const heavy = computed(() => isHeavy(file.value && file.value.size))
const titleGuess = computed(() => stripExt(file.value && file.value.name))
const startable = computed(() =>
  canStart({
    consent: consent.value,
    file: file.value,
    busy: busy.value,
    heavy: heavy.value,
    heavyConfirmed: heavyConfirmed.value
  }) && !preflightError.value)

const stepIndex = computed(() => {
  if (step.value === IMPORT_STEP.DONE) return 3
  if ([IMPORT_STEP.READING, IMPORT_STEP.PARSING, IMPORT_STEP.OCR, IMPORT_STEP.SAVING, IMPORT_STEP.ERROR].includes(step.value)) return 2
  return 1
})

const stageRows = computed(() => {
  const cur = step.value === IMPORT_STEP.READING ? 1
    : (step.value === IMPORT_STEP.PARSING || step.value === IMPORT_STEP.OCR) ? 2
      : step.value === IMPORT_STEP.SAVING ? 3 : 0
  return ['读取文件', '解析文字', '保存到书架'].map((label, i) => {
    const n = i + 1
    return {
      key: label,
      label,
      state: n < cur ? 'done' : n === cur ? 'cur' : '',
      text: n < cur ? '完成' : n === cur ? '进行中' : '等待'
    }
  })
})

const formatLabel = computed(() => {
  const name = String((file.value && file.value.name) || '')
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1]
  return ext ? ext.toUpperCase() : '文件'
})

const isNoText = computed(() => !!(error.value && error.value.code === 'PDF_NO_TEXT'))

function resetOutcome() {
  step.value = IMPORT_STEP.IDLE
  progress.value = null
  result.value = null
  error.value = null
  ocrPrompt.value = null
  ocrPhase.value = ''
  ocrConsent.value = false
  ocrOutcome.value = null
  skippedOcrNote.value = false
  ocrPending = null
}

// —— BYO-OCR 同意层（b2）——
// importBook 在页级判定后（第一个字节送出前）调 requestOcr：这里挂起，等用户在整屏里二选一。
function requestOcr(info) {
  return new Promise((resolve, reject) => {
    ocrPrompt.value = { pages: info.pages.slice(), total: info.total, textChars: info.textChars, bytes: info.bytes }
    ocrConsent.value = false
    ocrStop = false
    ocrPhase.value = 'consent'
    progress.value = null
    step.value = IMPORT_STEP.OCR
    ocrPending = { resolve, reject }
  })
}

function settleOcr(blocks, err) {
  const p = ocrPending
  ocrPending = null
  ocrPrompt.value = null
  ocrPhase.value = ''
  ocrOutcome.value = null
  if (err) {
    if (p) p.reject(err)
    return
  }
  if (p) p.resolve(blocks)
  step.value = IMPORT_STEP.PARSING
  progress.value = null
}

// 识别结果分流（态 4／5／8）：全部成功才直接放行；部分失败/停止/零成功停在结果屏让用户选
function handleOcrResult(res, existing) {
  const blocks = existing instanceof Map ? existing : new Map()
  for (const [k, v] of res.blocksByPage) blocks.set(k, v)
  const k = blocks.size
  const m = res.failed.length
  if (k === 0) {
    ocrOutcome.value = { type: 'zero', textChars: ocrPrompt.value ? ocrPrompt.value.textChars : 0 }
    ocrPhase.value = 'outcome'
    return
  }
  if (m > 0) {
    ocrOutcome.value = { type: 'partial', blocks, failed: res.failed.slice() }
    ocrPhase.value = 'outcome'
    return
  }
  if (res.stopped) {
    ocrOutcome.value = { type: 'stopped', blocks, sent: res.sent }
    ocrPhase.value = 'outcome'
    return
  }
  settleOcr(blocks)
}

async function startOcr() {
  if (!ocrPrompt.value || !ocrConsent.value || !loggedIn.value) return
  const info = ocrPrompt.value
  ocrStop = false
  ocrPhase.value = 'running'
  progress.value = null
  try {
    const res = await runOcrPages({
      bytes: info.bytes,
      pages: info.pages,
      signal: controller ? controller.signal : undefined,
      shouldStop: () => ocrStop,
      onProgress: (p) => { progress.value = p }
    })
    handleOcrResult(res)
  } catch (e) {
    settleOcr(null, e)
  }
}

function continueWithOcr() {
  if (!ocrOutcome.value) return
  settleOcr(ocrOutcome.value.blocks)
}

async function retryFailedOcr() {
  if (!ocrOutcome.value || ocrOutcome.value.type !== 'partial' || !ocrPrompt.value) return
  const blocks = ocrOutcome.value.blocks
  const pages = ocrOutcome.value.failed.slice()
  ocrOutcome.value = null
  ocrStop = false
  ocrPhase.value = 'running'
  progress.value = null
  try {
    const res = await runOcrPages({
      bytes: ocrPrompt.value.bytes,
      pages,
      signal: controller ? controller.signal : undefined,
      shouldStop: () => ocrStop,
      onProgress: (p) => { progress.value = p }
    })
    handleOcrResult(res, blocks)
  } catch (e) {
    settleOcr(null, e)
  }
}

function skipOcr() {
  if (!ocrPrompt.value || !ocrPrompt.value.textChars) return
  skippedOcrNote.value = true
  settleOcr(null)
}

function skipOcrFromOutcome() {
  if (!ocrPrompt.value || !ocrPrompt.value.textChars) return
  skippedOcrNote.value = true
  settleOcr(null)
}

function stopOcr() {
  ocrStop = true
}

function resetAll() {
  resetOutcome()
  file.value = null
  preflightError.value = null
  consent.value = false
  heavyConfirmed.value = false
  pickNote.value = ''
}

function removeFile() {
  file.value = null
  preflightError.value = null
  consent.value = false
  heavyConfirmed.value = false
  pickNote.value = ''
  resetOutcome()
}

/** 选择器开了、用户没选就关掉（Chrome 的 `cancel` 事件）——给一句反馈，不等于报错 */
function onPickCancelled() {
  pickNote.value = '没有选到文件，可以再点一次「选择文件」。'
}

function onPicked(event) {
  const input = event && event.target
  const picked = input && input.files && input.files[0]
  if (!picked) {
    // 没选到文件（取消/选择器返回空）：把 value 清干净，下一次还能再选；也给一句反馈
    pickNote.value = '没有选到文件，可以再点一次「选择文件」。'
    try { if (input) input.value = '' } catch { /* ignore */ }
    return
  }
  try {
    resetOutcome()
    pickNote.value = ''
    file.value = picked
    heavyConfirmed.value = false
    try {
      preflightFile(picked)
      preflightError.value = null
    } catch (e) {
      preflightError.value = errorText(e)
    }
  } catch (e) {
    // 任何意外都要让用户看见原因，而不是「点了没反应」
    preflightError.value = errorText(e)
  }
  // 清空 value：否则连着选同一个文件不会再触发 change（放在最后，且不让它影响上面的状态）
  try { if (input) input.value = '' } catch { /* ignore */ }
}

async function start() {
  if (!startable.value) return
  const picked = file.value
  controller = new AbortController()
  const signal = controller.signal
  error.value = null
  result.value = null
  progress.value = null
  step.value = IMPORT_STEP.READING
  try {
    // 先把「正在处理」画出来再干活：TXT / EPUB 现在走 Web Worker（import/workerClient.js），
    // Worker 不可用时回退主线程同步解析；PDF 仍走 pdfjs，逐页 await，中途能真更新进度。
    await new Promise((resolve) => setTimeout(resolve, 0))
    step.value = IMPORT_STEP.PARSING

    const book = await importBook(picked, {
      title: titleGuess.value,
      signal,
      onProgress: (p) => { progress.value = p },
      requestOcr
    })

    step.value = IMPORT_STEP.SAVING
    // 解析期间按的取消：此刻 abort 已经不会被解析层看到了，落库前再拦一次
    if (signal.aborted) { resetOutcome(); return }

    // bookId 是内容指纹：这台设备上已经有同一份内容就别覆盖，直接告诉他
    const existing = await loadBook(book.bookId)
    if (existing) {
      result.value = { ...metaOf(book), existed: true }
      step.value = IMPORT_STEP.DONE
      // 第 16 步块 2：本机已有也补一次上云（当初导入时可能还没登录）——幂等，后台做
      publishByoBookInBackground(existing.bookId)
      return
    }

    const meta = await saveBook(recordFromBook(book))
    result.value = { ...meta, existed: false }
    step.value = IMPORT_STEP.DONE
    // 第 16 步块 2：导入即后台上云。不 await、失败不报错（§12.6）—— 书已经在本机了，
    // 上云只是让它能被同账号的别的设备看见
    publishByoBookInBackground(book.bookId)
  } catch (e) {
    // 取消不是失败：安静回到「选好了等着导」的状态
    if (isCancelled(e)) { resetOutcome(); return }
    error.value = errorText(e)
    step.value = IMPORT_STEP.ERROR
  } finally {
    controller = null
  }
}

function cancel() {
  if (ocrPending && (ocrPhase.value === 'consent' || ocrPhase.value === 'outcome')) settleOcr(null, new ImportError('CANCELLED'))
  if (controller) controller.abort()
}
</script>

<style scoped>
.import-view {
  max-width: 640px;
  margin: 0 auto;
  padding: 16px 16px 88px;
  color: var(--text);
}

.card {
  background: var(--card);
  border-radius: var(--radius-card);
  padding: 20px;
  margin-bottom: 16px;
  box-shadow: var(--shadow-card);
}

.card h2 {
  margin: 0 0 8px;
  font-family: var(--font-display);
  font-size: 22px;
  line-height: 28px;
  color: var(--ink);
}

.lead {
  margin: 0 0 16px;
  color: var(--muted);
  font-size: 14px;
}

.consent {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  margin-bottom: 16px;
  font-size: 14px;
  line-height: 1.45;
  cursor: pointer;
}

.consent input {
  margin-top: 3px;
  flex: 0 0 auto;
  accent-color: var(--accent);
}

.ocr-terms {
  margin: 0 0 14px;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}

.row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: center;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  border: 1px solid var(--faint);
  border-radius: var(--radius-btn);
  padding: 0 16px;
  font-family: inherit;
  font-size: 14px;
  background: var(--bg);
  color: var(--text);
  cursor: pointer;
}

.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
  box-shadow: var(--btn-shadow);
  font-weight: 600;
}

.btn.primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn.ghost {
  background: transparent;
}

.picked {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}

.picked-name {
  margin: 0 0 4px;
  font-weight: 600;
  word-break: break-all;
  color: var(--ink);
}

.picked-meta {
  margin: 0 0 8px;
  color: var(--muted);
  font-size: 13px;
}

.hint {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: 13px;
}

.warn {
  margin: 8px 0 0;
  color: var(--warning);
  font-size: 13px;
}

.heavy-warn {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid var(--warning);
  border-radius: 12px;
}

.heavy-warn .warn { margin: 0 0 8px; }
.heavy-warn .consent { margin-bottom: 0; }

.error {
  margin: 8px 0 0;
  color: var(--danger);
  font-size: 14px;
}

.progress {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}

.stage {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--muted);
}

.bar {
  height: 4px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}

.bar.indeterminate .fill {
  width: 35%;
  animation: slide 1.1s ease-in-out infinite;
}

.fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.15s linear;
}

@keyframes slide {
  0% { margin-left: -35%; }
  100% { margin-left: 100%; }
}

.pct {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--muted);
  text-align: right;
}

.outcome-title {
  margin: 0 0 4px;
  font-weight: 600;
  word-break: break-word;
  color: var(--ink);
}

.outcome-meta {
  margin: 0 0 16px;
  color: var(--muted);
  font-size: 13px;
}

.error-state .outcome-title {
  color: var(--danger);
}

.code {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.steps { display: flex; gap: 4px; margin-bottom: 14px; }
.step { flex: 1; font-size: 12px; text-align: center; padding: 4px 0; border: 1px solid var(--line); border-radius: 3px; color: var(--muted); }
.step.on { border-color: var(--ink); color: var(--ink); font-weight: 600; }
.step.done { border-color: var(--muted); color: var(--text); }
.drop { position: relative; border: 1px dashed var(--faint); border-radius: var(--radius-card); padding: 18px 12px; text-align: center; background: var(--card); }
/* 选文件：透明原生 input 铺满虚线框 —— 点框内任意处都直接开系统选择器（不再用 JS .click()） */
.file-cover {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: 0;
  opacity: 0;
  font-size: 0;
  cursor: pointer;
}
.file-cover:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-card); }
/* 已选文件后的「换一本」：同样的原生覆盖 input */
.re-pick { position: relative; display: inline-flex; align-items: center; min-height: 44px; }
.file-cover-sm {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: 0;
  opacity: 0;
  font-size: 0;
  cursor: pointer;
}
.drop-big { font-size: 15px; font-weight: 600; color: var(--ink); }
.drop-sub { font-size: 12px; color: var(--muted); margin: 4px 0 10px; }
.frow { display: flex; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 12px; padding: 8px; margin-top: 10px; font-size: 13px; }
.fname { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.link { border: none; background: none; padding: 0; color: var(--muted); text-decoration: underline; font: inherit; cursor: pointer; }
.checks { margin-top: 12px; }
.check-row { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; padding: 5px 0; border-bottom: 1px solid var(--line); color: var(--muted); }
.check-row span:last-child { color: var(--text); }
.stage-list { margin-top: 12px; }
.stage-row { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 7px 0; border-bottom: 1px solid var(--line); }
.mark { width: 11px; height: 11px; border: 1px solid var(--muted); flex: 0 0 auto; }
.mark.done { background: var(--ink); border-color: var(--ink); }
.mark.cur { border-width: 2px; border-color: var(--ink); }
.stage-s { margin-left: auto; font-size: 12px; color: var(--muted); }
.pct { display: flex; justify-content: space-between; }
.wide { display: flex; width: 100%; margin-top: 10px; }
.cent { text-align: center; }
.done-art, .fail-art { width: 56px; height: 56px; margin: 10px auto 14px; border: 1px solid var(--line); border-radius: 3px; font-size: 28px; line-height: 54px; color: var(--ink); }
.fail-art { color: var(--danger); }
.cent .outcome-title { font-size: 15px; }
</style>
