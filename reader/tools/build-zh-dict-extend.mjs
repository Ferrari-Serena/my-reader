#!/usr/bin/env node
// Extend public/dict-zh/ with words from the full ECDICT sqlite (MIT) that the
// LexiBridge en-zh-Hans pack (34,730 words) does not contain.
//
// Usage:
//   node tools/build-zh-dict-extend.mjs --db <cdictfull.db> [--dict <dir>] [--out <dir>]
//     [--built-at <iso>] [--dry-run] [--quiet]
//
// Source: ECDICT 1.0.28 (MIT) — sqlite as shipped in npm package cdict_query@1.0.2
// (db/cdictfull.db, 3,402,564 rows; schema: stardict(word, phonetic, translation,
// tag, bnc, frq, exchange)).
// Selection: frq > 0 OR bnc > 0 OR tag non-empty, word /^[a-z][a-z'-]*$/ (len >= 2),
// translation non-empty, and not already present in the base dict.
// Existing 34,730 records are kept byte-for-byte (only the new words are added).
//
// Deterministic: shard keys are sorted; built-at is passed explicitly.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const READER_ROOT = path.resolve(HERE, '..')
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('')

function fail(message) {
  console.error(`build-zh-dict-extend: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const out = {
    dict: path.join(READER_ROOT, 'public', 'dict-zh'),
    out: null,
    db: null,
    builtAt: '2026-12-25T18:50:00+08:00',
    dryRun: false,
    quiet: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v === undefined) fail(`${a} needs a value`)
      return v
    }
    if (a === '--db') out.db = path.resolve(next())
    else if (a === '--dict') out.dict = path.resolve(next())
    else if (a === '--out') out.out = path.resolve(next())
    else if (a === '--built-at') out.builtAt = next()
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--quiet') out.quiet = true
    else if (a === '--help' || a === '-h') {
      process.stdout.write('usage: build-zh-dict-extend --db <cdictfull.db> [--dict dir] [--out dir] [--built-at iso] [--dry-run] [--quiet]\n')
      process.exit(0)
    } else fail(`unknown argument: ${a}`)
  }
  if (!out.db) fail('--db is required')
  if (!out.out) out.out = out.dict
  return out
}

function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(1 << 20)
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function normalizeKey(word) {
  return String(word).replace(/\u2019/g, "'").trim().toLowerCase()
}

function mapPhonetic(p) {
  // ECDICT writes the schwa as Cyrillic ә (U+04D9); the LexiBridge pack uses IPA ə.
  return String(p || '').replace(/\u04d9/g, '\u0259').trim()
}

// ECDICT translation -> POS-prefixed definition strings, e.g.
// "vt. 放弃, 抛弃\nn. 放任, 狂热" -> ["vt. 放弃；抛弃", "n. 放任；狂热"]
function translationToT(translation) {
  const lines = String(translation || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const out = []
  for (const line of lines) {
    out.push(line.split(/,\s*/).map(s => s.trim()).filter(Boolean).join('；'))
  }
  return out
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(opts.db)) fail(`db not found: ${opts.db}`)
  const manifestPath = path.join(opts.dict, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

  const dict = new Map()
  for (const letter of LETTERS) {
    const file = path.join(opts.dict, `${letter}.json`)
    const shard = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const [k, v] of Object.entries(shard)) dict.set(k, v)
  }
  const baseWords = dict.size

  const db = new DatabaseSync(opts.db, { readOnly: true })
  const rows = db.prepare(`
    SELECT word, phonetic, translation, tag, frq, bnc FROM stardict
    WHERE (frq > 0 OR bnc > 0 OR (tag IS NOT NULL AND tag <> ''))
      AND word NOT GLOB '*[^a-zA-Z''-]*'
      AND length(word) >= 2
      AND translation IS NOT NULL AND trim(translation) <> ''
  `).all()
  const totalRows = db.prepare('SELECT COUNT(*) AS n FROM stardict').get().n
  db.close()

  let added = 0
  const skipped = { invalid: 0, empty: 0, exists: 0 }
  for (const r of rows) {
    const key = normalizeKey(r.word)
    if (!/^[a-z][a-z'-]*$/.test(key)) { skipped.invalid++; continue }
    if (dict.has(key)) { skipped.exists++; continue }
    const t = translationToT(r.translation)
    if (!t.length) { skipped.empty++; continue }
    dict.set(key, { p: mapPhonetic(r.phonetic), t })
    added++
  }

  const groups = new Map()
  for (const key of dict.keys()) {
    const l = key[0]
    if (!groups.has(l)) groups.set(l, [])
    groups.get(l).push(key)
  }

  const shardMeta = []
  let shardBytes = 0
  let maxShard = { letter: '', bytes: 0 }
  for (const letter of LETTERS) {
    const keys = (groups.get(letter) || []).slice().sort()
    const shard = {}
    for (const k of keys) shard[k] = dict.get(k)
    const buf = Buffer.from(`${JSON.stringify(shard)}\n`, 'utf8')
    shardBytes += buf.length
    if (buf.length > maxShard.bytes) maxShard = { letter, bytes: buf.length }
    shardMeta.push({
      letter,
      file: `${letter}.json`,
      words: keys.length,
      bytes: buf.length,
      sha1: crypto.createHash('sha1').update(buf).digest('hex'),
    })
    if (!opts.dryRun) {
      fs.mkdirSync(opts.out, { recursive: true })
      fs.writeFileSync(path.join(opts.out, `${letter}.json`), buf)
    }
  }

  const irregular = manifest.irregular || null
  const irregularBytes = irregular ? irregular.bytes : 0
  const nextManifest = {
    ...manifest,
    generatedBy: 'tools/build-zh-dict-extend.mjs (base: tools/build-zh-dict.mjs)',
    builtAt: opts.builtAt,
    source: {
      ...(manifest.source || {}),
      extend: {
        package: 'cdict_query@1.0.2 (npm)',
        path: 'db/cdictfull.db',
        bytes: fs.statSync(opts.db).size,
        sha256: sha256File(opts.db),
        ecdict: '1.0.28 (MIT)',
        rows: totalRows,
        filter: 'frq > 0 OR bnc > 0 OR tag non-empty; word /^[a-z][a-z\'\\-]*$/; translation non-empty',
        added,
        wordsAfter: dict.size,
      },
    },
    shards: shardMeta,
    totals: {
      words: dict.size,
      shards: shardMeta.length,
      shardBytes,
      irregularBytes,
      bytes: shardBytes + irregularBytes,
    },
  }
  if (!opts.dryRun) {
    fs.writeFileSync(path.join(opts.out, 'manifest.json'), `${JSON.stringify(nextManifest, null, 2)}\n`)
  }
  if (!opts.quiet) {
    console.log(`base ${baseWords} + added ${added} = ${dict.size} words (skipped ${JSON.stringify(skipped)})`)
    console.log(`shardBytes ${shardBytes} B, max ${maxShard.letter}.json ${(maxShard.bytes / 1024).toFixed(1)} KiB, total ${(nextManifest.totals.bytes / 1024 / 1024).toFixed(2)} MiB`)
  }
  console.log(`OK words=${dict.size} added=${added} shardBytes=${shardBytes}`)
}

main()
