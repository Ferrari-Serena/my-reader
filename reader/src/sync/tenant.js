/**
 * 「登录 ↔ 数据」的租户键对账（第 3 步）＋ 账号分区切换（2026-12-27 · §8.11）。
 *
 * **纯编排层**：自己不碰词表/记录表，只把 useAuth 的「认领」、useSync 的「拉推」与
 * namespace 的「切分区」按正确顺序串起来。
 *
 * Ferrari 2026-10-04 裁的三条（账号分区后仍然成立，但只作用于**游客区**）：
 *   ① 登录时**自动**认领本机游客码（不弹窗问）；
 *   ② 认领后旧码立刻作废 —— 服务端做法是**改名**（见 worker/src/authapi.js 的 handleClaim）：
 *      给账号铸一个新主码，把旧码底下的行整体搬到新主码下，旧码的哨兵行随之消失 → 旧码从此 404；
 *   ③ 账号早就认领过时（换新设备登录），本机原游客码在服务端**原样不动**（当人工回退的备份），
 *      本机只是「接管」账号主码。
 *
 * 2026-12-27 裁 A/A（账号隔离 · 方案台账 §8.11）：
 *   · 本机用户数据按账号分区（`u.<syncCode>`）存，未登录＝游客区（''，旧键无前缀）；
 *   · **adopt（账号已有主码）**：切到 `u.<主码>`；**游客区数据不并入** —— 上一账号的数据在
 *     它自己的 `u.<旧码>` 里，同机换账号看不到、也不会被「本机有、账号没有」补发；
 *   · **claim（账号还没有主码）**：仍按老规矩① —— 把游客区数据搬进新账号分区并整表标脏推上去；
 *   · 登出/401 由 App.vue 调 `leaveAccountNamespace()` 切回游客区。
 */

import { useSync } from '../composables/useSync.js'
import {
  currentNs, nsOfCode, normalizeSyncCode, setNamespace, moveNamespaceData
} from '../storage/namespace.js'

/**
 * 纯判据：这次对账该做什么。不碰网络/存储，所以能被自检直接钉住。
 *   'claim' —— 账号还没有主码 → 把本机码交给服务端去认领（顺带把账号的码定下来）
 *   'adopt' —— 账号已有主码，且与本机不同 → 本机改用账号的码
 *   'none'  —— 已经是同一个码 → 什么都不做
 */
export function tenantAction({ accountCode, localCode }) {
  if (!accountCode) return 'claim'
  if (accountCode === localCode) return 'none'
  return 'adopt'
}

let _running = false // 并发去重：user 可能在一场会话里被判「出现」多次

/**
 * 对账一次。幂等、失败静默 —— 对不上不该影响读书（与 useSync / useAuth 同姿态）。
 * 返回这次做了什么（给自检 / 调用方看）；没登录回 null。
 */
export async function reconcileTenant(auth) {
  const user = auth && auth.user && auth.user.value
  if (!user) return null
  if (_running) return { action: 'busy' }

  const sync = useSync()
  const accountCode = normalizeSyncCode(user.syncCode)
  const local = sync.code.value

  // 第 16 步块 3（D14-a）：租户键一对齐就把**书**也对一遍 —— 账号里的拉到本机、本机还没上云的
  // 补登记。后台、不 await、失败静默（书体同步是附加动作，不该卡住登录这一步）。
  const kickBooks = () => {
    import('./bookSync.js').then((m) => m.reconcileBooksInBackground()).catch(() => {})
  }

  if (accountCode) {
    const target = nsOfCode(accountCode)
    if (currentNs() === target) {
      // 已在本账号分区：/me 已确认归属 → 放行同步；缓存码缺失/不一致时只补绑（**不**整表标脏）
      const codePresent = sync.code.value === accountCode
      sync.confirmAccount(accountCode, { autoPull: codePresent })
      if (!codePresent) await sync.attachCode(accountCode)
      kickBooks()
      return { action: 'none', code: accountCode }
    }
    _running = true
    try {
      setNamespace(target) // 切到账号自己的分区（游客区/上一账号的数据都不在这里）
      const codePresent = sync.code.value === accountCode
      sync.confirmAccount(accountCode, { autoPull: codePresent })
      if (!codePresent) await sync.attachCode(accountCode)
      kickBooks()
      return { action: 'adopt', code: accountCode }
    } finally {
      _running = false
    }
  }

  // 账号还没有主码：老规矩① —— 认领游客区（把本机码交上去；成功后游客区数据并入新账号分区）
  _running = true
  try {
    const r = await auth.claim(local)
    const code = r && r.ok && r.data ? normalizeSyncCode(r.data.code) : ''
    if (!code) return { action: 'claim', ok: false }
    if (currentNs() === '') moveNamespaceData('', nsOfCode(code))
    setNamespace(nsOfCode(code))
    sync.confirmAccount(code, { autoPull: false }) // adoptCode 自己会先拉后推
    await sync.adoptCode(code)
    // 真认领才提一句；换新设备登录（只是接管）不提，免得每次开账号页都弹一句
    if (r.data.claimed) {
      auth.noteClaim('Your words and progress on this device are now part of this account.')
    }
    kickBooks()
    return { action: 'claim', code, claimed: !!r.data.claimed }
  } finally {
    _running = false
  }
}

/**
 * 登出 / 401：切回游客区（§8.11）。在线确认未登录才调；离线 `/me` 失败不算登出。
 * @returns {boolean} 是否真的切了分区
 */
export function leaveAccountNamespace() {
  if (currentNs() === '') return false
  return setNamespace('')
}
