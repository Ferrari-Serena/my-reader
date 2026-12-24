<template>
  <div class="register-view">
    <div v-if="!online" class="banner">
      当前离线：可以先读本机书，联网后再注册。
      <router-link to="/books">去书架</router-link>
    </div>
    <div v-else-if="auth.authUnknown.value" class="banner">
      账号服务暂时不可用：可以先读本机书，稍后再试。
      <router-link to="/books">去书架</router-link>
    </div>

    <h2 class="brand">my-reader</h2>
    <h1 class="mode-title">{{ heading }}</h1>
    <p class="lead">{{ subheading }}</p>

    <form novalidate @submit.prevent="submit">
      <label class="label" for="reg-email">邮箱</label>
      <input
        id="reg-email" v-model.trim="email" class="input" type="email"
        inputmode="email" autocapitalize="off" autocomplete="email"
        placeholder="you@example.com" :disabled="auth.busy.value"
      />

      <template v-if="mode === 'signup'">
        <label class="label" for="reg-invite">邀请码</label>
        <input
          id="reg-invite" v-model.trim="inviteCode" class="input" maxlength="8"
          autocapitalize="characters" autocomplete="off"
          placeholder="8 位邀请码" :disabled="auth.busy.value"
        />
      </template>

      <template v-if="mode !== 'reset'">
        <label class="label" for="reg-pw">密码</label>
        <div class="pw-row">
          <input
            id="reg-pw" v-model="password" class="input" :type="showPw ? 'text' : 'password'"
            :autocomplete="mode === 'signup' ? 'new-password' : 'current-password'"
            :placeholder="mode === 'signup' ? '至少 8 个字符' : ''"
            :disabled="auth.busy.value"
          />
          <button class="eye" type="button" @click="showPw = !showPw">
            {{ showPw ? '隐藏' : '显示' }}
          </button>
        </div>

        <div v-if="mode === 'signup'" class="meter" aria-hidden="true">
          <span class="bar" :class="{ on: strength >= 1 }"></span>
          <span class="bar" :class="{ on: strength >= 2 }"></span>
          <span class="bar" :class="{ on: strength >= 3 }"></span>
          <span class="meter-label">{{ strengthLabel }}</span>
        </div>
      </template>

      <p v-if="error || auth.error.value" class="error">{{ error || auth.error.value }}</p>
      <p v-if="auth.notice.value" class="notice">{{ auth.notice.value }}</p>

      <label v-if="mode === 'signup'" class="agree">
        <input v-model="agree" type="checkbox" />
        <span>
          我已阅读并同意
          <router-link to="/legal">用户协议</router-link>
          与
          <router-link to="/legal">隐私说明</router-link>
        </span>
      </label>

      <button class="btn" type="submit" :disabled="auth.busy.value || !canSubmit">
        {{ busyLabel }}
      </button>
    </form>

    <p class="switch">
      <template v-if="mode === 'signin'">
        还没有账号？
        <button class="link" type="button" @click="setMode('signup')">注册</button>
        ·
        <button class="link" type="button" @click="setMode('reset')">忘记密码？</button>
      </template>
      <template v-else>
        <button class="link" type="button" @click="setMode('signin')">← 返回登录</button>
      </template>
    </p>

    <p class="foot">注册后可在多台设备间同步生词、笔记和进度；离线也可以先读本机书。</p>
    <p class="foot">未满 14 周岁用户需在成人监护下使用。</p>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useAuth } from '../composables/useAuth.js'
import { emailProblem, passwordProblem, inviteCodeProblem } from '../utils/authForm.js'
import { passwordStrength, commonPasswordProblem, sameAsEmailProblem } from '../utils/authPolicy.js'
import { markAuthSeen } from '../utils/authGate.js'

const router = useRouter()
const route = useRoute()
const auth = useAuth()

// 默认模式来自 query（产品方案 v1 §2.2-4）：mode=signup|signin|reset；无参数或非法值一律 signup
const MODES = ['signup', 'signin', 'reset']
function modeFromQuery() {
  const raw = String(route.query.mode || '')
  return MODES.includes(raw) ? raw : 'signup'
}
const mode = ref(modeFromQuery())
watch(() => route.query.mode, () => {
  const next = modeFromQuery()
  if (next !== mode.value) setMode(next)
})
const email = ref('')
const password = ref('')
const inviteCode = ref('')
const agree = ref(false)
const showPw = ref(false)
const error = ref('')
const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine !== false)

const nextPath = computed(() => {
  const raw = String(route.query.next || '')
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/register')) return '/books'
  return raw
})

const strength = computed(() => passwordStrength(password.value))
const strengthLabel = computed(() => {
  if (strength.value >= 3) return '强'
  if (strength.value === 2) return '中'
  if (strength.value === 1) return '弱'
  return '至少 8 位'
})

const heading = computed(() => {
  if (mode.value === 'signup') return '注册'
  if (mode.value === 'reset') return '重置密码'
  return '登录'
})
const subheading = computed(() => {
  if (mode.value === 'signup') return '我们会发一封验证邮件到你的邮箱。'
  if (mode.value === 'reset') return '我们会发一封重置密码的邮件，链接 1 小时内有效。'
  return '登录后可跨设备同步书架、生词、笔记和进度。'
})
const busyLabel = computed(() => {
  if (auth.busy.value) return '处理中…'
  if (mode.value === 'signup') return '注册'
  if (mode.value === 'reset') return '发送重置链接'
  return '登录'
})
const canSubmit = computed(() => {
  if (!email.value) return false
  if (mode.value === 'reset') return true
  if (!password.value) return false
  if (mode.value === 'signup' && !agree.value) return false
  if (mode.value === 'signup' && inviteCodeProblem(inviteCode.value) !== null) return false
  return true
})

function setMode(next) {
  mode.value = next
  error.value = ''
  password.value = ''
  inviteCode.value = ''
  auth.clearMessages()
}

function onOnline() { online.value = navigator.onLine !== false }

async function submit() {
  error.value = ''
  auth.clearMessages()

  const ep = emailProblem(email.value)
  if (ep) { error.value = ep; return }

  if (mode.value === 'reset') {
    const r = await auth.sendReset(email.value)
    if (!r.ok && auth.error.value) error.value = auth.error.value
    return
  }

  const pp = passwordProblem(password.value)
  if (pp) { error.value = pp; return }

  if (mode.value === 'signup') {
    const cp = commonPasswordProblem(password.value) || sameAsEmailProblem(email.value, password.value)
    if (cp) { error.value = cp; return }

    const ip = inviteCodeProblem(inviteCode.value)
    if (ip) { error.value = ip; return }

    const created = await auth.signUp(email.value, password.value, inviteCode.value)
    if (!created.ok) { error.value = auth.error.value || '创建失败，请稍后再试。'; return }

    const signed = await auth.signIn(email.value, password.value)
    if (signed.ok) { markAuthSeen(); router.replace(nextPath.value); return }
    setMode('signin')
    error.value = '账号已创建，请登录。'
    return
  }

  const signed = await auth.signIn(email.value, password.value)
  if (signed.ok) { markAuthSeen(); router.replace(nextPath.value); return }
  if (auth.error.value) error.value = auth.error.value
}

onMounted(() => {
  auth.loadMe()
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline)
  if (typeof window !== 'undefined') window.addEventListener('offline', onOnline)
})
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
  if (typeof window !== 'undefined') window.removeEventListener('offline', onOnline)
})
</script>

<style scoped>
.register-view {
  max-width: 390px;
  margin: 0 auto;
  padding: 18px 18px 32px;
  background: var(--bg);
  color: var(--text);
  min-height: 100%;
  font-size: 13px;
  line-height: 1.6;
}
.banner {
  border: 1px solid var(--faint);
  background: var(--surface);
  border-radius: 12px;
  padding: 8px 10px;
  font-size: 12px;
  margin-bottom: 14px;
}
.banner a { color: var(--text); text-decoration: underline; }
.brand { font-family: var(--font-display); font-size: 28px; line-height: 34px; color: var(--ink); font-weight: 600; margin: 8px 0 4px; }
.mode-title { font-family: var(--font-display); font-size: 20px; line-height: 26px; color: var(--ink); font-weight: 600; margin: 4px 0 2px; }
.lead { font-size: 12px; color: var(--muted); margin-bottom: 8px; }
.label { display: block; font-size: 12px; color: var(--ink); font-weight: 600; margin: 14px 0 6px; }
.input {
  width: 100%;
  min-height: 44px;
  border: 1px solid var(--faint);
  border-radius: 12px;
  padding: 0 12px;
  font-size: 13px;
  color: var(--text);
  background: var(--bg);
}
.input:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.input::placeholder { color: var(--muted); opacity: 1; }
.pw-row { display: flex; gap: 8px; align-items: stretch; }
.pw-row .input { flex: 1; }
.eye {
  min-width: 52px;
  border: 1px solid var(--faint);
  background: var(--bg);
  color: var(--text);
  border-radius: var(--radius-btn);
  font-size: 12px;
}
.meter { display: flex; align-items: center; gap: 4px; margin-top: 6px; }
.bar { height: 6px; flex: 1; border: 1px solid var(--faint); background: var(--bg); }
.bar.on { background: var(--text); }
.meter-label { font-size: 12px; color: var(--text); min-width: 56px; text-align: right; }
.error { color: var(--danger); font-weight: 600; font-size: 12px; margin-top: 10px; }
.notice { color: var(--text); font-size: 12px; margin-top: 10px; }
.agree {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 0 6px;
  min-height: 44px;
  font-size: 12px;
  color: var(--text);
}
.agree input { width: 18px; height: 18px; padding: 13px; box-sizing: content-box; margin: 0; accent-color: var(--ink); }
.agree a { color: var(--text); text-decoration: underline; }
.btn {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  margin-top: 16px;
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-text);
  border-radius: var(--radius-btn);
  box-shadow: var(--btn-shadow);
  font-weight: 600;
  font-size: 13px;
}
.btn:disabled { background: var(--faint); border-color: var(--faint); }
.switch { margin-top: 12px; font-size: 12px; color: var(--muted); text-align: center; }
.link {
  border: 0;
  background: transparent;
  color: var(--text);
  text-decoration: underline;
  font-size: 12px;
  padding: 0 2px;
}
.foot { margin-top: 24px; font-size: 12px; color: var(--muted); text-align: center; }
@media (prefers-color-scheme: dark) {
  .error { color: var(--danger); }
}
</style>
