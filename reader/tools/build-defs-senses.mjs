#!/usr/bin/env node
/**
 * build-defs-senses.mjs — 把 2,977 条「无 senses、只有扁平 defs」的词组补齐 senses[]（PD-34 批次）。
 *
 * 用法（在 reader/ 目录）：
 *   node tools/build-defs-senses.mjs --db <cdictfull.db> [--phrases public/data/phrases.json] [--out <path>]
 *   不给 --out 就原地覆盖 --phrases。
 *
 * 口径（2026-12-28 · PD-34：预规模化前不设法律闸 A，照做照发；来源状态照实记许可台账）：
 *   - 来源：defs 是 ECDICT 1.0.28（MIT）换过的 2,906 条（apply_ecdict_defs.py 产物）＋ 71 条 ECDICT 未命中保留原样；
 *     本脚本用同一张 cdictfull.db 复核「该短语在 stardict 有没有 ECDICT 释义」：
 *       命中 → src:'ecdict'；未命中 → src:'legacy'（保留原样／权属待核）。
 *   - 拆分：每条 def 去掉开头词性／领域标（n.／un.／【医学】／[电]／<喻> 等），按顶层（括号外）逗号／分号／顿号
 *     切成原子义项；括号内的逗号不切。若切出单字片段（<2 字）或切后为空，该 def 不切、整条保留。
 *   - 去重：同一条目内 zh 完全相同的义项只留最先出现的。rank 按原 defs 顺序 1..n（≤12，云端口径上限）。
 *   - cue：单义项条目给「短语词形」正则并标 `cue_kind:'literal'`（A′ 2026-12-28：字面出现不等于义项证据 →
 *     本地不再判 unique，交给云端二选一）；多义项条目 cue 留空（本地 L1 判 zero → 交云端，与既有 320 多义项同路）。
 *   - 不新增例句／搭配：examples:[]，examples_gap 点名（2,977 不承诺例句，§7.5.2）。
 *   - 不碰既有 320 条（带 senses 的条目原样）。
 *   - 一键下线开关：reader/src/utils/phraseDisplay.js 的 PHRASE_EXISTING_SENSES_APPROVED
 *     （非 wn 义项 senseSourceAllowed 走它；置 false 后新 senses 全部隐藏、弹窗回落 词组义＋defs）。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const __dirname = dirname(fileURLToPath(import.meta.url))
const READER_DIR = resolve(__dirname, '..')

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const dbPath = resolve(arg('db'))
const phrasesPath = resolve(READER_DIR, arg('phrases', 'public/data/phrases.json'))
const outPath = arg('out') ? resolve(arg('out')) : phrasesPath

const MAX_SENSES = 12
const POS_TAG = /^(?:n|v|a|ad|adv|prep|conj|pron|vt|vi|na|un|pl|art|num|int|abbr|aux|sing|m|f)\.\s*/i
const BRACKET_TAG = /^(?:【[^】]+】|\[[^\]]+\]|<[^>]+>|〈[^〉]+〉)\s*/
const OPEN = '（(【[「『《'
const CLOSE = '）)】]」』》'
const SPLIT = ',，;；、'

export function cleanGloss(s) {
  let prev
  let out = String(s || '').trim()
  do {
    prev = out
    out = out.replace(POS_TAG, '').replace(BRACKET_TAG, '').trim()
  } while (out !== prev)
  return out
}

export function splitTop(s) {
  const out = []
  let cur = ''
  let depth = 0
  for (const ch of s) {
    if (OPEN.includes(ch)) depth++
    if (CLOSE.includes(ch)) depth = Math.max(0, depth - 1)
    if (depth === 0 && SPLIT.includes(ch)) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

function trimPart(p) {
  let out = String(p || '').trim()
  out = out.replace(/^[.。…\s]+/, '').replace(/[。]+$/, '')
  // 只去句末单个 '.'；保留 '...' 占位省略号
  if (/[^.]\.$/.test(out)) out = out.slice(0, -1)
  return out.trim()
}

/** 一条 def → 原子义项数组。切出单字片段或切后为空 ⇒ 整条保留不切。 */
export function splitDef(def) {
  const whole = trimPart(cleanGloss(def))
  if (!whole) return []
  const parts = splitTop(whole).map(trimPart).filter(Boolean)
  if (parts.length <= 1) return parts
  if (parts.some((p) => [...p].length < 2)) return [whole]
  return parts
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 单义项条目的 cue：短语主形＋词形（正则、大小写不敏感由运行时加 i）。 */
export function singleSenseCue(phrase, forms) {
  const list = [phrase, ...(Array.isArray(forms) ? forms : [])]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
  const seen = new Set()
  const uniq = []
  for (const f of list) {
    const k = f.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    uniq.push(f)
  }
  const alts = uniq.map((f) => escapeRegex(f).replace(/\s+/g, '\\s+')).join('|')
  return `\\b(?:${alts})\\b`
}

/** 去重键：去括注/方括号内容与空白后比较（「基底金属(合金中的主要金属)」≡「基底金属」）。 */
function dedupeKey(zh) {
  const norm = String(zh).replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '').replace(/\s+/g, '').toLowerCase()
  return norm || String(zh).toLowerCase()
}

function toSenses(phrase, entry, src) {
  const zhList = []
  for (const def of entry.defs || []) {
    for (const part of splitDef(def)) {
      if (!zhList.includes(part)) zhList.push(part)
    }
  }
  const seen = new Set()
  const uniq = zhList.filter((z) => {
    const k = dedupeKey(z)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  if (!uniq.length) return []
  const capped = uniq.slice(0, MAX_SENSES)
  const cue = capped.length === 1 ? singleSenseCue(phrase, entry.forms) : ''
  return capped.map((zh, i) => ({
    id: `${phrase}#defs-${i + 1}`,
    rank: i + 1,
    zh,
    en: '',
    pattern: '',
    cue: capped.length === 1 ? cue : '',
    ...(capped.length === 1 ? { cue_kind: 'literal' } : {}),
    tier: i + 1 <= 5 ? 'core' : 'extended',
    wn: null,
    rank_basis: 'defs-order',
    src,
    reviewed: false,
    examples: [],
    examples_gap: '2,977 新 senses 不配例句（不承诺例句，§7.5.2）',
  }))
}

function main() {
  if (!arg('db')) {
    console.error('用法: node tools/build-defs-senses.mjs --db <cdictfull.db> [--phrases ...] [--out ...]')
    process.exit(2)
  }
  const data = JSON.parse(readFileSync(phrasesPath, 'utf8'))
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const stmt = db.prepare('SELECT translation FROM stardict WHERE word=? COLLATE NOCASE LIMIT 1')

  let addedEntries = 0
  let addedSenses = 0
  let srcCount = { ecdict: 0, legacy: 0 }
  let multi = 0
  let single = 0
  const longZh = []
  for (const [phrase, entry] of Object.entries(data)) {
    if (Array.isArray(entry.senses) && entry.senses.length) continue
    const row = stmt.get(phrase)
    const hasEcdict = Boolean(row && String(row.translation || '').trim())
    const src = hasEcdict ? 'ecdict' : 'legacy'
    const senses = toSenses(phrase, entry, src)
    if (!senses.length) throw new Error(`条目无可用义项：${phrase}`)
    entry.senses = senses
    addedEntries++
    addedSenses += senses.length
    srcCount[src]++
    if (senses.length === 1) single++
    else multi++
    for (const s of senses) if ([...s.zh].length > 40) longZh.push([phrase, s.zh])
  }
  writeFileSync(outPath, JSON.stringify(data))
  console.log(JSON.stringify({
    out: outPath,
    added_entries: addedEntries,
    added_senses: addedSenses,
    single,
    multi,
    src_entries: srcCount,
    long_zh: longZh,
    bytes: readFileSync(outPath).length,
  }, null, 2))
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
