/**
 * 分页阅读（阅读器 v2 P3 · 方案台账 §8.5.5）—— 纯逻辑：常量 ＋ 纯函数（Node 可直接断言）。
 *
 * DOM 接线（CSS multicol 量列、resize/fonts 重排、指针手势、锚点恢复）在
 * `composables/usePagination.js`；本文件不碰 DOM / Vue。
 *
 * 阈值 / 动画定稿：2026-12-27 手机原型（pagination-prototype.html）真机反馈
 * → 滑动阈值 40px、动画 180ms（手感可、无误触查词或误翻页）。
 */

/** 滑动翻页阈值（px）：|dx| ≥ 它（或快速轻扫）→ 松手翻页 */
export const PAGE_SWIPE_THRESHOLD_PX = 40
/** 翻页 / 回弹动画时长（ms） */
export const PAGE_ANIM_MS = 180
/** 超过这个位移才算「拖动」（点按 / 长按不算） */
export const PAGE_DRAG_START_PX = 8
/** 滑动结束后的 click 吞掉窗口（防误触查词） */
export const PAGE_CLICK_SUPPRESS_MS = 400
/** 触摸长按进入选字（不翻页）的判定时长 */
export const PAGE_LONG_PRESS_MS = 420
/** 窗口 / 停靠区尺寸变化后的重排防抖 */
export const PAGE_RESIZE_DEBOUNCE_MS = 150
/** 快速轻扫：位移下限（px）与速度下限（px/ms） */
export const PAGE_FAST_SWIPE_PX = 16
export const PAGE_FAST_SWIPE_V = 0.35
/** 拖动跟手上限：最多露出 ±0.6 页 */
export const PAGE_DRAG_MAX_RATIO = 0.6

/** 页码夹在 [0, pages-1]；pages 至少 1 */
export function clampPage(page, pages) {
  const n = Math.max(1, Math.trunc(Number(pages) || 1))
  const p = Math.trunc(Number(page) || 0)
  if (!Number.isFinite(p) || p < 0) return 0
  return p > n - 1 ? n - 1 : p
}

/**
 * 滑动松手 → 翻页方向：+1 下一页（向左滑）/ -1 上一页（向右滑）/ 0 回弹。
 * 过阈值 或 快速轻扫（|dx|>16px 且 |vx|>0.35px/ms）都翻；方向按 dx 符号。
 */
export function swipeTurnDelta({ dx = 0, dtMs = 0, thresholdPx = PAGE_SWIPE_THRESHOLD_PX } = {}) {
  const x = Number(dx) || 0
  if (!Number.isFinite(x) || x === 0) return 0
  const dt = Math.max(1, Number(dtMs) || 1)
  const v = x / dt
  const th = Math.max(1, Number(thresholdPx) || PAGE_SWIPE_THRESHOLD_PX)
  const fast = Math.abs(x) > PAGE_FAST_SWIPE_PX && Math.abs(v) > PAGE_FAST_SWIPE_V
  if (x <= -th || (fast && x < 0)) return 1
  if (x >= th || (fast && x > 0)) return -1
  return 0
}

/** 拖动跟手位移：夹在 ±(pageW × 0.6)，防止一拖露出多页 */
export function clampDragOffset(dx, pageW) {
  const w = Math.max(1, Number(pageW) || 1)
  const max = w * PAGE_DRAG_MAX_RATIO
  const d = Number(dx) || 0
  if (!Number.isFinite(d)) return 0
  return d > max ? max : d < -max ? -max : d
}

/** 相对 flow 原点的左偏移 → 列（页）号：0 页偏移 0；1 页从 pageW 开始 */
export function columnOfOffset(offset, pageW) {
  const w = Math.max(1, Number(pageW) || 1)
  const off = Number(offset) || 0
  if (!Number.isFinite(off) || off <= 0) return 0
  return Math.floor(off / w)
}

/** 某个元素（锚点 / 当前句 / 段落）所在页：用 rect.left 与 flow rect.left 之差算列 */
export function pageOfAnchorRect(anchorLeft, flowLeft, pageW) {
  const a = Number(anchorLeft) || 0
  const f = Number(flowLeft) || 0
  return columnOfOffset(a - f, pageW)
}

/** 总页数：scrollWidth ÷ 页宽 与 末尾元素右边界 ÷ 页宽 取大（不同内核 scrollWidth 口径不一） */
export function totalPagesOf({ scrollWidth = 0, lastRightOffset = 0, pageW = 0 } = {}) {
  const w = Math.max(1, Number(pageW) || 1)
  const a = Math.ceil((Number(scrollWidth) || 0) / w)
  const b = Math.ceil((Number(lastRightOffset) || 0) / w)
  return Math.max(1, a, b)
}

/**
 * 当前页第一个「可见」段落下标（阅读位置保存用）。
 * @param {{top:number,bottom:number}[]} rects 按段落顺序的 getBoundingClientRect
 * @param {number} clipTop 页夹上边
 * @param {number} clipBottom 页夹下边
 * @returns {number} 第一个与页可见区相交的段落下标；全都不可见 → 最后一个段落下标（无段落 → 0）
 */
export function firstVisibleParagraphIndex(rects, clipTop, clipBottom) {
  const list = Array.isArray(rects) ? rects : []
  if (!list.length) return 0
  const top = Number(clipTop) || 0
  const bottom = Number(clipBottom) || 0
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r) continue
    if (Number(r.bottom) > top + 1 && Number(r.top) < bottom - 1) return i
  }
  // 全都在页上方（例如空页 / 页码越界）→ 最后一个段落
  return Math.max(0, list.length - 1)
}

/** 翻页后的页码文本：`3 / 12`（页码 1-based） */
export function pageLabelText(page, pages) {
  const n = Math.max(1, Math.trunc(Number(pages) || 1))
  const p = clampPage(page, n) + 1
  return `${p} / ${n}`
}

/**
 * token 下标（text.split(/(\s+)/) 的 wi —— 与 .word 的 data-idx 同口径）→ 该 token 在原文的字符偏移。
 * 阅读位置 `paraChar`（§8.4.3 可选字段）用它：段内定位到「当前页首个可见词」。
 */
export function charOffsetOfToken(text, tokenIndex) {
  const parts = String(text ?? '').split(/(\s+)/)
  const wi = Math.trunc(Number(tokenIndex) || 0)
  if (!(wi > 0)) return 0
  let off = 0
  for (let i = 0; i < wi && i < parts.length; i++) off += parts[i].length
  return off
}
