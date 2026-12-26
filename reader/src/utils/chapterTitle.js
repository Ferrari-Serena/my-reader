/**
 * 阅读器 v2（方案台账 §8.5.1 P0）—— 「这一章的标题要不要朗读」的单一纯函数。
 *
 * 为什么要有一份唯一口径：生成侧（`generate/audioPost.js` `planChapter`）、
 * 阅读侧（`ReaderView.vue` `chapterSpeech`）、探针（`generate/probe.js`）三处都要
 * 决定「标题算不算朗读文本的第 0 项」。任何一处单独判，热切时 `starts` 的字符偏移
 * 就会和云端音频错位（§8.3 事实 4）。
 *
 * 为什么实现放在 `utils/`（主包）而不是 `src/generate/`：
 *   主包**不许静态引 `src/generate/`**（verify-generate.mjs 的主包卫生断言），而
 *   `ReaderView` 在主包里。所以函数本体住这里，`generate/audioPost.js` 原样再导出 —
 *   生成侧从 audioPost 拿到的仍是「同一个函数对象」。
 *
 * 规则（§8.2 决策 2 + §8.5.1）：
 *   · 只有正文章节（role === 'body'）才读标题；前置（front）/ 后置（back）不读；
 *   · 兜底分章（source === 'fallback'）没有真标题，标题不读；
 *   · 旧书没有 role/source：role 缺省 body、source 缺省 ''（§8.4.1），老规矩照旧；
 *   · 旧书 `Page N` 假章不读（正则兜底，免迁移）；
 *   · 旧书 `Front matter` 章不读；
 *   · 空标题不读。
 */
export function shouldReadTitle(chapter) {
  const role = (chapter && chapter.role) || 'body'
  const source = (chapter && chapter.source) || ''
  const title = String((chapter && chapter.title) ?? '').trim()
  if (role !== 'body') return false
  if (source === 'fallback') return false
  if (!title) return false
  if (/^page\s+\d+$/i.test(title)) return false
  if (title === 'Front matter') return false
  return true
}
