#!/usr/bin/env node
/**
 * verify-stats.mjs · 学习统计 A 期（产品方案 v1 §3.2）纯逻辑验证
 * 跑法：node verify-stats.mjs（已挂进 npm test 链）
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as S from './src/utils/studyStats.js'
import { localDayKey as reviewDayKey, isReviewedToday } from './src/utils/reviewView.js'

const ROOT = dirname(fileURLToPath(import.meta.url))
const read = (rel) => fs.readFileSync(join(ROOT, rel), 'utf8')

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name) }
}

const now = new Date(2026, 11, 24, 15, 0, 0).getTime()
const at = (d, h = 12, m = 0, y = 11) => new Date(2026, y, d, h, m).toISOString() // 月份从 0 数：11=12 月
const todayIso = new Date(now).toISOString()
const today = S.localDayKey(todayIso)

console.log('[studyStats — localDayKey 日界]')
{
  t('合法时间串 → 本地 YYYY-MM-DD', S.localDayKey(at(24)) === '2026-12-24')
  t('空值 → 空串（null／undefined／空串）',
    S.localDayKey(null) === '' && S.localDayKey(undefined) === '' && S.localDayKey('') === '')
  t('非空非法时间串 → 空串（不能回退 now）',
    S.localDayKey('not-a-date') === '' && S.localDayKey('2026-13-99') === '')
  t('reviewView.localDayKey 同步修：非空非法 → 空串（不回退 now）',
    reviewDayKey('not-a-date') === '' && reviewDayKey(at(17)) === '2026-12-17')
  t('reviewView.isReviewedToday：坏时间不算今天', isReviewedToday('not-a-date', now) === false)
}

console.log('[studyStats — dueBuckets 已到期／7 天内 互斥]')
{
  const items = [
    { srs: { due: at(23, 12) } },                 // 已到期（昨天）
    { srs: { due: new Date(now - 1000).toISOString() } }, // 已到期（刚刚）
    { srs: { due: new Date(now + 864e5).toISOString() } }, // 7 天内
    { srs: { due: new Date(now + 7 * 864e5).toISOString() } }, // 边界：now+7d → 7 天内
    { srs: { due: new Date(now + 7 * 864e5 + 1000).toISOString() } }, // 超出 7 天 → 不计
    { srs: { due: 'not-a-date' } },               // 坏 due → 不计
    { srs: null },                                // 新卡 → 不计
    null,
  ]
  const b = S.dueBuckets(items, now)
  t('已到期 2 张、未来 7 天 2 张（含边界 now+7d，不含坏值/新卡）', b.due === 2 && b.due7 === 2)
  t('两桶互斥：due + due7 ≤ 可计条目', b.due + b.due7 === 4)
  t('空输入 → 0／0', S.dueBuckets(null, now).due === 0 && S.dueBuckets([], now).due7 === 0)
}

console.log('[studyStats — splitRecords 词组卡与笔记]')
{
  const records = {
    'card:card_phrase_look%20up': { refKind: 'phrase', refKey: 'look up', srs: { last_review: at(24), due: at(25) } },
    'card:card_phrase_look%20up_old': { refKind: 'phrase', refKey: 'look up', srs: null }, // 同 refKey 历史卡 → 去重
    'card:card_phrase_turn%20out': { refKind: 'phrase', refKey: 'turn out', srs: { last_review: at(23), due: at(20) } },
    'note:n1': { text: 'x' },
    'note:n2': { text: 'y' },
    'book:bk_1': { title: 't' },
  }
  const r = S.splitRecords(records)
  t('词组卡按 refKey 去重（同词只算 1 张）', r.phraseCards.length === 2)
  t('笔记只数 note:* 键（book: 不算）', r.notes === 2)
  t('空记录 → 空', S.splitRecords(null).phraseCards.length === 0 && S.splitRecords(null).notes === 0)
}

console.log('[studyStats — 七项＋1 分母]')
{
  const words = [
    { word: 'alpha', addedAt: at(24, 9), srs: { state: 0 }, quiz: { totalAttempts: 4, totalCorrect: 3 } },
    { word: 'beta', addedAt: at(24, 10), srs: { state: 1, last_review: at(24, 11), due: at(23) }, quiz: { totalAttempts: 2, totalCorrect: 2 } },
    { word: 'gamma', addedAt: at(23, 9), srs: { state: 2, last_review: at(23, 20), due: new Date(now + 2 * 864e5).toISOString() } },
    { word: 'delta', addedAt: 'bad-date', srs: { state: 3, last_review: 'bad-date', due: 'bad-date' } },
  ]
  const records = {
    'card:card_phrase_look%20up': { refKind: 'phrase', refKey: 'look up', srs: { last_review: at(24, 8), due: at(24, 1) } },
    'card:card_phrase_turn%20out': { refKind: 'phrase', refKey: 'turn out', srs: null }, // 未复习新词组卡
    'note:n1': { text: 'x' },
  }
  const s = S.computeStats({ words, records }, now)
  t('今日新学 = 今日 addedAt 的单词数（bad-date 不计）', s.todayNew === 2)
  t('今日已复习 = 今日 last_review 去重到卡（单词 1 ＋ 词组 1）', s.todayReviewed === 2)
  t('已到期 = 单词 1（beta）＋ 词组 1（look up）', s.due === 2)
  t('未来 7 天到期 = 1（gamma；词组 look up 已到期不算）', s.due7 === 1)
  t('掌握分层仅单词：新 1／学习中 1／复习中 2（state 2、3）',
    s.mastery.new === 1 && s.mastery.learning === 1 && s.mastery.review === 2)
  t('累计正确率＝round((3+2)/(4+2)×100)=83（词组不计）',
    s.accuracy.attempts === 6 && s.accuracy.pct === 83)
  t('连续学习：今天→昨天连续 2 天（词组新卡不贡献学习日）', s.streakDays === 2)
  t('生词总量＝单词词条数 4', s.total === 4)
  t('笔记数＝1', s.notes === 1)
  t('empty＝false', s.empty === false)
}

console.log('[studyStats — 空值与边界]')
{
  const empty = S.computeStats({ words: [], records: {} }, now)
  t('全空：计数型 0、正确率 attempts=0 → pct=null（显示 — 非 0%）',
    empty.todayNew === 0 && empty.todayReviewed === 0 && empty.due === 0 && empty.due7 === 0
    && empty.streakDays === 0 && empty.total === 0 && empty.notes === 0 && empty.accuracy.pct === null)
  t('全空：empty=true', empty.empty === true)

  const P3 = S.computeStats({
    words: [],
    records: { 'card:card_phrase_look%20up': { refKind: 'phrase', refKey: 'look up', srs: null } },
  }, now)
  t('只有未复习词组卡：不算空态，但今日/连续都是 0', P3.empty === false && P3.todayNew === 0 && P3.streakDays === 0)

  const yesterdayOnly = S.computeStats({
    words: [
      { word: 'a', addedAt: at(23), srs: { last_review: at(23) } },
      { word: 'b', addedAt: at(22), srs: { last_review: 'bad-date' } }, // 坏 last_review 不计连续
    ],
    records: {},
  }, now)
  t('今日无活动 → 从昨日续：连续 1 天（坏时间跳过）', yesterdayOnly.streakDays === 1 && yesterdayOnly.todayReviewed === 0)

  const onlyBad = S.computeStats({ words: [{ word: 'x', addedAt: 'bad', srs: { last_review: 'bad' } }], records: {} }, now)
  t('全坏时间 → 连续 0、今日 0', onlyBad.streakDays === 0 && onlyBad.todayReviewed === 0 && onlyBad.todayNew === 0)
}

console.log('[studyStats — 读盘源（partial／error）]')
{
  const mk = (data) => ({
    getItem(k) { if (!(k in data)) return null; const v = data[k]; if (v instanceof Error) throw v; return v },
  })
  const okStore = mk({
    'reader-vocab-v1': JSON.stringify({ words: { a: { word: 'a', addedAt: todayIso, srs: null } } }),
    'reader-records-v1': JSON.stringify({ 'note:n1': { text: 'x' } }),
  })
  const ok = S.readStatSources(okStore)
  t('两源都正常 → partial=false error=false，单词读得到', ok.vocabOk && ok.recordsOk && !ok.partial && !ok.error && ok.words.length === 1)

  const badVocab = mk({ 'reader-vocab-v1': '{not json', 'reader-records-v1': JSON.stringify({ 'note:n1': { text: 'x' } }) })
  const p = S.readStatSources(badVocab)
  t('vocab 坏、records 好 → partial=true error=false', p.partial === true && p.error === false && p.recordsOk === true && p.vocabOk === false)

  const throwVocab = mk({ 'reader-vocab-v1': new Error('blocked'), 'reader-records-v1': '{}' })
  t('vocab getItem 抛错、records 好 → partial=true（已有数字仍算 records）', S.readStatSources(throwVocab).partial === true)

  const bothBad = mk({ 'reader-vocab-v1': '{bad', 'reader-records-v1': '{bad' })
  const e = S.readStatSources(bothBad)
  t('两者皆失败 → error=true、partial=false', e.error === true && e.partial === false)

  const missing = mk({})
  t('键不存在 → 视为空源、两源都 ok（不是失败）', S.readStatSources(missing).error === false && S.readStatSources(missing).partial === false)
}

console.log('[studyStats — 「我的」入口条五态]')
{
  t('loading → 读取中…', S.entryStripText({ state: 'loading' }) === '读取中…')
  t('error → 读取失败，点开查看 ›', S.entryStripText({ state: 'error' }) === '读取失败，点开查看 ›')
  t('partial → 部分数据未读到 ›', S.entryStripText({ state: 'partial' }) === '部分数据未读到 ›')
  t('ready 空 → 还没有记录 ›', S.entryStripText({ state: 'ready', stats: { empty: true } }) === '还没有记录 ›')
  t('ready 有数 → 今日新学 n · 今日已复习 m ›',
    S.entryStripText({ state: 'ready', stats: { empty: false, todayNew: 3, todayReviewed: 5 } }) === '今日新学 3 · 今日已复习 5 ›')
}

console.log('[源码 — /stats 路由与页面文案（§3.2／§2.4）]')
{
  const router = read('src/router/index.js')
  t('/stats 懒加载路由＋meta（学习统计／parent /account／showBack）',
    /path: '\/stats'[\s\S]{0,220}component: \(\) => import\('\.\.\/views\/StatsView\.vue'\)[\s\S]{0,160}meta: \{ title: '学习统计', parent: '\/account', isTab: false, showBack: true \}/.test(router))
  const view = read('src/views/StatsView.vue')
  t('StatsView 五态文案在场（加载／错误／partial／空态／页尾）',
    view.includes('正在统计…') && view.includes('暂时读不到学习记录。') && view.includes('重新读取')
    && view.includes('部分记录暂时读不到，已有数字不含这部分。')
    && view.includes('还没有学习记录') && view.includes('读一本书、收藏第一个生词或完成一次复习，这里就会有记录。')
    && view.includes('只统计这台设备上的学习记录，不上传。'))
  t('StatsView 不拉 phrases.json', !view.includes('phrases.json'))
  const account = read('src/views/AccountView.vue')
  t('Account 入口条：/stats 链接＋五态走 entryStripText；旧本机统计块已删',
    account.includes('to="/stats"') && account.includes('entryStripText(') && !account.includes('学习统计（本机）'))
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
