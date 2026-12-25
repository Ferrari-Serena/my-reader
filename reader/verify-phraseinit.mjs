#!/usr/bin/env node
/**
 * verify-phraseinit.mjs · usePhrases 初始化失败/重试/单例状态
 * 跑法：node verify-phraseinit.mjs（已挂进 npm test 链）
 */
import { usePhrases } from './src/composables/usePhrases.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name) }
}

const DATA = {
  'look up': { defs: ['查阅', '抬头看'], pos: 'phr', forms: ['look up', 'looks up', 'looked up', 'looking up'] },
}

const phrases = usePhrases()
const origFetch = globalThis.fetch
const urls = []
let calls = 0
try {
  console.log('[usePhrases — 失败与重试]')
  globalThis.fetch = async (url) => {
    calls++; urls.push(String(url))
    return { ok: false, status: 503, json: async () => ({}) }
  }
  let err = null
  try { await phrases.init() } catch (e) { err = e }
  t('首次 503 → init 抛出（不静默吞）', !!err && /phrases\.json 503/.test(String(err.message)))
  t('失败后 loaded=false、error 记录原因、loading=false',
    phrases.loaded.value === false && phrases.error.value === 'phrases.json 503' && phrases.loading.value === false)
  t('请求 URL 为 /data/phrases.json（Node 无 env 回退 /）', urls[0] === '/data/phrases.json')

  console.log('[usePhrases — 重试成功 + 单例缓存]')
  globalThis.fetch = async (url) => {
    calls++; urls.push(String(url))
    return { ok: true, status: 200, json: async () => DATA }
  }
  await phrases.init()
  t('重试成功 → loaded=true、error 清空', phrases.loaded.value === true && phrases.error.value === '')
  t('重试后 entries 与 count 正确', phrases.count.value === 1 && phrases.get('look up')?.defs?.length === 2)
  t('all 列表包含词组条目', phrases.all.value.length === 1 && phrases.all.value[0].phrase === 'look up')
  const before = calls
  await phrases.init()
  t('已 loaded 后 init 直接 resolve、不再 fetch', calls === before)
  t('整轮共 2 次请求（失败 1 + 重试 1）', calls === 2)
  t('失败不残留 in-flight promise：重试确实发起了新请求', urls.length === 2 && urls[1] === '/data/phrases.json')
} finally {
  globalThis.fetch = origFetch
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
