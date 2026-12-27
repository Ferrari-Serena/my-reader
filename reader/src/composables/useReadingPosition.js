/**
 * 阅读进度持久化 —— 退出后下次进入同一本书恢复章节 + 段落位置。
 *
 * 键格式与取值形状由 sync/progress.js 统一给出：同步层必须认得这些键才能把远程位置
 * 写回同一个 key，所以格式只能有一处定义。值里带 updatedAt 是为了 last-write-wins——
 * 纯位置没有时间戳，两台设备就没法判断谁更新。
 */

import { readingStorageKey } from '../sync/progress.js'
import { nowIso } from '../sync/clock.js'
import { nsKey } from '../storage/namespace.js'

// 懒加载 useSync：进度是「保存即要同步」的数据，但阅读页不该被同步栈的初始化拖住。
// 失败保持 undefined，下次保存还能重试。
let _syncApi = undefined

function notifySync() {
  const poke = (api) => {
    // 页面正在隐藏（切 tab / 关页）时不能等防抖定时器——它不会执行，直接 flush
    if (document.visibilityState === 'hidden') api.flushNow()
    else api.pushSoon()
  }
  if (_syncApi === undefined) {
    import('./useSync.js')
      .then(m => { _syncApi = m.useSync; return _syncApi() })
      .then(poke)
      .catch(() => { _syncApi = undefined })
  } else if (_syncApi) {
    poke(_syncApi())
  }
}

export function savePosition(bookId, chapterId, paragraphIndex, paraChar = null) {
  if (!bookId) return
  try {
    const value = { chapterId, paragraphIndex, updatedAt: nowIso() }
    // §8.4.3：可选 paraChar（段内字符偏移）——分页恢复精确到页；老客户端忽略此字段
    if (typeof paraChar === 'number' && Number.isFinite(paraChar) && paraChar >= 0) value.paraChar = Math.trunc(paraChar)
    localStorage.setItem(nsKey(readingStorageKey(bookId)), JSON.stringify(value))
    notifySync()
  } catch { /* quota full / private mode — silently ignore */ }
}

export function loadPosition(bookId) {
  try {
    const raw = localStorage.getItem(nsKey(readingStorageKey(bookId)))
    if (!raw) return null
    const data = JSON.parse(raw)
    // 形状校验：防止脏数据导致后续 findIndex 异常
    if (data && typeof data.chapterId === 'string' && typeof data.paragraphIndex === 'number') {
      const out = { chapterId: data.chapterId, paragraphIndex: data.paragraphIndex }
      if (typeof data.paraChar === 'number' && Number.isFinite(data.paraChar) && data.paraChar >= 0) out.paraChar = data.paraChar
      return out
    }
    return null
  } catch { return null }
}
