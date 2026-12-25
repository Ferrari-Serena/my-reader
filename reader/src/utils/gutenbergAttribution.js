/**
 * Gutenberg 例句署名表（闸 B · 2026-12-25）。
 *
 * 数据来源：Project Gutenberg 官方 RDF（https://www.gutenberg.org/cache/epub/<id>/pg<id>.rdf，
 * 取回 2026-12-25；title/creator 字段）的 43 书元数据，这里只收 phrases.json 仍在使用的
 * 41 个 PG id（PG 863／5200 受限例句已停用，不入表）。
 * 律师 B3 口径：每条例句附原著书名＋作者；license 台账 §4.3。
 * 纯函数，不 import Vue。
 */

export const GUTENBERG_BOOKS = Object.freeze({
  "11": { title: "Alice's Adventures in Wonderland", author: "Lewis Carroll" },
  "35": { title: "The Time Machine", author: "H. G. Wells" },
  "36": { title: "The war of the worlds", author: "H. G. Wells" },
  "43": { title: "The strange case of Dr. Jekyll and Mr. Hyde", author: "Robert Louis Stevenson" },
  "46": { title: "A Christmas Carol in Prose; Being a Ghost Story of Christmas", author: "Charles Dickens" },
  "55": { title: "The Wonderful Wizard of Oz", author: "L. Frank Baum" },
  "62": { title: "A princess of Mars", author: "Edgar Rice Burroughs" },
  "84": { title: "Frankenstein; or, The modern Prometheus", author: "Mary Wollstonecraft Shelley" },
  "103": { title: "Around the World in Eighty Days", author: "Jules Verne" },
  "120": { title: "Treasure Island", author: "Robert Louis Stevenson" },
  "139": { title: "The Lost World", author: "Arthur Conan Doyle" },
  "158": { title: "Emma", author: "Jane Austen" },
  "174": { title: "The Picture of Dorian Gray", author: "Oscar Wilde" },
  "204": { title: "The innocence of Father Brown", author: "G. K. Chesterton" },
  "215": { title: "The call of the wild", author: "Jack London" },
  "217": { title: "Sons and Lovers", author: "D. H. Lawrence" },
  "219": { title: "Heart of Darkness", author: "Joseph Conrad" },
  "233": { title: "Sister Carrie: A Novel", author: "Theodore Dreiser" },
  "236": { title: "The Jungle Book", author: "Rudyard Kipling" },
  "244": { title: "A Study in Scarlet", author: "Arthur Conan Doyle" },
  "289": { title: "The Wind in the Willows", author: "Kenneth Grahame" },
  "345": { title: "Dracula", author: "Bram Stoker" },
  "541": { title: "The Age of Innocence", author: "Edith Wharton" },
  "543": { title: "Main Street", author: "Sinclair Lewis" },
  "780": { title: "The War in the Air", author: "H. G. Wells" },
  "910": { title: "White Fang", author: "Jack London" },
  "1056": { title: "Martin Eden", author: "Jack London" },
  "1260": { title: "Jane Eyre: An Autobiography", author: "Charlotte Brontë" },
  "1342": { title: "Pride and Prejudice", author: "Jane Austen" },
  "1400": { title: "Great Expectations", author: "Charles Dickens" },
  "1661": { title: "The Adventures of Sherlock Holmes", author: "Arthur Conan Doyle" },
  "2084": { title: "The Way of All Flesh", author: "Samuel Butler" },
  "2226": { title: "Kim", author: "Rudyard Kipling" },
  "2641": { title: "A Room with a View", author: "E. M. Forster" },
  "2701": { title: "Moby Dick; Or, The Whale", author: "Herman Melville" },
  "2776": { title: "The Four Million", author: "O. Henry" },
  "4397": { title: "The Forsyte saga - Complete", author: "John Galsworthy" },
  "4517": { title: "Ethan Frome", author: "Edith Wharton" },
  "8164": { title: "My man Jeeves", author: "P. G. Wodehouse" },
  "25344": { title: "The Scarlet Letter", author: "Nathaniel Hawthorne" },
  "64317": { title: "The Great Gatsby", author: "F. Scott Fitzgerald" },
})

/** 由例句 src（gutenberg:<pg_id>）得到署名文案；未知/无 src 返回空串。 */
export function gutenbergAttribution(src) {
  const m = /^gutenberg:(\d+)$/.exec(typeof src === 'string' ? src : '')
  if (!m) return ''
  const b = GUTENBERG_BOOKS[m[1]]
  return b ? `《${b.title}》 · ${b.author}` : ''
}
