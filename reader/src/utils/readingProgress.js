import { effectiveRole } from './audioIndex.js'

/**
 * 阅读进度（章节粒度）：有 chapterIds 且有位置才算；否则 null。
 * 阅读器 v2 P0（方案台账 §8.4.1）：进度分母只算**正文章节**（effectiveRole 唯一口径）——
 * 前置/后置不算「该读的章」。老 meta 没有 chapterRoles ⇒ 全部按正文（旧书兼容）。
 * 章节粒度：idx/len，0–100。
 * @param {object} book 书架条目（含 chapterIds，可选 chapterRoles）
 * @param {(id: string) => object | null} loadPosition 位置读取函数
 * @param {object|null} [audioIndex] 就绪索引（仅用来判 missing.front_matter）
 */
export function progressOfBook(book, loadPosition, audioIndex = null) {
  const allIds = Array.isArray(book?.chapterIds) ? book.chapterIds : []
  if (!allIds.length) return null
  const roles = Array.isArray(book?.chapterRoles) ? book.chapterRoles : []
  const ids = allIds.filter((id, i) =>
    effectiveRole({ id, role: roles[i] || '' }, audioIndex) === 'body')
  if (!ids.length) return null
  const pos = loadPosition(book.id)
  if (!pos) return 0
  const idx = ids.indexOf(pos.chapterId)
  if (idx < 0) return null
  return Math.max(0, Math.min(100, Math.round((idx / ids.length) * 100)))
}
