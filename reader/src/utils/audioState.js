/**
 * 阅读器 v2 P2′（方案台账 §8.5.3）—— 播放器状态不变量纯逻辑。
 *
 * AudioPlayer.vue 只做 DOM／<audio> 接线；四条不变量收口在这里，Node 单测直接断言：
 *   ① loading 不置 playing：timeupdate 只从 idle 自愈（`nextStateOnTimeUpdate`）；
 *   ② 0 秒不存盘：定时自动存盘要求 playing 且 currentTime > 0（`shouldAutoSave`）；
 *   ③ stopAll 先取 wasPlaying：`isElementPlaying` 快照（stopBrowserTTS 会把 state 改 idle）；
 *   ④ ended 写 0：`ENDED_POSITION_SEC`（不是删键 —— 同步层要看到「回到开头」）。
 *
 * 本文件是纯函数（不碰 DOM / 音频元素），主包内可静默引用。
 */

/** 定时自动存盘间隔（timeupdate 里节流用，不是 rAF 时钟） */
export const AUTO_SAVE_INTERVAL_MS = 3000
/** 恢复续播的章尾保护：快到结尾（差 < 3 秒）不恢复，避免一点开就结束 */
export const RESUME_TAIL_GUARD_SEC = 3
/** 听完写回的位置（0 秒），不删键 */
export const ENDED_POSITION_SEC = 0

/** 元素此刻是不是「真的在播」（stopAll 在 stopBrowserTTS 之前取快照用） */
export function isElementPlaying({ hasSrc, paused, ended } = {}) {
  return !!(hasSrc && !paused && !ended)
}

/**
 * timeupdate 自愈后的状态。
 * 只有 idle 才允许自愈成 playing；loading 中绝不抢跑（loading 时 play().then 还没落定位，
 * 提前置 playing 会让 3 秒自动存盘把 0 秒写回 localStorage，覆盖暂停位置）。
 */
export function nextStateOnTimeUpdate({ state, hasSrc, paused, ended, source } = {}) {
  if (state !== 'idle') return state
  if (!hasSrc || paused || ended) return state
  if (source === 'Browser TTS') return state
  return 'playing'
}

/** timeupdate 定时自动存盘：只在 playing 且 currentTime > 0 且距上次存盘超过间隔时 */
export function shouldAutoSave({ state, currentTime, now, lastSavedAt, intervalMs = AUTO_SAVE_INTERVAL_MS } = {}) {
  if (state !== 'playing') return false
  if (!(Number(currentTime) > 0)) return false
  if (!Number.isFinite(now) || !Number.isFinite(lastSavedAt)) return false
  return now - lastSavedAt > intervalMs
}

/**
 * stopAll 是否该把进度写回。
 * 调用方必须**先**用 `isElementPlaying` 取 `wasPlaying` 快照，再调 stopBrowserTTS() ——
 * 后者会把 state 从 playing 改成 idle；保存条件要认快照。
 */
export function shouldPersistOnStop({ hasSrc, ended, currentTime, state, wasPlaying } = {}) {
  return !!(hasSrc && !ended && Number(currentTime) > 0 && (state === 'playing' || wasPlaying))
}

/** 外部（系统/蓝牙）暂停事件是否该存盘（旧 stopAll 晚到的 pause 已在调用方按 !paused 挡掉） */
export function shouldPersistOnPause({ hasSrc, paused, currentTime, hasIdentity } = {}) {
  return !!(hasSrc && paused && Number(currentTime) > 0 && hasIdentity)
}

/** 页面隐藏时是否该存盘（正在播且进度 > 0） */
export function shouldPersistOnHidden({ hasSrc, paused, ended, currentTime, hasIdentity } = {}) {
  return !!(hasSrc && !paused && !ended && Number(currentTime) > 0 && hasIdentity)
}

/** 续播／点段落定位的目标是否值得 seek（> 0 且离章尾至少 RESUME_TAIL_GUARD_SEC） */
export function isValidSeekTarget(target, duration) {
  if (!(Number(target) > 0)) return false
  const dur = Number.isFinite(duration) ? duration : Infinity
  return target < dur - RESUME_TAIL_GUARD_SEC
}
