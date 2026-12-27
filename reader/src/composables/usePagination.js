/**
 * 分页阅读（阅读器 v2 P3 · 方案台账 §8.5.5）—— ReaderView 的分页状态与 DOM 接线。
 *
 * 做法（手机原型 pagination-prototype.html 验证通过后定稿）：
 *   · 布局：CSS multicol（column-width = 页宽、column-fill:auto）＋ translateX(-page*pageW)
 *   · 重排：ResizeObserver（clip 尺寸）＋ fonts.ready，150ms 防抖；锚点＝当前页首词，重排后停在同一列
 *   · 翻页入口：左右滑动（阈值 40px / 动画 180ms / 快速轻扫 / 拖动跟手 / 松手回弹）、
 *     键盘 ←→·PageUp·PageDown、底部 ‹ 页码 › 按钮、左右纸张空白边距点按
 *   · 长按 420ms 进选字（不翻页）；滑动后 400ms 吞 click（防误触查词）
 *   · 章首/章末翻不动 → 交还 ReaderView（onBoundaryTurn）跨章
 *
 * 纯数学（阈值判定 / 列号 / 页数 / 首可见段）在 utils/pagination.js（Node 可单测）。
 */
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import {
  PAGE_SWIPE_THRESHOLD_PX, PAGE_ANIM_MS, PAGE_DRAG_START_PX, PAGE_CLICK_SUPPRESS_MS,
  PAGE_LONG_PRESS_MS, PAGE_RESIZE_DEBOUNCE_MS,
  clampPage, swipeTurnDelta, clampDragOffset, columnOfOffset, pageOfAnchorRect, totalPagesOf, firstVisibleParagraphIndex,
  charOffsetOfToken,
} from '../utils/pagination.js'

export function usePagination({
  viewportRef,
  clipRef,
  flowRef,
  enabled = () => true,
  chapterKey = null,
  onManualTurn = null,
  onBoundaryTurn = null,
  swipeThresholdPx = PAGE_SWIPE_THRESHOLD_PX,
  animMs = PAGE_ANIM_MS,
} = {}) {
  const page = ref(0)
  const pages = ref(1)
  const pageW = ref(0)
  const pageH = ref(0)
  const atFirst = computed(() => page.value <= 0)
  const atLast = computed(() => page.value >= pages.value - 1)

  const state = {
    anchorEl: null,
    drag: null,
    longPress: false,
    suppressClickUntil: 0,
    resizeTimer: null,
    anchorTimer: null,
    ro: null,
    attached: false,
  }
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const isEnabled = () => { try { return !enabled || !!enabled() } catch { return false } }
  const els = () => ({
    vp: viewportRef?.value || null,
    clip: clipRef?.value || null,
    flow: flowRef?.value || null,
  })

  function measurePages(flow, w) {
    const words = flow.querySelectorAll('.word')
    const fr = flow.getBoundingClientRect()
    let lastRightOffset = 0
    if (words.length) {
      lastRightOffset = words[words.length - 1].getBoundingClientRect().right - fr.left
    } else if (flow.lastElementChild) {
      lastRightOffset = flow.lastElementChild.getBoundingClientRect().right - fr.left
    }
    return totalPagesOf({ scrollWidth: flow.scrollWidth, lastRightOffset, pageW: w })
  }

  /** 当前页第一个可见词（重排锚点；按视觉位置找，要求 transform 已就位） */
  function captureAnchor() {
    const { clip, flow } = els()
    if (!clip || !flow) return null
    const cr = clip.getBoundingClientRect()
    const cands = flow.querySelectorAll('.word')
    for (let i = 0; i < cands.length; i++) {
      const r = cands[i].getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      if (r.right > cr.left + 1 && r.left < cr.right - 1 && r.bottom > cr.top + 1 && r.top < cr.bottom - 1) return cands[i]
    }
    return null
  }

  /** 第 p 页的第一个词（按未平移的列位置找；动画进行中也可用——两边都含同一 transform，差值不含平移） */
  function firstWordOfPage(p) {
    const { flow } = els()
    if (!flow || !(pageW.value > 0)) return null
    const fr = flow.getBoundingClientRect()
    const words = flow.querySelectorAll('.word')
    for (let i = 0; i < words.length; i++) {
      const r = words[i].getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      if (columnOfOffset(r.left - fr.left, pageW.value) === p) return words[i]
    }
    return null
  }

  function applyTransform(animate = true) {
    const { flow } = els()
    if (!flow) return
    flow.classList.toggle('no-anim', !animate)
    flow.style.transform = `translateX(${-(page.value * pageW.value)}px)`
    if (!animate) {
      void flow.offsetWidth
      state.anchorEl = captureAnchor()
    }
  }

  /** 重新量页框与总页数；anchorEl 所在列 → 新页码（默认用上次记的当前页首词） */
  function relayout(anchorEl = null) {
    const { clip, flow } = els()
    if (!clip || !flow || !isEnabled()) return
    if (clip.clientWidth <= 0 || clip.clientHeight <= 0) return // 隐藏/未挂载：等尺寸回来再排
    const keep = anchorEl || state.anchorEl || captureAnchor()
    pageW.value = Math.max(1, Math.floor(clip.clientWidth))
    pageH.value = Math.max(1, Math.floor(clip.clientHeight))
    flow.style.width = pageW.value + 'px'
    flow.style.height = pageH.value + 'px'
    flow.style.columnWidth = pageW.value + 'px'
    flow.classList.add('no-anim')
    flow.style.transform = 'translateX(0px)'
    pages.value = measurePages(flow, pageW.value)
    if (keep && flow.contains(keep)) {
      const fr = flow.getBoundingClientRect()
      const kr = keep.getBoundingClientRect()
      page.value = clampPage(pageOfAnchorRect(kr.left, fr.left, pageW.value), pages.value)
    }
    page.value = clampPage(page.value, pages.value)
    applyTransform(false)
    flow.classList.remove('no-anim')
  }

  function pageOfElement(el) {
    const { flow } = els()
    if (!el || !flow) return 0
    const fr = flow.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    return clampPage(pageOfAnchorRect(r.left, fr.left, pageW.value), pages.value)
  }

  function goTo(target, { manual = false } = {}) {
    const next = clampPage(target, pages.value)
    if (next === page.value) { applyTransform(true); return false }
    if (manual && onManualTurn) onManualTurn()
    page.value = next
    // 立刻把「目标页首词」记为锚点：动画期间若 ResizeObserver 触发重排也不会被旧锚点拽回
    state.anchorEl = firstWordOfPage(next)
    applyTransform(true)
    clearTimeout(state.anchorTimer)
    state.anchorTimer = setTimeout(() => {
      if (page.value === next && !state.drag) state.anchorEl = firstWordOfPage(next) || state.anchorEl
    }, Math.max(0, animMs) + 60)
    return true
  }

  function canTurn(delta) {
    if (delta > 0) return page.value < pages.value - 1
    if (delta < 0) return page.value > 0
    return false
  }

  /** 请求翻页（按钮 / 键盘 / 滑动）：章内翻 → goTo；翻不动 → onBoundaryTurn 跨章 */
  function requestTurn(delta, { manual = true } = {}) {
    if (!delta) return
    if (canTurn(delta)) { goTo(page.value + (delta > 0 ? 1 : -1), { manual }); return }
    if (manual && onManualTurn) onManualTurn()
    if (onBoundaryTurn) onBoundaryTurn(delta)
  }

  /** 跟读自动翻页：当前句（或段落）所在页 ≠ 当前页 → 翻过去（不算手动，不停跟随） */
  function followToElement(el) {
    if (!el || !isEnabled()) return false
    const target = pageOfElement(el)
    if (target === page.value) return false
    return goTo(target, { manual: false })
  }

  function goToElement(el, opts = { manual: false }) {
    if (!el || !isEnabled()) return false
    return goTo(pageOfElement(el), opts)
  }

  function pageOfParagraphIndex(idx) {
    const { flow } = els()
    if (!flow) return 0
    const paras = flow.querySelectorAll('.paragraph')
    if (!paras.length) return 0
    const n = Math.min(Math.max(0, Number(idx) || 0), paras.length - 1)
    return pageOfElement(paras[n])
  }

  function goToParagraphIndex(idx, { manual = false, paraChar = null } = {}) {
    if (!isEnabled()) return false
    const { flow } = els()
    if (flow && typeof paraChar === 'number' && Number.isFinite(paraChar) && paraChar > 0) {
      const paras = flow.querySelectorAll('.paragraph')
      const n = Math.min(Math.max(0, Number(idx) || 0), Math.max(0, paras.length - 1))
      const w = wordAtChar(paras[n], paraChar)
      if (w) return goTo(pageOfElement(w), { manual })
    }
    return goTo(pageOfParagraphIndex(idx), { manual })
  }

  /** 段内字偏移 → 该位置的 .word 元素（跳过空白 token；越界回最后一个词） */
  function wordAtChar(paraEl, char) {
    if (!paraEl) return null
    const words = paraEl.querySelectorAll('.word')
    if (!words.length) return paraEl
    let off = 0
    let last = null
    const target = Math.max(0, Number(char) || 0)
    for (const w of words) {
      const len = (w.textContent || '').length
      const isWord = /\S/.test(w.textContent || '')
      if (isWord) {
        if (off + len > target) return w
        last = w
      }
      off += len
    }
    return last || words[0]
  }

  /** 当前页首个可见段落下标（阅读位置保存用；与旧滚动版口径一致） */
  function currentParagraphIndex() {
    const { clip, flow } = els()
    if (!clip || !flow) return 0
    const paras = flow.querySelectorAll('.paragraph')
    if (!paras.length) return 0
    const cr = clip.getBoundingClientRect()
    const rects = Array.from(paras, (el) => {
      const r = el.getBoundingClientRect()
      // 横向不在当前页的段落置 null（列溢出在左右两侧，纵向范围会重叠）
      const horiz = r.right > cr.left + 1 && r.left < cr.right - 1
      return horiz ? { top: r.top, bottom: r.bottom } : null
    })
    return firstVisibleParagraphIndex(rects, cr.top, cr.bottom)
  }

  /**
   * 阅读位置（§8.4.3）：{ paragraphIndex, paraChar? } —— 当前页首个可见段落 ＋ 该段里
   * 第一个可见词的字偏移（段跨页时恢复能落到同一页，而不是回到段首那页）。
   */
  function currentPosition() {
    const { clip, flow } = els()
    if (!clip || !flow) return { paragraphIndex: 0, paraChar: null }
    const paras = flow.querySelectorAll('.paragraph')
    if (!paras.length) return { paragraphIndex: 0, paraChar: null }
    const cr = clip.getBoundingClientRect()
    const paragraphIndex = currentParagraphIndex()
    const paraEl = paras[paragraphIndex]
    let paraChar = null
    if (paraEl) {
      const words = paraEl.querySelectorAll('.word')
      for (const w of words) {
        const r = w.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        if (r.right > cr.left + 1 && r.left < cr.right - 1 && r.bottom > cr.top + 1 && r.top < cr.bottom - 1) {
          if (!/\S/.test(w.textContent || '')) continue
          const wi = Number(w.dataset.idx)
          if (Number.isFinite(wi)) paraChar = charOffsetOfToken(paraTextOf(paraEl), wi)
          break
        }
      }
    }
    return { paragraphIndex, paraChar }
  }

  /** 段落可见文本（.word 文本拼接 = para.text；不含 .para-play 的 ▶） */
  function paraTextOf(paraEl) {
    return Array.from(paraEl.querySelectorAll('.word'), (w) => w.textContent || '').join('')
  }

  function resetToStart() {
    page.value = 0
    state.anchorEl = null
    nextTick(() => { relayout(); applyTransform(false) })
  }

  // ── 手势 / 点击 / 键盘 ────────────────────────────────────────────────────
  function onPointerDown(e) {
    if (!isEnabled()) return
    if (e.button !== undefined && e.button !== 0) return
    state.longPress = false
    const d = {
      id: e.pointerId, x: e.clientX, y: e.clientY, t: nowMs(),
      dragging: false, moved: false, longPress: false, lpTimer: null, lastDx: 0,
    }
    state.drag = d
    if (e.pointerType === 'touch') {
      d.lpTimer = setTimeout(() => {
        if (state.drag === d && !d.moved) { d.longPress = true; state.longPress = true }
      }, PAGE_LONG_PRESS_MS)
    }
  }

  function onPointerMove(e) {
    const d = state.drag
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (!d.moved && Math.hypot(dx, dy) > PAGE_DRAG_START_PX) {
      d.moved = true
      if (d.lpTimer) { clearTimeout(d.lpTimer); d.lpTimer = null }
      state.suppressClickUntil = nowMs() + PAGE_CLICK_SUPPRESS_MS
    }
    if (d.longPress || state.longPress) return // 长按选字中：不跟手、不翻页
    if (!d.dragging && Math.abs(dx) > PAGE_DRAG_START_PX && Math.abs(dx) > Math.abs(dy)) {
      d.dragging = true
      const { flow } = els()
      if (flow) {
        clearTimeout(state.anchorTimer)
        flow.classList.add('no-anim')
        flow.style.transform = `translateX(${-(page.value * pageW.value)}px)`
      }
    }
    if (d.dragging) {
      const { flow } = els()
      if (flow) {
        const base = -(page.value * pageW.value)
        flow.style.transform = `translateX(${base + clampDragOffset(dx, pageW.value)}px)`
      }
      d.lastDx = dx
    }
  }

  function endDrag(e) {
    const d = state.drag
    if (!d || d.id !== e.pointerId) return
    state.drag = null
    if (d.lpTimer) { clearTimeout(d.lpTimer); d.lpTimer = null }
    const { flow } = els()
    if (d.longPress || state.longPress) {
      state.longPress = false
      applyTransform(true)
      return
    }
    if (!d.dragging) return // 点按：交给 click
    const dx = d.lastDx || 0
    const dt = Math.max(1, nowMs() - d.t)
    const delta = swipeTurnDelta({ dx, dtMs: dt, thresholdPx: swipeThresholdPx })
    // 先恢复过渡并强制回流（停在被拖到的位置），下一帧改 transform 才会从拖动位置平滑过渡
    if (flow) { flow.classList.remove('no-anim'); void flow.offsetWidth }
    if (delta === 0) { applyTransform(true); return }
    requestTurn(delta, { manual: true })
  }

  /** 捕获阶段拦 click：滑动后 400ms 内的 click 一律吞掉；点左右空白边距 = 上一页/下一页 */
  function onClickCapture(e) {
    if (!isEnabled()) return
    if (nowMs() < state.suppressClickUntil) { e.stopPropagation(); e.preventDefault(); return }
    const { clip } = els()
    if (!clip) return
    const cr = clip.getBoundingClientRect()
    if (e.clientX < cr.left) { e.stopPropagation(); e.preventDefault(); requestTurn(-1, { manual: true }); return }
    if (e.clientX > cr.right) { e.stopPropagation(); e.preventDefault(); requestTurn(1, { manual: true }) }
  }

  function onKeyDown(e) {
    if (!isEnabled()) return
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
    const t = e.target
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); requestTurn(1, { manual: true }) }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); requestTurn(-1, { manual: true }) }
  }

  function onResize() {
    if (!isEnabled()) return
    clearTimeout(state.resizeTimer)
    state.resizeTimer = setTimeout(() => relayout(state.anchorEl), PAGE_RESIZE_DEBOUNCE_MS)
  }

  function onTransitionEnd(e) {
    if (e.propertyName === 'transform') state.anchorEl = captureAnchor()
  }

  function detach() {
    if (!state.attached) return
    const { vp, clip, flow } = els()
    if (vp) {
      vp.removeEventListener('pointerdown', onPointerDown)
      vp.removeEventListener('pointermove', onPointerMove)
      vp.removeEventListener('pointerup', endDrag)
      vp.removeEventListener('pointercancel', endDrag)
      vp.removeEventListener('click', onClickCapture, true)
    }
    if (flow) flow.removeEventListener('transitionend', onTransitionEnd)
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('resize', onResize)
    if (state.ro) { state.ro.disconnect(); state.ro = null }
    clearTimeout(state.resizeTimer)
    clearTimeout(state.anchorTimer)
    state.attached = false
  }

  function attach() {
    detach()
    const { vp, clip, flow } = els()
    if (!vp || !clip || !flow) return
    vp.addEventListener('pointerdown', onPointerDown, { passive: true })
    vp.addEventListener('pointermove', onPointerMove, { passive: true })
    vp.addEventListener('pointerup', endDrag, { passive: true })
    vp.addEventListener('pointercancel', endDrag, { passive: true })
    vp.addEventListener('click', onClickCapture, true)
    flow.addEventListener('transitionend', onTransitionEnd)
    window.addEventListener('keydown', onKeyDown)
    if (typeof ResizeObserver !== 'undefined') {
      state.ro = new ResizeObserver(() => onResize())
      state.ro.observe(clip)
    } else {
      window.addEventListener('resize', onResize)
    }
    state.attached = true
    relayout()
    if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (isEnabled()) relayout(state.anchorEl) }).catch(() => {})
    }
  }

  watch([viewportRef, clipRef, flowRef], () => attach(), { immediate: true, flush: 'post' })

  if (chapterKey) {
    watch(chapterKey, () => {
      nextTick(() => {
        page.value = 0
        state.anchorEl = null
        relayout()
        applyTransform(false)
      })
    })
  }

  onBeforeUnmount(detach)

  return {
    page, pages, pageW, pageH, atFirst, atLast,
    relayout, goTo, requestTurn, canTurn,
    followToElement, goToElement, pageOfElement,
    pageOfParagraphIndex, goToParagraphIndex,
    currentParagraphIndex, currentPosition, resetToStart,
    captureAnchorEl: captureAnchor,
    relayoutWithAnchor: (el) => relayout(el),
  }
}
