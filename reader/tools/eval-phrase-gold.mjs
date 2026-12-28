#!/usr/bin/env node
/**
 * 词组「本句义 ★」金标 runner（本地 L1 版）。
 *
 * 用法（在 reader/ 目录）：
 *   node tools/eval-phrase-gold.mjs [--gold gold/phrase-sense-gold.v1.json] [--out <summary.json>]
 *
 * 口径（DA 2026-12-22）：
 *   G+ 每条 expected_accept_ranks / expected_show=true；
 *   shown(s) = 本地 resolution.state ∈ {unique, annotated}；
 *   TP = shown 且 rank ∈ acceptable_ranks；未显示/选错均计 0（不奖励 abstain）；
 *   Acc = TP / |G+|；Prec = TP / shown；Cov = shown / |G|。
 *   本 runner 只算本地 L1（不触网）；G0 负例待补（G_zero=0）。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePhraseSense } from '../src/utils/phraseSolve.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const READER_DIR = resolve(__dirname, '..')
function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const goldPath = resolve(READER_DIR, arg('gold', 'gold/phrase-sense-gold.v1.json'))
const outPath = arg('out', '')
const phrases = JSON.parse(readFileSync(join(READER_DIR, 'public/data/phrases.json'), 'utf8'))
const gold = JSON.parse(readFileSync(goldPath, 'utf8'))
const items = Array.isArray(gold.items) ? gold.items : []

let tp = 0, shown = 0, wrong = 0, abstain = 0, gPos = 0, gZero = 0, shownG0 = 0
const states = { unique: 0, annotated: 0, multi: 0, zero: 0, fallback: 0 }
const rows = []
const wrongRows = []

for (const it of items) {
  const entry = phrases[it.phrase_key]
  if (!entry) {
    rows.push({ id: it.id, phrase_key: it.phrase_key, error: 'phrase missing' })
    abstain++
    if (it.expected_show === false) gZero++
    else gPos++
    continue
  }
  const r = resolvePhraseSense(entry, it.sentence || '')
  states[r.state] = (states[r.state] || 0) + 1
  const isShown = r.state === 'unique' || r.state === 'annotated'
  const accept = Array.isArray(it.acceptable_ranks) ? it.acceptable_ranks : []
  const correct = isShown && accept.includes(r.rank)
  if (it.expected_show === false) {
    gZero++
    if (isShown) shownG0++
  } else {
    gPos++
    if (isShown) shown++
    if (correct) tp++
    else if (isShown) wrong++
    else abstain++
    if (isShown && !correct) wrongRows.push({ id: it.id, phrase_key: it.phrase_key, expected: accept, got: r.rank, sentence: (it.sentence || '').slice(0, 220) })
  }
  rows.push({ id: it.id, phrase_key: it.phrase_key, state: r.state, rank: r.rank, accept, correct, expected_show: it.expected_show !== false })
}

const n = items.length
const shownAll = shown + shownG0
const summary = {
  run_id: `phrase-gold-local-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`,
  date: '2026-12-28',
  gold: goldPath,
  gold_status: gold.status || '',
  gold_total: n,
  gold_pos: gPos,
  gold_zero: gZero,
  held_out: Boolean(gold.held_out),
  source: 'local-l1',
  sense: {
    tp,
    shown,
    wrong_shown: wrong,
    abstain,
    acc: gPos ? tp / gPos : null,
    // DA 口径：Prec 分母＝显示本句义条数（G+ 与 G0 的 shown 都算）；Cov 分母＝|G|
    precision: shownAll ? tp / shownAll : null,
    coverage: n ? shownAll / n : null,
    abstain_rate: n ? 1 - shownAll / n : null,
    over_abstain_rate: gPos ? abstain / gPos : null,
    shown_g0: shownG0,
    g0_false_show_rate: gZero ? (shownG0 / gZero) : null,
  },
  states,
  wrong_rows: wrongRows,
  note: '本地 L1 口径（unique/annotated 才算 shown）；未调用云端；Prec 分母含 G0 误显示；seed 集非 held-out。',
}
console.log(JSON.stringify(summary, null, 2))
if (outPath) writeFileSync(resolve(READER_DIR, outPath), JSON.stringify({ ...summary, rows }, null, 2) + '\n')
