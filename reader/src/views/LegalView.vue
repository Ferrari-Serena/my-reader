<template>
  <div class="legal-view">
    <button v-if="view !== 'home'" class="back" type="button" @click="view = 'home'">← 法律与帮助</button>

    <!-- A · 三入口 -->
    <template v-if="view === 'home'">
      <p class="lead">用户协议、隐私说明与侵权投诉入口集中在本页。</p>

      <button class="entry" type="button" @click="openDoc('terms')">
        <span class="ic" aria-hidden="true"></span>
        <span class="main"><span class="t">用户协议</span><span class="s">使用本产品前请阅读</span></span>
        <span class="arrow">›</span>
      </button>

      <button class="entry" type="button" @click="openDoc('privacy')">
        <span class="ic" aria-hidden="true"></span>
        <span class="main"><span class="t">隐私说明</span><span class="s">我们收集什么、为什么、留多久</span></span>
        <span class="arrow">›</span>
      </button>

      <button class="entry" type="button" @click="openComplaint">
        <span class="ic" aria-hidden="true"></span>
        <span class="main"><span class="t">侵权投诉</span><span class="s">权利人提交投诉与处理进度</span></span>
        <span class="arrow">›</span>
      </button>

      <p class="note">用户协议、隐私说明与侵权投诉规则见本页；投诉提交需联网。</p>
      <p class="ver">
        版本与生效日期：{{ LEGAL_VERSION }} · {{ LEGAL_EFFECTIVE_DATE }}<br>
        投诉处理时限：3 个工作日回执 · 5 个工作日审查 · 1 个工作日处理 · 15 日反通知等待期
      </p>
    </template>

    <!-- B · 协议／隐私正文 -->
    <template v-else-if="view === 'doc'">
      <div class="segs">
        <button type="button" :class="['seg', { on: doc === 'terms' }]" @click="doc = 'terms'">用户协议</button>
        <button type="button" :class="['seg', { on: doc === 'privacy' }]" @click="doc = 'privacy'">隐私说明</button>
      </div>
      <p class="draft">生效版 {{ LEGAL_VERSION }} · {{ LEGAL_EFFECTIVE_DATE }}</p>
      <h2 class="dh2">{{ doc === 'terms' ? '用户协议' : '隐私说明' }}</h2>
      <p class="meta2">版本 {{ LEGAL_VERSION }} · 生效日期 {{ LEGAL_EFFECTIVE_DATE }}</p>
      <template v-for="sec in docSections" :key="sec.title">
        <h3 class="doch3">{{ sec.title }}</h3>
        <p v-for="(para, i) in sec.paras" :key="i" class="docp">{{ para }}</p>
      </template>
    </template>

    <!-- C · 侵权投诉表单（《民法典》1195 条有效通知：真实身份信息＋初步证据，缺一不可） -->
    <template v-else-if="view === 'complaint'">
      <p class="lead">请完整填写带 * 的信息；材料不齐可能不构成有效通知。</p>

      <label class="fl2" for="cp-name">投诉人姓名/名称 *</label>
      <input id="cp-name" v-model.trim="complainant" class="fld" autocomplete="name" />

      <label class="fl2" for="cp-contact">联系方式（邮箱）*</label>
      <input id="cp-contact" v-model.trim="contact" class="fld" type="email" inputmode="email" autocomplete="email" placeholder="用于接收回执与审查结果" />

      <label class="fl2" for="cp-idtype">身份证明类型 *</label>
      <select id="cp-idtype" v-model="idType" class="fld">
        <option value="" disabled>请选择</option>
        <option v-for="t in ID_TYPES" :key="t" :value="t">{{ t }}</option>
      </select>

      <label class="fl2" for="cp-work">被投诉作品名称 *</label>
      <input id="cp-work" v-model.trim="workName" class="fld" />

      <label class="fl2" for="cp-location">侵权定位 *</label>
      <input id="cp-location" v-model.trim="location" class="fld" placeholder="上传书名 + 章节号，或截图说明" />

      <label class="fl2" for="cp-cat">侵权类型 *</label>
      <select id="cp-cat" v-model="category" class="fld">
        <option value="" disabled>请选择</option>
        <option v-for="c in COMPLAINT_CATEGORIES" :key="c" :value="c">{{ c }}</option>
      </select>

      <label class="fl2" for="cp-evidence">初步证据 *</label>
      <textarea id="cp-evidence" v-model.trim="evidence" class="fld area sm" placeholder="权利证明：ISBN／版权页／授权链截图说明，至少 1 项"></textarea>

      <label class="fl2" for="cp-detail">具体情况说明{{ category === OTHER_CATEGORY ? ' *' : '' }}</label>
      <textarea id="cp-detail" v-model="description" class="fld area" placeholder="可补充侵权情况；选择「其他（需说明）」时必填"></textarea>

      <label class="cbox">
        <input v-model="agreed" type="checkbox" />
        <span>{{ TRUTH_STATEMENT }}</span>
      </label>

      <p v-if="error" class="err">{{ error }}</p>
      <button class="btn p" type="button" :disabled="busy" @click="submit">{{ busy ? '提交中…' : '提交投诉' }}</button>
      <p class="sub2">提交后生成回执；受理与后续处置按《民法典》第 1195／1196 条流程处理。</p>
    </template>

    <!-- D · 回执 -->
    <template v-else>
      <div class="cent">
        <div class="okart" aria-hidden="true">✓</div>
        <h2 class="dh2">投诉已提交</h2>
        <p class="meta2">
          <template v-if="receipt">回执编号：{{ receipt }}<br>请保留回执号，便于后续查询</template>
          <template v-else>已提交，但回执编号暂未取得；可稍后在「反馈」里查看记录。</template>
        </p>
        <button class="btn" type="button" @click="view = 'home'">返回法律与帮助</button>
        <p class="sub2">{{ RECEIPT_TEXT }}</p>
        <p class="sub2">回执回复时限：收到后 3 个工作日内邮件确认已收到。</p>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import { submitFeedback, ensureAnonKey, fetchMyFeedback, buildContext } from '../utils/feedback.js'
import {
  COMPLAINT_CATEGORIES, OTHER_CATEGORY, ID_TYPES, TRUTH_STATEMENT, RECEIPT_TEXT,
  composeComplaintMessage, complaintProblem, receiptNumber, receiptFromItems,
} from '../utils/legalView.js'
import { LEGAL_VERSION, LEGAL_EFFECTIVE_DATE, TERMS_SECTIONS, PRIVACY_SECTIONS } from '../utils/legalDocs.js'

const view = ref('home') // home | doc | complaint | receipt
const doc = ref('terms')
const complainant = ref('')
const contact = ref('')
const idType = ref('')
const workName = ref('')
const location = ref('')
const category = ref('')
const evidence = ref('')
const description = ref('')
const agreed = ref(false)
const busy = ref(false)
const error = ref('')
const receipt = ref('')
const docSections = computed(() => (doc.value === 'terms' ? TERMS_SECTIONS : PRIVACY_SECTIONS))

function openDoc(kind) {
  doc.value = kind
  view.value = 'doc'
}

function openComplaint() {
  error.value = ''
  view.value = 'complaint'
}

async function submit() {
  error.value = ''
  const p = complaintProblem({
    complainant: complainant.value,
    contact: contact.value,
    idType: idType.value,
    workName: workName.value,
    location: location.value,
    category: category.value,
    evidence: evidence.value,
    description: description.value,
    agreed: agreed.value,
  })
  if (p) { error.value = p; return }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    error.value = '离线不可提交，请联网后重试。'
    return
  }

  busy.value = true
  try {
    const key = ensureAnonKey()
    const r = await submitFeedback({
      category: 'other',
      message: composeComplaintMessage({
        complainant: complainant.value,
        contact: contact.value,
        idType: idType.value,
        workName: workName.value,
        location: location.value,
        category: category.value,
        evidence: evidence.value,
        description: description.value,
      }),
      contact: contact.value,
      key,
      context: buildContext({ route: '/legal' }),
    })
    if (!r.ok) {
      error.value = r.reason === 'bad-draft'
        ? '内容未通过校验，请检查后再试。'
        : (r.status === 429 ? '提交太频繁，请稍后再试。' : '提交失败，请稍后再试。')
      return
    }
    let id = 0
    try {
      const mine = await fetchMyFeedback({ key })
      id = receiptFromItems(mine.items)
    } catch { /* 取不到回执号也不谎报 */ }
    receipt.value = receiptNumber(id, Date.now())
    complainant.value = ''
    contact.value = ''
    idType.value = ''
    workName.value = ''
    location.value = ''
    category.value = ''
    evidence.value = ''
    description.value = ''
    agreed.value = false
    view.value = 'receipt'
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.legal-view {
  max-width: 390px;
  margin: 0 auto;
  padding: 12px 14px 32px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
}
.back {
  padding: 0;
  margin: 0 0 10px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.lead { margin: 2px 0 12px; font-size: 12px; color: var(--muted); }

.entry {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 56px;
  margin-bottom: 2px;
  padding: 8px 10px;
  border: 0;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
  text-align: left;
  font: inherit;
  color: var(--text);
  cursor: pointer;
}
.ic {
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  border: 1px solid var(--faint);
  border-radius: 2px;
  background: var(--surface);
}
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.main .t { font-size: 12px; color: var(--ink); font-weight: 600; }
.main .s { font-size: 12px; color: var(--muted); }
.arrow { font-size: 16px; color: var(--muted); }

.note {
  margin: 14px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 3px;
  font-size: 12px;
  color: var(--muted);
}
.ver { margin: 10px 0 0; font-size: 12px; color: var(--muted); line-height: 1.7; }

.segs { display: flex; border: 1px solid var(--text); border-radius: 3px; overflow: hidden; }
.seg {
  flex: 1;
  min-height: 40px;
  border: 0;
  border-right: 1px solid var(--text);
  background: var(--bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.seg:last-child { border-right: 0; }
.seg.on { background: var(--ink); color: var(--bg); }
.draft {
  margin: 12px 0 6px;
  display: inline-block;
  padding: 2px 8px;
  border: 1px solid var(--faint);
  border-radius: 3px;
  font-size: 12px;
  color: var(--text);
  background: var(--surface);
}
.dh2 { margin: 4px 0 2px; font-family: var(--font-display); font-size: 22px; line-height: 28px; color: var(--ink); font-weight: 600; }
.meta2 { margin: 0 0 12px; font-size: 12px; color: var(--muted); line-height: 1.7; }
.doch3 { margin: 14px 0 4px; font-size: 13px; color: var(--ink); font-weight: 600; }
.docp { margin: 0 0 8px; font-size: 12px; color: var(--text); line-height: 1.75; }
.pline { height: 10px; background: var(--line); border-radius: 2px; margin-bottom: 8px; }
.pline.m { width: 92%; }
.pline.s { width: 68%; }
.sub2 { margin: 10px 0 0; font-size: 12px; color: var(--muted); line-height: 1.7; }

.fl2 { display: block; margin: 12px 0 5px; font-size: 12px; color: var(--ink); font-weight: 600; }
.fld {
  width: 100%;
  box-sizing: border-box;
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  background: var(--bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.fld:disabled { background: var(--surface); color: var(--muted); }
.area { min-height: 96px; padding: 10px; line-height: 1.6; resize: vertical; }
.area.sm { min-height: 68px; }
.cbox { display: flex; gap: 8px; margin: 12px 0 0; font-size: 12px; color: var(--text); line-height: 1.6; }
.cbox input { width: 16px; height: 16px; margin-top: 1px; accent-color: var(--ink); }
.err { margin: 10px 0 0; font-size: 12px; color: var(--danger); font-weight: 600; }

.btn {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  margin-top: 12px;
  border: 1px solid var(--faint);
  border-radius: var(--radius-btn);
  background: var(--bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.btn.p { background: var(--accent); border-color: var(--accent); color: var(--accent-text); box-shadow: var(--btn-shadow); }
.btn:disabled { opacity: 0.55; }

.cent { text-align: center; padding-top: 10px; }
.okart {
  width: 48px;
  height: 48px;
  margin: 16px auto 12px;
  border: 1px solid var(--ink);
  border-radius: 3px;
  font-size: 24px;
  line-height: 46px;
  color: var(--ink);
}
</style>
