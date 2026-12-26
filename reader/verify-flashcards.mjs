#!/usr/bin/env node
/**
 * verify-flashcards.mjs · 复习页（Flashcards）核心逻辑
 *   - 今日已复习统一口径（studyStats.computeStats().todayReviewed，不依赖词典释义）
 *   - 队列 due/fresh 分桶、newLimit、下一张到期
 *   - 词组卡 refKind/phraseCardId 与评级推进
 *   - FlashcardsView 接线（computeStats + 响应式依赖）
 * 跑法：node verify-flashcards.mjs（已挂进 npm test 链）
 */
import fs from 'node:fs'
import * as S from './src/utils/studyStats.js'
import { buildQueueFromItems, nextDueFromItems, createCard, rate } from './src/fsrs.js'
import { makePhraseCard, phraseCardId, normalizePhraseKey, REF_KIND_PHRASE } from './src/review.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name) }
}

const now = new Date(2026, 11, 25, 12, 0, 0).getTime()
const today = new Date(2026, 11, 25, 9, 0, 0).toISOString()
const yesterday = new Date(2026, 11, 24, 9, 0, 0).toISOString()

console.log('[todayReviewed — 与 /stats 同一口径，不依赖 phrases.json/释义]')
{
  const words = [
    { word: 'alpha', addedAt: today, srs: { state: 2, last_review: today, due: today } },
    { word: 'beta', addedAt: yesterday, srs: { state: 1, last_review: yesterday, due: today } },
  ]
  const records = {
    'card:card_phrase_turn%20out': { refKind: 'phrase', refKey: 'turn out', srs: { state: 2, last_review: today, due: today } },
    'card:card_phrase_give%20up': { refKind: 'phrase', refKey: 'give up', srs: null },
    'note:n1': { text: 'x' },
  }
  const stats = S.computeStats({ words, records }, now)
  t('今日已复习=单词 1（alpha，今日）＋词组卡 1（turn out，今日）', stats.todayReviewed === 2)
  t('昨日 reviewed / 新词组卡 / 未复习卡不计', stats.todayReviewed !== 3 && stats.streakDays >= 1)
  t('词组卡即使无 defs 也计入（不依赖 phrases.json）', stats.todayReviewed === 2)
  t('不改动既有 /stats 指标（todayNew/notes 仍在）', stats.todayNew === 1 && stats.notes === 1)
}

console.log('[队列 — buildQueueFromItems / nextDueFromItems]')
{
  // buildQueueFromItems 内部按真实当前时间判到期：这里的到期/未来卡要相对 Date.now() 构造，
  // 不能用上面固定的 2026-12-25 12:00 —— 否则过了 2026-12-26 12:00，futureCard 也到期，用例会随日期腐化。
  const queueNow = Date.now()
  const dueCard = { ...createCard(), due: new Date(queueNow - 3600_000).toISOString() }
  const futureCard = { ...createCard(), due: new Date(queueNow + 86400_000).toISOString() }
  const items = [
    { key: 'word:alpha', refKind: 'word', refKey: 'alpha', addedAt: yesterday, srs: dueCard, content: { definitions: ['a'] } },
    { key: 'word:gamma', refKind: 'word', refKey: 'gamma', addedAt: today, srs: null, content: { definitions: ['g'] } },
    { key: 'phrase:look up', refKind: REF_KIND_PHRASE, refKey: 'look up', addedAt: '', srs: null, content: { definitions: ['查阅'] } },
    { key: 'phrase:turn out', refKind: REF_KIND_PHRASE, refKey: 'turn out', addedAt: yesterday, srs: futureCard, content: { definitions: ['to result'] } },
  ]
  const q = buildQueueFromItems(items, { newLimit: 20 })
  t('due 只收已到期卡', q.due.length === 1 && q.due[0].key === 'word:alpha')
  t('fresh 收新词与新词组卡，按 addedAt 排', q.fresh.length === 2 && q.fresh[0].key === 'phrase:look up')
  t('newLimit 截断 fresh', buildQueueFromItems(items, { newLimit: 1 }).fresh.length === 1)
  t('nextDueFromItems 取最早 due（含未来）', nextDueFromItems(items)?.getTime() === new Date(dueCard.due).getTime())
  t('nextDueFromItems 无 due → null', nextDueFromItems([{ key: 'x', srs: null }]) === null)
}

console.log('[词组卡 — makePhraseCard / phraseCardId / 评级]')
{
  t('refKey 归一：大小写多空格', normalizePhraseKey('  Turn   Out ') === 'turn out')
  t('词组卡 id 确定性', phraseCardId('Turn Out') === 'card_phrase_turn%20out')
  const card = makePhraseCard({ refKey: 'Turn  Out', srs: createCard(), now: today })
  t('makePhraseCard 产出 refKind=phrase 且 refKey 归一', card && card.refKind === REF_KIND_PHRASE && card.refKey === 'turn out')
  const rated = rate(card.srs, 3)
  t('评级后 due 推进且写入 last_review', rated && rated.due !== card.srs.due && typeof rated.last_review === 'string' && rated.last_review.length > 0)
}

console.log('[FlashcardsView 接线 — todayCount 调 studyStats]')
{
  const view = fs.readFileSync(new URL('./src/views/FlashcardsView.vue', import.meta.url), 'utf8')
  t('import computeStats from studyStats.js', view.includes("import { computeStats } from '../utils/studyStats.js'"))
  t('todayCount 返回 computeStats(...).todayReviewed', view.includes('.todayReviewed') && view.includes('computeStats({'))
  t('不再使用旧 dailyReviewedCount', !view.includes('dailyReviewedCount'))
  t('保留 localRecordRev/sync.recordRevision 响应式依赖',
    view.includes('localRecordRev.value') && view.includes('sync.recordRevision.value'))
  t('reviewItems 仍供队列/nextDue 使用', view.includes('nextDueFromItems(reviewItems.value)'))
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
