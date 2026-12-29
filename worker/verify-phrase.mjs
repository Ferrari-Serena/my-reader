/**
 * Worker 词组云端终判纯逻辑验证。
 * 用法: node verify-phrase.mjs
 *
 * 不触网：模型调用用 fetch 替身；D1 不在本文件真跑（表结构在 verify-sql.mjs 真跑）。
 */

import {
  ROUTE_PATH,
  CONFIG_PATH,
  parsePhrasePayload,
  cleanPhraseSenses,
  canonicalPhrasePayload,
  phraseCacheKey,
  phraseCacheVersions,
  phrasePublicBookIds,
  DEFAULT_PUBLIC_BOOK_IDS,
  CACHE_SCHEMA_VERSION,
  PROMPT_VERSION,
  LEXICON_VERSION,
  PHRASE_CACHE_TTL_MS,
  PHRASE_CACHE_TTL_CRON,
  runPhraseCacheTtl,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_SINGLE,
  systemPromptFor,
  USER_PROMPT_TEMPLATE,
  markedPhraseSentence,
  phraseUserMessage,
  phraseLlmConfig,
  LLM_TIMEOUT_MS,
  phraseHubTimeoutMs,
  phraseConfigPayload,
  parseModelDecision,
  rankFromModelText,
  callPhraseLlm,
  handlePhraseResolve,
  handlePhraseConfig,
  phraseCalibration,
} from './src/phrase.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}

const BASE = 'https://my-reader.ferrari11.com'
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const sha256Text = (text) => sha256(String(text).replace(/\r\n/g, '\n'))

// 版本号 → 内容哈希。改 prompt / 词表却没升版本，或升了版本却没登记新哈希，
// 这里都会红。哈希不是「给测试看的」，是防止旧缓存按旧口径继续命中。
const PROMPT_HASHES = {
  'p2-abstain': '0066503ff24262cd585e9e8b2bb565652fb847e79681c1288127fb8c01a095ad',
  'p2-abstain-anchor': 'd7245e689a3504d87ded68fce58d803e23b2a93778addfdfbad8ebd7ad9614b7',
  'p3-abstain-literal': {
    base: 'd7245e689a3504d87ded68fce58d803e23b2a93778addfdfbad8ebd7ad9614b7',
    single: '6bef1d45b51db06727655c4631775f9a7e63c9e0f185b0728a3a37c9bec4581d',
  },
}
const USER_PROMPT_HASHES = {
  'p2-abstain': 'ae24e30d46f0f697e0db640bd9e98d41d807f82a14ffee53d8ce294b263d3408',
  'p2-abstain-anchor': 'ae24e30d46f0f697e0db640bd9e98d41d807f82a14ffee53d8ce294b263d3408',
  'p3-abstain-literal': 'ae24e30d46f0f697e0db640bd9e98d41d807f82a14ffee53d8ce294b263d3408',
}
const LEXICON_HASHES = {
  l1: '5def0a2d79694f5e47ede5f81c7e290ffe5984dc574e6110a1523ab8dd089955',
  l2: 'a2a1d6bcaa919b71710f7bd333535e4cd93dac8e1eddeebb7a179bda9c748503',
  l3: '70a4f783e1dc09d0e7fb9aacdd63a838ecb24c9d38e3d8c418435a3daeb9dd2f',
  l4: 'c6c3b4bb06f93cbc7b005dbe9519e4ca623cabf2cefff786c64a41ae8f5f7eae',
}

const GOOD_SENSES = [
  { id: 'account for#account_for.v.01', rank: 1, zh: '解释；说明（原因）' },
  { id: 'account for#account_for.v.02', rank: 2, zh: '占（比例）；构成' },
]
const GOOD_BODY = {
  bookId: 'dr-jekyll-and-mr-hyde',
  chapterId: 'ch-25',
  paragraphId: 'p-25-003',
  start: 3,
  end: 4,
  phrase: 'account for',
  sentence: 'This does not account for the delay.',
  senses: GOOD_SENSES,
}
const MODERN_BODY = { ...GOOD_BODY, clientVersion: 2 }

console.log('\n[parsePhrasePayload — 白名单净化]')
{
  const r = parsePhrasePayload(GOOD_BODY)
  t('合法载荷被收下', r.payload && r.payload.phrase === 'account for')
  t('多余字段被丢弃（不出现在载荷）', r.payload && !('extra' in r.payload) && !('zh' in r.payload))
  t('书内定位字段被丢弃（chapterId/paragraphId 不进载荷与缓存键）',
    r.payload && !('chapterId' in r.payload) && !('paragraphId' in r.payload) && !canonicalPhrasePayload(r.payload).includes('ch-25'))
  t('start/end 原样保留', r.payload && r.payload.start === 3 && r.payload.end === 4)
  t('字符串字段被 trim 并限长', parsePhrasePayload({ ...GOOD_BODY, phrase: '  abc  ' }).payload.phrase === 'abc')
  t('缺 clientVersion 视为旧客户端', parsePhrasePayload(GOOD_BODY).clientVersion === 0)
  t('clientVersion:2 被识别', parsePhrasePayload(MODERN_BODY).clientVersion === 2)
  t('clientVersion 不进入净化载荷', !('clientVersion' in parsePhrasePayload(MODERN_BODY).payload))
  t('缺 anchor 仍兼容（旧客户端）', !('anchor' in parsePhrasePayload(GOOD_BODY).payload))
  const withAnchor = parsePhrasePayload({ ...GOOD_BODY, anchor: { start: 14, end: 25 } })
  t('合法 anchor 被收下', withAnchor.payload && withAnchor.payload.anchor.start === 14 && withAnchor.payload.anchor.end === 25)
}

console.log('\n[parsePhrasePayload — 非法形状]')
{
  t('空 body 拒', parsePhrasePayload(null).error)
  t('少 senses 拒', parsePhrasePayload({ ...GOOD_BODY, senses: [] }).error)
  t('单义项可（A′：字面 cue 单义项交云端二选一）', !parsePhrasePayload({ ...GOOD_BODY, senses: [GOOD_SENSES[0]] }).error)
  t('重复 rank 拒', parsePhrasePayload({ ...GOOD_BODY, senses: [GOOD_SENSES[0], GOOD_SENSES[0]] }).error)
  const noIdPayload = parsePhrasePayload({
    ...GOOD_BODY,
    senses: [{ rank: 1, zh: 'x' }, { rank: 2, zh: 'y' }],
  }).payload
  t('缺 id 放行（旧客户端兼容）', noIdPayload !== undefined)
  t('缺 id 用确定性 r<rank> 兜底且不串号',
    noIdPayload && noIdPayload.senses[0].id === 'r1' && noIdPayload.senses[1].id === 'r2')
  t('重复 id 拒', parsePhrasePayload({ ...GOOD_BODY, senses: [GOOD_SENSES[0], { ...GOOD_SENSES[1], id: GOOD_SENSES[0].id }] }).error)
  t('rank 非整数拒', parsePhrasePayload({ ...GOOD_BODY, senses: [{ id: 'a', rank: '1', zh: 'x' }, { id: 'b', rank: 2, zh: 'y' }] }).error)
  t('zh 非字符串拒', parsePhrasePayload({ ...GOOD_BODY, senses: [{ id: 'a', rank: 1, zh: 1 }, { id: 'b', rank: 2, zh: 'y' }] }).error)
  t('缺 sentence 拒', parsePhrasePayload({ ...GOOD_BODY, sentence: '  ' }).error)
  t('start 非整数拒', parsePhrasePayload({ ...GOOD_BODY, start: '3' }).error)
  t('end < start 拒', parsePhrasePayload({ ...GOOD_BODY, start: 8, end: 4 }).error)
  t('anchor 非对象拒', parsePhrasePayload({ ...GOOD_BODY, anchor: 'x' }).error)
  t('anchor start 非整数拒', parsePhrasePayload({ ...GOOD_BODY, anchor: { start: '1', end: 3 } }).error)
  t('anchor end <= start 拒', parsePhrasePayload({ ...GOOD_BODY, anchor: { start: 5, end: 5 } }).error)
  t('anchor 越出句子长度拒', parsePhrasePayload({ ...GOOD_BODY, anchor: { start: 0, end: 9999 } }).error)
  t('senses 超过 12 拒', parsePhrasePayload({
    ...GOOD_BODY,
    senses: Array.from({ length: 13 }, (_, i) => ({ id: 's' + i, rank: i + 1, zh: '义项' + (i + 1) })),
  }).error)
}

console.log('\n[cleanPhraseSenses — 与前端同口径]')
{
  t('干净数组保留 id/rank/zh 三个字段', JSON.stringify(cleanPhraseSenses(GOOD_SENSES)) === JSON.stringify(GOOD_SENSES))
  t('zh 截断到 160 字', cleanPhraseSenses([{ id: 'a', rank: 1, zh: 'a'.repeat(200) }, { id: 'b', rank: 2, zh: 'b' }])[0].zh.length === 160)
  t('zh 前后空白被清', cleanPhraseSenses([{ id: 'a', rank: 1, zh: '  x  ' }, { id: 'b', rank: 2, zh: 'y' }])[0].zh === 'x')
  t('id 前后空白被清', cleanPhraseSenses([{ id: '  a  ', rank: 1, zh: 'x' }, { id: 'b', rank: 2, zh: 'y' }])[0].id === 'a')
  t('非数组回 null', cleanPhraseSenses('x') === null)
}

console.log('\n[canonicalPhrasePayload / phraseCacheKey — 摘要不落可读句子]')
{
  const p = parsePhrasePayload(GOOD_BODY).payload
  const c = canonicalPhrasePayload(p)
  t('canonical 是稳定 JSON', c.startsWith('[') && c.includes('account for'))
  const k1 = await phraseCacheKey(p, '')
  const k2 = await phraseCacheKey(p, '')
  t('同载荷同用户生成同键', k1 === k2)
  t('公开键带 public: 前缀', k1.startsWith('public:'))
  const byoKey = await phraseCacheKey(p, { userId: 'u_1' })
  t('BYO 键带不透明用户前缀（不含明文 userId）',
    byoKey.startsWith('u:') && !byoKey.includes('u_1') && /^u:[0-9a-f]{24}:[0-9a-f]{64}$/.test(byoKey))
  t('BYO 与公开同载荷不同键', k1 !== byoKey)

  const base = phraseCacheVersions({}, 'model-a')
  const withModel = await phraseCacheKey(p, base)
  t('模型版本进入缓存键', withModel !== await phraseCacheKey(p, { ...base, model: 'model-b' }))
  t('prompt 版本进入缓存键', withModel !== await phraseCacheKey(p, { ...base, prompt: 'p3' }))
  t('词表版本进入缓存键', withModel !== await phraseCacheKey(p, { ...base, lexicon: 'l9' }))
  t('schema 版本进入缓存键', withModel !== await phraseCacheKey(p, { ...base, schema: 'v9' }))
  t('默认 schema 版本与常量同源', phraseCacheVersions({}, 'model-a').schema === CACHE_SCHEMA_VERSION)
  t('clientVersion 不进入缓存键',
    await phraseCacheKey(parsePhrasePayload(MODERN_BODY).payload, base) === await phraseCacheKey(p, base))
  const senseChanged = parsePhrasePayload({
    ...GOOD_BODY,
    senses: [{ ...GOOD_SENSES[0], id: 'account for#account_for.v.99' }, GOOD_SENSES[1]],
  }).payload
  t('sense id 进入缓存键', withModel !== await phraseCacheKey(senseChanged, base))
  const anchorA = parsePhrasePayload({ ...GOOD_BODY, anchor: { start: 14, end: 25 } }).payload
  const anchorB = parsePhrasePayload({ ...GOOD_BODY, anchor: { start: 3, end: 7 } }).payload
  t('anchor 进入缓存键（同句两处 occurrence 分开）',
    await phraseCacheKey(anchorA, base) !== await phraseCacheKey(anchorB, base))
  const movedSpan = parsePhrasePayload({ ...GOOD_BODY, start: 30, end: 31, anchor: { start: 14, end: 25 } }).payload
  t('段内 start/end 不再影响缓存键（同句子+同 anchor 共享）',
    await phraseCacheKey(anchorA, base) === await phraseCacheKey(movedSpan, base))
  t('canonical 用 anchor 不用段内 start/end',
    canonicalPhrasePayload(anchorA) === canonicalPhrasePayload(movedSpan) &&
    canonicalPhrasePayload(anchorA) !== canonicalPhrasePayload(anchorB))
}

console.log('\n[公开书白名单 — 与 book-index.json 同口径]')
{
  const index = JSON.parse(readFileSync(new URL('../reader/public/books/book-index.json', import.meta.url), 'utf8'))
  const fromIndex = index.books.filter(b => b.visibility === 'public').map(b => b.id)
  t('代码默认白名单与公开书单逐项一致',
    JSON.stringify([...DEFAULT_PUBLIC_BOOK_IDS].sort()) === JSON.stringify(fromIndex.sort()))
  t('两本遗留书不再可识别', phrasePublicBookIds({}).has('dr-jekyll-and-mr-hyde') === false)
  t('未在书单的 slug 不可识别', phrasePublicBookIds({}).has('divergent') === false)
  t('环境变量可覆盖白名单', phrasePublicBookIds({ PHRASE_PUBLIC_BOOK_IDS: 'a, b' }).has('b') === true)
}

console.log('\n[phraseLlmConfig — 三要素齐备才算可用]')
{
  t('三要素齐备 ready', phraseLlmConfig({ PHRASE_LLM_BASE_URL: 'https://x/v1/chat/completions', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm' }).ready === true)
  t('总开关为 1 时不可用', phraseLlmConfig({
    PHRASE_LLM_BASE_URL: 'https://x/v1/chat/completions',
    PHRASE_LLM_API_KEY: 'k',
    PHRASE_LLM_MODEL: 'm',
    PHRASE_CLOUD_DISABLED: '1',
  }).ready === false)
  t('缺 key 不可用', phraseLlmConfig({ PHRASE_LLM_BASE_URL: 'https://x', PHRASE_LLM_MODEL: 'm' }).ready === false)
  t('缺 model 不可用', phraseLlmConfig({ PHRASE_LLM_BASE_URL: 'https://x', PHRASE_LLM_API_KEY: 'k' }).ready === false)
  t('base 末尾斜杠被裁掉', phraseLlmConfig({ PHRASE_LLM_BASE_URL: 'https://x/', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm' }).base === 'https://x')
}

console.log('\n[phraseHubTimeoutMs — env 14000–16000ms，否则回退 15000]')
{
  t('默认超时常量 15000ms（thinking 留余量）', LLM_TIMEOUT_MS === 15_000)
  t('env 缺省回退 15000', phraseHubTimeoutMs({}) === 15000 && phraseHubTimeoutMs(null) === 15000)
  t('env 下界 14000 接受', phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: '14000' }) === 14000)
  t('env 上界 16000 接受', phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: '16000' }) === 16000)
  t('env 越界 13999/16001 回退 15000',
    phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: '13999' }) === 15000 &&
    phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: '16001' }) === 15000)
  t('env 非法字符串回退 15000', phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: 'abc' }) === 15000)
  t('env 区间内小数取整', phraseHubTimeoutMs({ PHRASE_HUB_TIMEOUT_MS: '15000.4' }) === 15000)
}

console.log('\n[phraseConfigPayload / handlePhraseConfig — 前端缓存代际]')
{
  const env = {
    PHRASE_LLM_BASE_URL: 'https://llm.example/v1/chat/completions',
    PHRASE_LLM_API_KEY: 'super-secret',
    PHRASE_LLM_MODEL: 'model-m2',
    PHRASE_CACHE_SCHEMA_VERSION: 'v9',
    PHRASE_PROMPT_VERSION: 'p9',
    PHRASE_LEXICON_VERSION: 'l9',
  }
  const payload = phraseConfigPayload(env)
  t('配置载荷含 ready 与四元版本', payload.ready === true && payload.versions.schema === 'v9' && payload.versions.model === 'model-m2' && payload.versions.prompt === 'p9' && payload.versions.lexicon === 'l9')
  t('配置载荷不含密钥或地址', !JSON.stringify(payload).includes('super-secret') && !JSON.stringify(payload).includes('llm.example'))

  const req = (path, method = 'GET') => new Request(`https://my-reader.ferrari11.com${path}`, {
    method,
    headers: { Origin: 'https://my-reader.ferrari11.com' },
  })
  const ok = await handlePhraseConfig(req(CONFIG_PATH), env)
  const okBody = await ok.json()
  t('GET 配置 → 200 + 版本', ok.status === 200 && okBody.versions.model === 'model-m2')
  t('配置响应 no-store', ok.headers.get('Cache-Control') === 'no-store')
  t('配置响应带 retractEpoch 且为 number', typeof okBody.retractEpoch === 'number')
  t('没有 DB 时 retractEpoch 兜底 0', okBody.retractEpoch === 0)
  const epochDb = (first) => ({
    prepare(sql) {
      const stmt = {
        bind() { return stmt },
        async first() { return first(sql) },
      }
      return stmt
    },
  })
  const epochRes = await handlePhraseConfig(req(CONFIG_PATH), { ...env, DB: epochDb(() => ({ n: 7 })) })
  const epochBody = await epochRes.json()
  t('DB 有撤回记录 → retractEpoch=7', epochRes.status === 200 && epochBody.retractEpoch === 7)
  const downRes = await handlePhraseConfig(req(CONFIG_PATH), { ...env, DB: epochDb(() => { throw new Error('db down') }) })
  const downBody = await downRes.json()
  t('DB 查询抛错 → retractEpoch=0', downRes.status === 200 && downBody.retractEpoch === 0)

  const wrongMethod = await handlePhraseConfig(req(CONFIG_PATH, 'POST'), env)
  t('非 GET → 405', wrongMethod.status === 405)
  t('别的路径回 null（路由继续 fallthrough）', await handlePhraseConfig(req('/api/dict/word'), env) === null)
}

console.log('\n[O-6 calibration]')
{
  const c = phraseCalibration({ PHRASE_CALIBRATION_P_CORRECT: '0.91', PHRASE_CALIBRATION_VERSION: 'v-test' })
  t('校准字段可 env 覆盖（version/p/method）', c.calibration_version === 'v-test' && c.p_correct === 0.91 && c.method === 'gold_set')
  const d = phraseCalibration({})
  t('默认校准字段有效（0≤p_correct≤1，method=gold_set）', typeof d.p_correct === 'number' && d.p_correct >= 0 && d.p_correct <= 1 && d.method === 'gold_set')
}

console.log('\n[parseModelDecision — 只认精确输出]')
{
  const senses = [{ id: 'a', rank: 1, zh: 'a' }, { id: 'c', rank: 3, zh: 'c' }, { id: 'l', rank: 12, zh: 'l' }]
  t('裸整数', parseModelDecision('3', senses).status === 'cloud' && parseModelDecision('3', senses).rank === 3)
  t('ABSTAIN 明确放弃', parseModelDecision('ABSTAIN', senses).status === 'uncertain' && parseModelDecision('ABSTAIN', senses).confidence === 'uncertain')
  t('上下文不足单独标记', parseModelDecision('INSUFFICIENT_CONTEXT', senses).confidence === 'insufficient_context')
  t('带解释的输出一律不认', rankFromModelText('2, but 3 also possible', senses) === null)
  t('带标点的输出不认', rankFromModelText('Answer: 3.', senses) === null)
  t('候选中没有的整数不认', rankFromModelText('2', senses) === null)
  t('空输出不认', rankFromModelText('', senses) === null)
  t('非字符串不认', rankFromModelText(null, senses) === null)
  t('ABSTAIN 不带 rank', parseModelDecision('ABSTAIN', senses).rank === null)
  t('INSUFFICIENT_CONTEXT 不带 rank', parseModelDecision('INSUFFICIENT_CONTEXT', senses).rank === null)
  t('格式不合（parse_fail）与 ABSTAIN 分开标记',
    parseModelDecision('Answer: 3.', senses).confidence === 'parse_fail' &&
    parseModelDecision('', senses).confidence === 'parse_fail' &&
    parseModelDecision('ABSTAIN', senses).confidence === 'uncertain' &&
    parseModelDecision('INSUFFICIENT_CONTEXT', senses).confidence === 'insufficient_context')
  t('版本常量已定义', CACHE_SCHEMA_VERSION === 'v4' && PROMPT_VERSION === 'p3-abstain-literal' && LEXICON_VERSION === 'l4')
  t('system 提示词说明 ⟦ ⟧ 标出被点 occurrence', SYSTEM_PROMPT.includes('⟦ ⟧'))
  t('markedPhraseSentence 用 ⟦⟧ 框住 anchor；无 anchor 原样',
    markedPhraseSentence({ sentence: 'He put on his fur coat.', anchor: { start: 3, end: 9 } }) === 'He ⟦put on⟧ his fur coat.' &&
    markedPhraseSentence({ sentence: 'He put on his fur coat.' }) === 'He put on his fur coat.')
  t('phraseUserMessage 带上 ⟦⟧ 标记',
    phraseUserMessage({ phrase: 'put on', sentence: 'He put on his fur coat.', anchor: { start: 3, end: 9 }, senses: [{ rank: 1, zh: '穿上' }, { rank: 2, zh: '开灯' }] }).includes('He ⟦put on⟧ his fur coat.'))
  const pHash = PROMPT_HASHES[PROMPT_VERSION]
  t('prompt 内容与 PROMPT_VERSION 同源（base＋single 两份）',
    pHash && pHash.base === sha256(SYSTEM_PROMPT) && pHash.single === sha256(SYSTEM_PROMPT_SINGLE))
  t('systemPromptFor：单义项用 single 提示（带 ABSTAIN 规则），多义项用 base',
    systemPromptFor({ senses: [{ rank: 1, zh: 'x' }] }) === SYSTEM_PROMPT_SINGLE &&
    systemPromptFor({ senses: [{ rank: 1, zh: 'x' }, { rank: 2, zh: 'y' }] }) === SYSTEM_PROMPT)
  t('user prompt 内容与 PROMPT_VERSION 同源', USER_PROMPT_HASHES[PROMPT_VERSION] === sha256(USER_PROMPT_TEMPLATE))
  t('词表内容与 LEXICON_VERSION 同源',
    LEXICON_HASHES[LEXICON_VERSION] ===
    sha256Text(readFileSync(new URL('../reader/public/data/phrases.json', import.meta.url), 'utf8')))
}

console.log('\n[callPhraseLlm — 用替身 fetch 走 OpenAI-compatible 协议]')
{
  const payload = parsePhrasePayload(GOOD_BODY).payload
  const noFetch = await callPhraseLlm({ PHRASE_LLM_BASE_URL: 'https://x', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm' }, payload, {
    fetchImpl: async () => { throw new Error('network down') }
  })
  t('网络异常恒不抛、如实失败', noFetch.ok === false && noFetch.status === 0)

  let seenUrl = '', seenBody = null, seenHeaders = null
  const okFetch = async (url, init) => {
    seenUrl = url
    seenBody = JSON.parse(init.body)
    seenHeaders = init.headers
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '2' } }] }) }
  }
  const good = await callPhraseLlm({ PHRASE_LLM_BASE_URL: 'https://x/v1/chat/completions', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm' }, payload, { fetchImpl: okFetch })
  t('模型输出被解析成已选 rank',
    good.ok === true && good.status === 'cloud' && good.rank === 2 && good.confidence === 'selected')
  t('请求打到 base URL', seenUrl === 'https://x/v1/chat/completions')
  t('system 提示词允许 ABSTAIN', seenBody.messages[0].content.includes('ABSTAIN'))
  t('system 提示词声明句子只是数据', seenBody.messages[0].content.includes('quoted data'))
  t('user 消息带句子与候选义项', seenBody.messages[1].content.includes('account for') && seenBody.messages[1].content.includes('解释'))
  t('max_tokens 收到 512（thinking 常占 150–400 token；128 时 parse_fail 47.7%→512 后 2–3/65）', seenBody.max_tokens === 512)
  t('带 reasoning_effort=low（压推理长度）', seenBody.reasoning_effort === 'low')
  t('无 CF_ACCESS secret 时不带 Access 头',
    seenHeaders && !('CF-Access-Client-Id' in seenHeaders) && !('CF-Access-Client-Secret' in seenHeaders))
  const withAccess = await callPhraseLlm({
    PHRASE_LLM_BASE_URL: 'https://x/v1/chat/completions', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm',
    CF_ACCESS_CLIENT_ID: 'cid', CF_ACCESS_CLIENT_SECRET: 'csec',
  }, payload, { fetchImpl: okFetch })
  t('带 CF_ACCESS secret 时附带 Access service token 头',
    withAccess.ok === true && seenHeaders['CF-Access-Client-Id'] === 'cid' && seenHeaders['CF-Access-Client-Secret'] === 'csec')

  const badStatus = await callPhraseLlm({ PHRASE_LLM_BASE_URL: 'https://x', PHRASE_LLM_API_KEY: 'k', PHRASE_LLM_MODEL: 'm' }, payload, {
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) })
  })
  t('上游 429 如实回 429', badStatus.ok === false && badStatus.status === 429)
}

console.log('\n[handlePhraseResolve — 路由闸]')
{
  const fakeDb = ({ cacheRow = null, cacheError = false, rateRow = { ip_n: 0, day_n: 0, user_n: 0 }, rateError = false, insertError = false } = {}) => {
    const bumps = []
    const calls = []
    return {
      bumps,
      calls,
      prepare(sql) {
        let args = []
        const stmt = {
          bind(...a) { args = a; return stmt },
          async first() {
            calls.push({ sql, args, op: 'first' })
            if (sql.includes('FROM phrase_cloud_cache')) {
              if (cacheError) throw new Error('cache down')
              return cacheRow
            }
            if (sql.includes('FROM phrase_rate_events')) {
              if (rateError) throw new Error('rate down')
              return rateRow
            }
            return null
          },
          async run() {
            calls.push({ sql, args, op: 'run' })
            if (insertError && sql.includes('INSERT INTO phrase_rate_events')) throw new Error('insert down')
            if (sql.includes('INSERT INTO metric_counters')) bumps.push(args[1])
            return { meta: { changes: 1 } }
          },
        }
        return stmt
      },
    }
  }
  const cfg = {
    PHRASE_LLM_BASE_URL: 'https://llm.example/v1/chat/completions',
    PHRASE_LLM_API_KEY: 'k',
    PHRASE_LLM_MODEL: 'm',
    // PD-13 之后产品默认白名单为空；本套用例要继续走「公开书匿名」这条路径，
    // 就用既有的 env 覆盖显式声明一本，而不是靠产品默认值兜着。
    PHRASE_PUBLIC_BOOK_IDS: 'dr-jekyll-and-mr-hyde',
  }
  const authEnv = { ...cfg, DB: fakeDb() }
  const req = (path, method = 'POST', body = GOOD_BODY) => new Request(`https://my-reader.ferrari11.com${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://my-reader.ferrari11.com',
      'CF-Connecting-IP': '203.0.113.10',
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
  const miss = await handlePhraseResolve(req('/api/dict/word'), authEnv)
  t('不匹配路径回 null（路由继续 fallthrough）', miss === null)

  const noConfig = await handlePhraseResolve(req(ROUTE_PATH), { DB: null, PHRASE_PUBLIC_BOOK_IDS: 'dr-jekyll-and-mr-hyde' })
  t('未配模型回 503 unavailable', noConfig.status === 503 && (await noConfig.json()).status === 'unavailable')

  const bad = await handlePhraseResolve(req(ROUTE_PATH, 'POST', { senses: [] }), { DB: null })
  t('非法载荷回 400 invalid', bad.status === 400 && (await bad.json()).status === 'invalid')

  let modelCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    modelCalls++
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '1' } }] }) }
  }
  try {
    const disabled = await handlePhraseResolve(req(ROUTE_PATH, 'POST', { senses: [] }), {
      ...authEnv,
      PHRASE_CLOUD_DISABLED: '1',
    })
    const disabledBody = await disabled.json()
    t('总开关关闭 → 503 disabled（先于载荷校验）',
      disabled.status === 503 && disabledBody.status === 'unavailable' && disabledBody.error === 'phrase LLM disabled')
    t('总开关关闭不调模型', modelCalls === 0)

    const fakeBook = await handlePhraseResolve(req(ROUTE_PATH, 'POST', { ...GOOD_BODY, bookId: 'x' }), authEnv)
    t('伪造公开书 id → 400，不是 429', fakeBook.status === 400 && (await fakeBook.json()).error === 'unknown book')
    t('伪造书 id 不触发模型', modelCalls === 0)

    const byo = await handlePhraseResolve(req(ROUTE_PATH, 'POST', { ...GOOD_BODY, bookId: 'bk_0123456789abcdef' }), authEnv)
    t('BYO 书未登录 → 401', byo.status === 401 && (await byo.json()).status === 'unauthorized')

    const dbHit = fakeDb({ cacheRow: { rank: 2 } })
    const hit = await handlePhraseResolve(req(ROUTE_PATH), { ...authEnv, DB: dbHit })
    const hitBody = await hit.json()
    t('旧客户端缓存命中 → certain + cache',
      hit.status === 200 && hitBody.rank === 2 && hitBody.confidence === 'certain' && hitBody.source === 'cache')
    t('缓存命中不调模型', modelCalls === 0)
    t('缓存命中 +cache_hits，且不 +model_calls（负测）',
      dbHit.bumps.filter(n => n === 'cache_hits').length === 1 && !dbHit.bumps.includes('model_calls'))
    t('缓存读带 90 天 cutoff', dbHit.calls.some(c => c.sql.includes('created_at >= ?') && c.args.length === 2 && typeof c.args[1] === 'number'))

    const modernHit = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), {
      ...authEnv,
      DB: fakeDb({ cacheRow: { rank: 2 } }),
    })
    const modernHitBody = await modernHit.json()
    t('新客户端缓存命中 → selected + cache',
      modernHit.status === 200 && modernHitBody.rank === 2 &&
      modernHitBody.confidence === 'selected' && modernHitBody.source === 'cache')

    const dbFresh = fakeDb()
    const fresh = await handlePhraseResolve(req(ROUTE_PATH), { ...authEnv, DB: dbFresh })
    const freshBody = await fresh.json()
    t('旧客户端模型命中 → certain + model',
      fresh.status === 200 && freshBody.rank === 1 && freshBody.confidence === 'certain' && freshBody.source === 'model')
    t('真正调模型一次', modelCalls === 1)
    t('模型调用 +model_calls 恰好一次（重试不双计）',
      dbFresh.bumps.filter(n => n === 'model_calls').length === 1 && !dbFresh.bumps.includes('cache_hits'))
    t('缓存写改 UPSERT', dbFresh.calls.some(c => c.sql.includes('ON CONFLICT(cache_key) DO UPDATE')))

    const modernFresh = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), authEnv)
    const modernFreshBody = await modernFresh.json()
    t('新客户端模型命中 → selected + model',
      modernFresh.status === 200 && modernFreshBody.rank === 1 &&
      modernFreshBody.confidence === 'selected' && modernFreshBody.source === 'model')
    t('新旧客户端各调模型一次', modelCalls === 2)

    const hitDespiteLimits = await handlePhraseResolve(req(ROUTE_PATH), {
      ...authEnv,
      PHRASE_RATE_PER_MIN: '1',
      PHRASE_DAILY_LIMIT: '1',
      DB: fakeDb({ cacheRow: { rank: 2 }, rateRow: { ip_n: 99, day_n: 99 } }),
    })
    t('缓存命中不消耗限流额度（即使账本已满也放行）',
      hitDespiteLimits.status === 200 && (await hitDespiteLimits.json()).source === 'cache')

    const dbLimited = fakeDb({ rateRow: { ip_n: 1, day_n: 1 } })
    const limited = await handlePhraseResolve(req(ROUTE_PATH), {
      ...authEnv,
      PHRASE_RATE_PER_MIN: '1',
      DB: dbLimited,
    })
    const limitedBody = await limited.json()
    t('超过每 IP 窗口 → 429', limited.status === 429 && limitedBody.status === 'rate_limited' && limitedBody.scope === 'ip')
    t('429 带 Retry-After', limited.headers.get('Retry-After') === '60')
    t('429 不调模型', modelCalls === 2)
    t('429 +rate_429，且不 +model_calls（负测）',
      dbLimited.bumps.filter(n => n === 'rate_429').length === 1 && !dbLimited.bumps.includes('model_calls'))

    const dailyLimited = await handlePhraseResolve(req(ROUTE_PATH), {
      ...authEnv,
      PHRASE_RATE_PER_MIN: '99',
      PHRASE_DAILY_LIMIT: '1',
      DB: fakeDb({ rateRow: { ip_n: 0, day_n: 1 } }),
    })
    const dailyBody = await dailyLimited.json()
    t('超过全局日配额 → 429 quota',
      dailyLimited.status === 429 && dailyBody.status === 'rate_limited' && dailyBody.scope === 'quota')
    t('日配额 429 也带 Retry-After', Number(dailyLimited.headers.get('Retry-After')) > 0)
    t('日配额拦截不调模型', modelCalls === 2)

    const cacheDown = await handlePhraseResolve(req(ROUTE_PATH), { ...authEnv, DB: fakeDb({ cacheError: true }) })
    t('D1 缓存读失败 → fail-closed 503', cacheDown.status === 503 && (await cacheDown.json()).status === 'unavailable')

    const rateDown = await handlePhraseResolve(req(ROUTE_PATH), { ...authEnv, DB: fakeDb({ rateError: true }) })
    t('限流读失败 → fail-closed 503', rateDown.status === 503 && (await rateDown.json()).status === 'unavailable')

    const insertDown = await handlePhraseResolve(req(ROUTE_PATH), { ...authEnv, DB: fakeDb({ insertError: true }) })
    t('限流写失败 → fail-closed 503', insertDown.status === 503 && (await insertDown.json()).status === 'unavailable')

    const legacyBody = {
      ...GOOD_BODY,
      senses: GOOD_SENSES.map(({ id, ...sense }) => sense),
    }
    const legacy = await handlePhraseResolve(req(ROUTE_PATH, 'POST', legacyBody), authEnv)
    const legacyJson = await legacy.json()
    t('旧客户端载荷缺 id → 200 + certain + model（不是 400）',
      legacy.status === 200 && legacyJson.rank === 1 &&
      legacyJson.confidence === 'certain' && legacyJson.source === 'model')

    const modernLegacy = await handlePhraseResolve(req(ROUTE_PATH, 'POST', { ...legacyBody, clientVersion: 2 }), authEnv)
    const modernLegacyJson = await modernLegacy.json()
    t('新客户端载荷缺 id → 200 + selected + model',
      modernLegacy.status === 200 && modernLegacyJson.rank === 1 &&
      modernLegacyJson.confidence === 'selected' && modernLegacyJson.source === 'model')
    t('旧/新客户端各调模型一次', modelCalls === 4)

    const dbAbstain = fakeDb()
    globalThis.fetch = async () => {
      modelCalls++
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ABSTAIN' } }] }) }
    }
    const abstainRes = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), { ...authEnv, DB: dbAbstain })
    const abstainBody = await abstainRes.json()
    t('模型 ABSTAIN → 200 uncertain', abstainRes.status === 200 && abstainBody.status === 'uncertain' && abstainBody.rank === null)
    t('abstain +abstain＋一次 model_calls，不 +cache_hits（正测）',
      dbAbstain.bumps.filter(n => n === 'abstain').length === 1
      && dbAbstain.bumps.filter(n => n === 'model_calls').length === 1
      && !dbAbstain.bumps.includes('cache_hits'))

    const dbInsuff = fakeDb()
    globalThis.fetch = async () => {
      modelCalls++
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'INSUFFICIENT_CONTEXT' } }] }) }
    }
    const insuffRes = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), { ...authEnv, DB: dbInsuff })
    const insuffBody = await insuffRes.json()
    t('模型 INSUFFICIENT_CONTEXT → 200 uncertain + insufficient_context＋单记 insufficient_context',
      insuffRes.status === 200 && insuffBody.status === 'uncertain' && insuffBody.confidence === 'insufficient_context' &&
      dbInsuff.bumps.filter(n => n === 'insufficient_context').length === 1 &&
      !dbInsuff.bumps.includes('abstain'))

    const dbParseFail = fakeDb()
    globalThis.fetch = async () => {
      modelCalls++
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'I think 2 maybe' } }] }) }
    }
    const parseFailRes = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), { ...authEnv, DB: dbParseFail })
    const parseFailBody = await parseFailRes.json()
    t('模型输出不合格式 → 200 uncertain + parse_fail＋单记 parse_fail',
      parseFailRes.status === 200 && parseFailBody.status === 'uncertain' && parseFailBody.confidence === 'parse_fail' &&
      dbParseFail.bumps.filter(n => n === 'parse_fail').length === 1 &&
      !dbParseFail.bumps.includes('abstain'))

    const dbUpstream = fakeDb()
    globalThis.fetch = async () => {
      modelCalls++
      return { ok: false, status: 500, json: async () => ({}) }
    }
    const upstreamRes = await handlePhraseResolve(req(ROUTE_PATH, 'POST', MODERN_BODY), { ...authEnv, DB: dbUpstream })
    const upstreamBody = await upstreamRes.json()
    t('模型上游失败 → 503 upstream failed（不再是 502）',
      upstreamRes.status === 503 && upstreamBody.status === 'unavailable' && upstreamBody.error === 'upstream failed')
  } finally {
    globalThis.fetch = origFetch
  }
}


console.log('\n[index.js 接线 — 真入口分发到 /api/phrase/resolve]')
{
  const worker = (await import('./src/index.js')).default
  const prevLog = console.log
  console.log = () => {}
  const body = JSON.stringify(GOOD_BODY)
  const post = await worker.fetch(new Request(`${BASE}/api/phrase/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body,
  }), { PHRASE_PUBLIC_BOOK_IDS: 'dr-jekyll-and-mr-hyde' })
  const noModel = await worker.fetch(new Request(`${BASE}/api/phrase/resolve`), {})
  const config = await worker.fetch(new Request(`${BASE}/api/phrase/config`), {})
  console.log = prevLog
  t('未配模型从真入口进来 → 503而不是兜底 404', post.status === 503 && (await post.json()).status === 'unavailable')
  t('非 POST 从真入口进来 → 405', noModel.status === 405)
  const configBody = await config.json()
  t('配置端点从真入口进来 → 200 + 内置版本', config.status === 200 && configBody.versions.schema === CACHE_SCHEMA_VERSION)
}
console.log('\n[phrase cache TTL — 常量与清理]')
{
  const fake = ({ changes = [], count = 0 } = {}) => {
    const calls = []
    let i = 0
    return {
      calls,
      prepare(sql) {
        let args = []
        const stmt = {
          bind(...a) { args = a; return stmt },
          async first() { calls.push({ sql, args, op: 'first' }); return { n: count } },
          async run() { calls.push({ sql, args, op: 'run' }); return { meta: { changes: changes[i++] ?? 0 } } },
        }
        return stmt
      },
    }
  }
  t('TTL 常量 7 天', PHRASE_CACHE_TTL_MS === 7 * 24 * 60 * 60 * 1000)
  t('TTL cron 04:43', PHRASE_CACHE_TTL_CRON === '43 4 * * *')
  const db = fake({ changes: [500, 500, 200], count: 1200 })
  const r = await runPhraseCacheTtl({ DB: db }, 1_800_000_000_000)
  t('清理：3 批 / 1200 行', r.deleted === 1200 && r.batches === 3)
  t('清理：用 cutoff 和 500 批量',
    db.calls.some(c => c.op === 'run' && c.sql.includes('created_at < ?') && c.args[1] === 500))
  const one = fake({ changes: [3], count: 3 })
  const r2 = await runPhraseCacheTtl({ DB: one }, 0)
  t('清理：changes<500 提前停', r2.deleted === 3 && r2.batches === 1)
}
// ── phraseAdmin：撤回请求校验 / 缓存键 / 短语哈希 ──
{
  const admin = await import('./src/phraseAdmin.js')
  t('RETRACT_PATH 正确', admin.RETRACT_PATH === '/api/phrase/admin/retract')
  t('phraseAdmin 四个导出齐备',
    typeof admin.parseRetractRequest === 'function' &&
    typeof admin.retractCacheKey === 'function' &&
    typeof admin.phraseHash === 'function' &&
    typeof admin.RETRACT_PATH === 'string')

  const batch = { schema: 'v1', model: 'm', prompt: 'p', lexicon: 'l' }
  const answerHash = 'a'.repeat(64)

  const okReq = admin.parseRetractRequest({
    scope: 'public', answerHash, bookId: 'book-1', phrase: '  你好  ',
    batch, reason: '  误判  ', dryRun: false,
  })
  t('合法请求解析成功', okReq.ok === true)
  t('phrase/reason 已 trim', okReq.ok && okReq.value.phrase === '你好' && okReq.value.reason === '误判')
  t('dryRun 默认 false', okReq.ok && okReq.value.dryRun === false)

  const dry = admin.parseRetractRequest({ bookId: 'b', phrase: 'p', batch, reason: 'r', dryRun: true })
  t('dryRun=true 可省 scope/answerHash', dry.ok === true && dry.value.dryRun === true)

  const badScope = admin.parseRetractRequest({ scope: 'team', answerHash, bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('非法 scope 拒绝', badScope.ok === false && typeof badScope.error === 'string')
  const badScope2 = admin.parseRetractRequest({ scope: 'user:', answerHash, bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('空 user id 拒绝', badScope2.ok === false)
  const userScope = admin.parseRetractRequest({ scope: 'user:abc_1', answerHash, bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('合法 user scope 通过', userScope.ok === true && userScope.value.scope === 'user:abc_1')

  const badHash = admin.parseRetractRequest({ scope: 'public', answerHash: 'xyz', bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('非法 answerHash 拒绝', badHash.ok === false)
  const upperHash = admin.parseRetractRequest({ scope: 'public', answerHash: 'A'.repeat(64), bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('大写 hex answerHash 拒绝', upperHash.ok === false)
  const noHash = admin.parseRetractRequest({ scope: 'public', bookId: 'b', phrase: 'p', batch, reason: 'r' })
  t('非 dryRun 缺 answerHash 拒绝', noHash.ok === false)

  const badBatch = admin.parseRetractRequest({ scope: 'public', answerHash, bookId: 'b', phrase: 'p', batch: { schema: 'v1', model: 'm', prompt: 'p' }, reason: 'r' })
  t('batch 缺字段拒绝', badBatch.ok === false)

  t('public 缓存键', (await admin.retractCacheKey('public', answerHash)) === 'public:' + answerHash)
  const byoRetract = await admin.retractCacheKey('user:abc_1', answerHash)
  t('user 缓存键带不透明用户前缀（无明文 userId）',
    typeof byoRetract === 'string' && /^u:[0-9a-f]{24}:[0-9a-f]{64}$/.test(byoRetract) && !byoRetract.includes('abc_1'))
  t('非法 scope 缓存键为 null', (await admin.retractCacheKey('team', answerHash)) === null)
  t('非法 hash 缓存键为 null', (await admin.retractCacheKey('public', 'zz')) === null)

  const h1 = await admin.phraseHash('book-1', '你好')
  const h2 = await admin.phraseHash('book-1', '你好')
  t('phraseHash 为 64 位小写 hex', typeof h1 === 'string' && /^[0-9a-f]{64}$/.test(h1))
  t('phraseHash 同输入相等', h1 === h2)
  const h3 = await admin.phraseHash('book-1', '你好！')
  t('phraseHash 不同输入不同', h1 !== h3)
}
console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
