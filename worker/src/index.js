/**
 * my-reader Dictionary Worker
 * Merriam-Webster Collegiate 词典代理 + D1 边缘缓存。
 * 解决国内直连 M-W API 3-4 秒延迟的问题；查过的词全体用户共享缓存。
 *
 * GET /api/dict/<word>  → { lemma, phonetic, partOfSpeech, definitions[], audioUrl }
 *                         未收录时 → 404 { notFound: true, suggestions[] }
 *                         被限流时 → 429 { error, scope } + Retry-After 头
 * GET /api/audio/<bookId>/<file>  → R2 对象本体（支持 Range → 206 / 416）
 *   · 已下架版权书的 id（the-giver / artemis-fowl / divergent…）→ 404（对象留档）
 *   · BYO 别名 id → **需登录会话**，映射到归档音频（见 audioalias.js）
 * HEAD /api/audio/<bookId>/<file> → 同上但不回 body（上传校验脚本探活用）
 * POST/GET /api/auth/*  → 账号与会话（见 authapi.js）
 * PUT/GET/DELETE /api/sync/book/<bookId> → 账号级 BYO 书体（书体走 R2，需有效会话；见 booksync.js）
 * PUT/GET /api/book/<bookId>/audio/<file> → BYO 朗读音频（需有效会话；见 bookaudio.js）
 * DELETE /api/book/<bookId>/audio → **清空该书音频**（只删音频、正文保留，D25）
 * POST/GET /api/gen/book/<bookId> → 服务端合成（提交章节 / 查进度；需有效会话；见 audiogen.js）
 * POST /api/internal/audio/promote → W11-4 staging → 正式 R2／D1／索引（service token；见 audiogen.js）
 * POST /api/feedback     → 反馈提交（**免登录**；诊断走白名单，见 feedback.js）
 * GET /api/feedback      → 后台只读列表（Bearer = METRICS_TOKEN；未配一律 404）
 * GET /api/feedback/mine → 我提过的（登录按会话／未登录按 ?key= 本机匿名键）
 * GET /health           → { status: 'ok' }
 * GET /version（/api/version 同义）→ { status, service, version }（3.1b：唯一版本源见 version.js，无 dev 回退）
 * GET /api/metrics      → 只读计数（第 4 步 4.8）；需 Authorization: Bearer <METRICS_TOKEN>，
 *                          未配置 secret 一律 404（见 monitor.js 与 handleMetrics）
 *
 * 绑定：env.DB = D1 数据库（表见 schema.sql）；env.MW_API_KEY = wrangler secret
 */

import { handleSync } from './sync.js'
import { handleBookSync } from './booksync.js'
import { handleBookAudio } from './bookaudio.js'
import { handleAuth, purgeDeletedAccounts, sessionUserId } from './authapi.js'
import { handleFeedback } from './feedback.js'
import { handleAdmin } from './admin.js'
import { handleOcr, purgeOcrUsage } from './ocr.js'
import { handleAudioGen, handleAudioPromote, handleAudioCampaignAdmin, handleAudioQuota, runAudioGenTick, TICK_CRON, PURGE_CRON } from './audiogen.js'
import { handleInputToken } from './inputtoken.js'
import { handleStagingToken } from './stagingtoken.js'
import { handlePhraseConfig, handlePhraseResolve, PHRASE_CACHE_TTL_CRON, runPhraseCacheTtl } from './phrase.js'
import { parseRetractRequest, retractCacheKey } from './phraseAdmin.js'
import { buildRetractAudit } from './phraseAudit.js'
import { versionPayload } from './version.js'

// A1 retract endpoint: validate body, retract cache row, write audit log to D1.
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function handlePhraseRetract(request, env, cors, operator) {
  let body
  try {
    const text = await request.text()
    if (text.length > 4096) return json(cors, { status: 'invalid', error: 'body too large' }, 400)
    body = JSON.parse(text)
  } catch {
    return json(cors, { status: 'invalid', error: 'invalid json' }, 400)
  }
  const parsed = parseRetractRequest(body)
  if (!parsed || !parsed.ok) return json(cors, { status: 'invalid', error: (parsed && parsed.error) || 'invalid request' }, 400)
  const req = parsed.value
  if (req.dryRun === true) return json(cors, { status: 'invalid', error: 'dryRun not implemented' }, 400)

  const cacheKey = await retractCacheKey(req.scope, req.answerHash)
  if (!cacheKey) return json(cors, { status: 'invalid', error: 'invalid scope or answerHash' }, 400)
  const cacheKeyHash = await sha256Hex(cacheKey)
  const scopeKind = req.scope === 'public' ? 'public' : 'user'

  try {
    const row = await env.DB
      .prepare('SELECT rank,book_id,phrase_hash,schema_ver,model_ver,prompt_ver,lexicon_ver FROM phrase_cloud_cache WHERE cache_key=?')
      .bind(cacheKey)
      .first()
    if (!row) return json(cors, { status: 'not_found', cacheKeyHash }, 404)

    const del = await env.DB.prepare('DELETE FROM phrase_cloud_cache WHERE cache_key=?').bind(cacheKey).run()
    const changes = Number((del && del.meta && del.meta.changes) || (del && del.changes) || 0)
    if (changes !== 1) return json(cors, { status: 'db_error' }, 500)

    const retractedAt = Date.now()
    const audit = buildRetractAudit({
      cacheKeyHash,
      scopeKind,
      bookId: row.book_id || req.bookId,
      phraseHash: row.phrase_hash || await sha256Hex(req.bookId + '\n' + req.phrase),
      answerRank: row.rank,
      batch: {
        schema_ver: row.schema_ver,
        model_ver: row.model_ver,
        prompt_ver: row.prompt_ver,
        lexicon_ver: row.lexicon_ver,
      },
      reason: req.reason,
      operator,
      retractedAt,
    })
    if (!audit.ok) return json(cors, { status: 'db_error' }, 500)
    const a = audit.row
    await env.DB
      .prepare('INSERT INTO phrase_retract_log (retracted_at,cache_key_hash,scope_kind,book_id,phrase_hash,answer_rank,schema_ver,model_ver,prompt_ver,lexicon_ver,reason,operator) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(a.retracted_at, a.cache_key_hash, a.scope_kind, a.book_id, a.phrase_hash, a.answer_rank, a.schema_ver, a.model_ver, a.prompt_ver, a.lexicon_ver, a.reason, a.operator)
      .run()

    return json(cors, { status: 'retracted', cacheKeyHash, answerRank: row.rank, retractedAt: new Date(retractedAt).toISOString(), metadataVerified: false }, 200)
  } catch {
    return json(cors, { status: 'db_error' }, 500)
  }
}

import { parseRange } from './range.js'
import { audioRequestPlan } from './audioalias.js'
import { corsFor } from './cors.js'
import { takeToken, clientIp } from './ratelimit.js'
import { routeOf, buildLogLine, metricsQueries, shapeMetrics } from './monitor.js'

const MW_API_BASE = 'https://www.dictionaryapi.com/api/v3/references/collegiate/json/'

function json(cors, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors, ...extra }
  })
}

export default {
  /**
   * 请求入口（第 4 步 4.8「最小监控」）：只做两件事 —— 计时 + 记一行结构化日志，
   * 真正的分发在下面的 handleRequest。日志失败绝不影响响应。
   * 计数与错误率可从 CF Workers Logs（wrangler.toml 的 [observability]）与 GET /api/metrics 看。
   */
  async fetch(request, env) {
    const url = new URL(request.url)
    const started = Date.now()
    let res
    try {
      res = await handleRequest(request, env, url)
    } catch (err) {
      // 兜底：内层没接住的异常一律回 500，并留一条结构化错误日志
      console.error('unhandled request error:', err && err.message, err && err.stack)
      res = new Response('Internal error', { status: 500, headers: corsFor(request, env) })
    }
    logRequest(request, url, res, started)
    return res
  },

  /**
   * Cron 入口（wrangler.toml 的 [triggers]）：**按 `event.cron` 分派** —— 两条触发器语义
   * 完全不同，**绝不合成一个分支**（合了就是「每分钟 tick 也跑一遍注销真删」）。
   *   '17 3 * * *' → 注销冷静期到期真删（purgeDeletedAccounts，逻辑在 authapi.js）
   *   '* * * * *'  → 服务端合成巡检（runAudioGenTick，一章一任务、串行；逻辑在 audiogen.js）
   * 认不出的 cron 一律**什么都不做**（宁可漏跑，不可误删）。
   */
  async scheduled(event, env, ctx) {
    const cron = String((event && event.cron) || '')
    if (cron === PURGE_CRON) {
      try {
        const r = await purgeDeletedAccounts(env, Date.now())
        console.log('scheduled purge:', JSON.stringify(r))
      } catch (e) {
        console.error('scheduled purge failed:', e && e.message, e && e.stack)
      }
      try {
        const r = await purgeOcrUsage(env, Date.now())
        console.log('scheduled ocr purge:', JSON.stringify(r))
      } catch (e) {
        console.error('scheduled ocr purge failed:', e && e.message, e && e.stack)
      }
      return
    }
    if (cron === TICK_CRON) {
      try {
        const r = await runAudioGenTick(env, Date.now())
        console.log('scheduled audio gen:', JSON.stringify(r))
      } catch (e) {
        console.error('scheduled audio gen failed:', e && e.message, e && e.stack)
      }
      return
    }
    if (cron === PHRASE_CACHE_TTL_CRON) {
      try {
        const r = await runPhraseCacheTtl(env, Date.now())
        console.log('scheduled phrase cache ttl:', JSON.stringify(r))
      } catch (e) {
        console.error('scheduled phrase cache ttl failed:', e && e.message, e && e.stack)
      }
      return
    }
    console.log('scheduled: unknown cron, nothing done:', JSON.stringify(cron))
  },
}

/**
 * 端点分发（= 第 4 步 4.8 之前的 fetch 主体，逐字搬出）。
 * 抽成独立函数，好让入口统一计时与记日志；路由逻辑一行未改（只多了一个 /api/metrics 分支）。
 */
async function handlePhraseAdminRetract(request, env, cors) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ status: 'invalid', error: 'method not allowed' }), {
      status: 405,
      headers: { ...cors, 'Content-Type': 'application/json', Allow: 'POST' },
    })
  }

  const token = env && env.METRICS_TOKEN ? String(env.METRICS_TOKEN).trim() : ''
  if (!token) {
    return new Response('Not found', {
      status: 404,
      headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }

  const auth = (request.headers.get('Authorization') || '').trim()
  const match = /^Bearer\s+(.*)$/i.exec(auth)
  const bearer = match ? match[1].trim() : ''
  if (!match || !bearer) {
    return new Response(JSON.stringify({ status: 'unauthorized', error: 'admin token required' }), {
      status: 401,
      headers: { ...cors, 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer realm="phrase-admin"' },
    })
  }

  if (bearer !== token) {
    return new Response(JSON.stringify({ status: 'forbidden', error: 'admin token rejected' }), {
      status: 403,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })
  }

  // 本切片不做 DB，直接 501，等 004b 接入
  return new Response(JSON.stringify({ status: 'invalid', error: 'not implemented' }), {
    status: 501,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

async function handleRequest(request, env, url) {
    // 0.0 止血：CORS 不再用通配，改为按请求回显自家 Origin（见 cors.js）
    const cors = corsFor(request, env)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors })
    }

    // 内部输入 fetch：/api/internal/audio/input-token（005）
    const inputTokenRes = await handleInputToken(request, env)
    if (inputTokenRes !== null) return inputTokenRes

    // 内部 staging 上传：/api/internal/audio/staging-token（W11-3）
    const stagingTokenRes = await handleStagingToken(request, env)
    if (stagingTokenRes !== null) return stagingTokenRes

    // 内部转正：/api/internal/audio/promote（W11-4；service token，staging → 正式）
    const promoteRes = await handleAudioPromote(request, env)
    if (promoteRes !== null) return promoteRes

    // 内部 campaign runner 管理面：/api/internal/audio/campaigns…（W11-7）
    const campaignAdminRes = await handleAudioCampaignAdmin(request, env)
    if (campaignAdminRes !== null) return campaignAdminRes

    // 控制台只读配额：/api/internal/quota（别名 /api/internal/audio/quota；T-20261119-037）
    const quotaRes = await handleAudioQuota(request, env)
    if (quotaRes !== null) return quotaRes

    // 同步端点分发（匹配 /api/sync/*）
    const syncRes = await handleSync(request, env)
    if (syncRes !== null) return syncRes

    // BYO 书体分发（第 16 步 D14）：/api/sync/book/<bookId>
    // OPTIONS 已在最上面答掉（预检落不到下面任何方法判定），且 path 里不含 code（由会话反推）
    const bookRes = await handleBookSync(request, env)
    if (bookRes !== null) return bookRes

    // BYO 音频分发（第 17 步 D17 上传口 ／ 块 C 由服务端直接写进同一套键）：/api/book/<bookId>/audio/*
    const bookAudioRes = await handleBookAudio(request, env)
    if (bookAudioRes !== null) return bookAudioRes

    // 服务端合成分发（第 17 步 块 C）：/api/gen/book/<bookId>（提交 / 状态）
    // 会话闸与 /api/book/* 同一份判定；URL 里不带 code（由会话反推）
    const genRes = await handleAudioGen(request, env)
    if (genRes !== null) return genRes

    // 账号端点分发（匹配 /api/auth/*）
    const authRes = await handleAuth(request, env)
    if (authRes !== null) return authRes

    // 反馈端点分发（第 13 步 · D11）：/api/feedback（提交免登录；列表／改状态用 METRICS_TOKEN）
    const feedbackRes = await handleFeedback(request, env)
    if (feedbackRes !== null) return feedbackRes

    // 运营后台只读（W-18 / M3）：/api/admin/*，独立只读 token（ADMIN_READ_TOKEN）
    const adminRes = await handleAdmin(request, env)
    if (adminRes !== null) return adminRes

    // BYO-OCR 服务端端点（W-16）：/api/ocr/page（会话＋日配额；图像不留存）
    const ocrRes = await handleOcr(request, env)
    if (ocrRes !== null) return ocrRes

    // 词组缓存版本：/api/phrase/config（公开，只回版本号，不含密钥）
    const phraseConfigRes = await handlePhraseConfig(request, env)
    if (phraseConfigRes !== null) return phraseConfigRes

    // 词组运行时云端终判：/api/phrase/resolve（有模型配置才可用；见 phrase.js）
    const phraseRes = await handlePhraseResolve(request, env)
    if (phraseRes !== null) return phraseRes

    // A1 管理端：POST /api/phrase/admin/retract（精确路径；本切片只做路由与鉴权，DB 在 004b 接）
    if (url.pathname === '/api/phrase/admin/retract') {
      const adminHeaders = { ...(cors || {}), 'content-type': 'application/json; charset=utf-8' }
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ status: 'invalid', error: 'method not allowed' }), {
          status: 405,
          headers: { ...adminHeaders, allow: 'POST' },
        })
      }
      const adminToken = typeof env.METRICS_TOKEN === 'string' ? env.METRICS_TOKEN.trim() : ''
      if (!adminToken) {
        // 未配置管理令牌：按路径不存在处理，避免暴露管理端
        return new Response('Not found', {
          status: 404,
          headers: { ...(cors || {}), 'content-type': 'text/plain; charset=utf-8' },
        })
      }
      const authHeader = request.headers.get('authorization') || ''
      const bearer = authHeader.match(/^Bearer[ ]+([^ ]*)$/i)
      const presented = bearer ? bearer[1].trim() : ''
      if (!presented) {
        return new Response(JSON.stringify({ status: 'unauthorized', error: 'admin token required' }), {
          status: 401,
          headers: { ...adminHeaders, 'www-authenticate': 'Bearer realm="phrase-admin"' },
        })
      }
      if (presented !== adminToken) {
        return new Response(JSON.stringify({ status: 'forbidden', error: 'admin token rejected' }), {
          status: 403,
          headers: adminHeaders,
        })
      }
      const operator = (request.headers.get('x-operator') || 'metrics-token').trim().slice(0, 64) || 'metrics-token'
      return await handlePhraseRetract(request, env, cors, operator)
    }

    // 3.1b 修复项 ①：机器可读版本接口（唯一版本源 = worker/src/version.js）。
    // 前端 SW 安装期拿它做一致性握手；CI 也用它核对「前端注入的期望值 == Worker 实际版本」。
    // 不存在 dev / 兜底值：版本源本身就是常量，格式错会让模块加载即抛。
    if (url.pathname === '/version' || url.pathname === '/api/version') {
      if (request.method !== 'GET') {
        return new Response(JSON.stringify({ status: 'invalid', error: 'method not allowed' }), {
          status: 405,
          headers: { ...(cors || {}), 'content-type': 'application/json; charset=utf-8', allow: 'GET' },
        })
      }
      const payload = versionPayload()
      return json(cors, { status: 'ok', ...payload, source: 'worker/src/version.js' }, 200, {
        'cache-control': 'no-store',
        'x-worker-version': payload.version,
      })
    }

    if (url.pathname === '/health') {
      return json(cors, { status: 'ok' })
    }

    // R2 音频代理：/api/audio/<bookId>/<file>
    const audioMatch = url.pathname.match(/^\/api\/audio\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/)
    if (audioMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      const plan = audioRequestPlan(audioMatch[1], audioMatch[2])
      if (plan.action === 'retired' || plan.action === 'notfound') {
        // 404 而不是 403：不告诉外面「这个 key 存在但你看不了」
        return new Response('Not found', { status: 404, headers: cors })
      }
      let key = `${audioMatch[1]}/${audioMatch[2]}`
      if (plan.action === 'mapped') {
        // 版权书的派生物：只给带有效会话的人（Ferrari 1b 的口径），且只加在这一路上
        const userId = await sessionUserId(request, env)
        if (!userId) return new Response('Unauthorized', { status: 401, headers: cors })
        key = plan.key
      }
      const ct = key.endsWith('.mp3') ? 'audio/mpeg' : key.endsWith('.json') ? 'application/json' : 'application/octet-stream'
      const headers = {
        'Content-Type': ct,
        'Cache-Control': 'public, max-age=31536000, immutable',
        // 不声明这个，浏览器根本不会尝试 seek，只会整份下完
        'Accept-Ranges': 'bytes',
        ...cors,
      }
      const rangeHeader = request.headers.get('Range')

      // HEAD 只回元数据。上传校验脚本靠 HEAD 探活，不能让它把整章音频读出来；
      // 而且这里若不接住 HEAD，请求会掉到兜底的 404，校验脚本会误报「全部失败」。
      if (request.method === 'HEAD') {
        const meta = await env.AUDIO.head(key)
        if (!meta) return new Response(null, { status: 404, headers: cors })
        const r = parseRange(rangeHeader, meta.size)
        if (r === 'unsatisfiable') {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'Content-Range': `bytes */${meta.size}` },
          })
        }
        if (r) {
          return new Response(null, {
            status: 206,
            headers: {
              ...headers,
              'Content-Range': `bytes ${r.offset}-${r.offset + r.length - 1}/${meta.size}`,
              'Content-Length': String(r.length),
            },
          })
        }
        return new Response(null, { headers: { ...headers, 'Content-Length': String(meta.size) } })
      }

      // 有 Range 时必须先 head 拿总长：后缀式（bytes=-N）和越界判定都得知道文件多大
      if (rangeHeader) {
        const meta = await env.AUDIO.head(key)
        if (!meta) return new Response('Not found', { status: 404, headers: cors })
        const r = parseRange(rangeHeader, meta.size)
        if (r === 'unsatisfiable') {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'Content-Range': `bytes */${meta.size}` },
          })
        }
        if (r) {
          const obj = await env.AUDIO.get(key, { range: { offset: r.offset, length: r.length } })
          if (!obj || !obj.body) return new Response('Not found', { status: 404, headers: cors })
          return new Response(obj.body, {
            status: 206,
            headers: {
              ...headers,
              'Content-Range': `bytes ${r.offset}-${r.offset + r.length - 1}/${meta.size}`,
              'Content-Length': String(r.length),
            },
          })
        }
        // r === null：语法不认识（多段等）→ 按 RFC 忽略 Range，落到下面回整份 200
      }

      const obj = await env.AUDIO.get(key)
      if (!obj) return new Response('Not found', { status: 404, headers: cors })
      return new Response(obj.body, { headers })
    }

    // 先 decode 再匹配，兼容把撇号编码成 %27 的客户端
    let pathname = url.pathname
    try { pathname = decodeURIComponent(pathname) } catch { /* 非法编码按原样匹配 */ }
    const match = pathname.match(/^\/api\/dict\/([a-zA-Z][a-zA-Z'-]{0,49})$/)
    if (match && request.method === 'GET') {
      const word = match[1].toLowerCase()

      try {
        // 1. D1 缓存
        const cached = await env.DB
          .prepare('SELECT payload FROM dict_cache WHERE word = ?')
          .bind(word)
          .first()
        if (cached) {
          const payload = JSON.parse(cached.payload)
          return json(cors, payload, payload.notFound ? 404 : 200, { 'X-Cache': 'hit' })
        }

        // 2. 限流闸：只有走到这里（缓存未命中、真要去调 M-W）才计数；
        //    D1 缓存命中不烧 M-W 额度，也不受此限（见 ratelimit.js）
        const rl = await takeToken(env, { ip: clientIp(request) })
        if (!rl.allowed) {
          return json(cors, {
            error: rl.scope === 'quota' ? 'daily lookup quota exhausted' : 'too many lookups',
            scope: rl.scope,
          }, 429, { 'Retry-After': String(rl.retryAfter), 'Cache-Control': 'no-store' })
        }

        // 3. 查 M-W API（trim 防御 secret 值里混入的换行/空白）
        const apiKey = (env.MW_API_KEY || '').trim()
        const resp = await fetch(`${MW_API_BASE}${encodeURIComponent(word)}?key=${apiKey}`)
        if (!resp.ok) {
          return json(cors, { error: `M-W API ${resp.status}` }, 502)
        }
        const text = await resp.text()
        let data
        try {
          data = JSON.parse(text)
        } catch {
          // M-W 的鉴权错误是纯文本（"Invalid API key" 等），不是 JSON
          console.error('M-W non-JSON response:', text.slice(0, 100))
          return json(cors, { error: 'M-W API error' }, 502)
        }
        const payload = parseMW(word, data)

        // 4. 写缓存（未收录也缓存，节省 M-W 免费额度；写失败不影响返回）
        try {
          await env.DB
            .prepare('INSERT OR REPLACE INTO dict_cache (word, payload, fetched_at) VALUES (?, ?, ?)')
            .bind(word, JSON.stringify(payload), Date.now())
            .run()
        } catch (e) {
          console.error('D1 write failed:', e.message)
        }

        return json(cors, payload, payload.notFound ? 404 : 200, { 'X-Cache': 'miss' })
      } catch (err) {
        console.error('dict error:', err.message, err.stack)
        return json(cors, { error: 'lookup failed' }, 500)
      }
    }

    // GET /api/metrics —— 只读计数（第 4 步 4.8）。
    // 未配置 METRICS_TOKEN、或令牌不符，一律 404：既不暴露「存在这个端点」，也不外泄任何数据。
    if (url.pathname === '/api/metrics' && request.method === 'GET') {
      return await handleMetrics(request, env, cors)
    }

    return new Response('Not found', { status: 404, headers: cors })
}

/**
 * 只读计数端点：复用现成表算 COUNT（SQL 见 monitor.js 的 metricsQueries），
 * 永不 SELECT 业务行 —— 监控端点不能变成数据导出。令牌 = env.METRICS_TOKEN（secret）。
 */
async function handleMetrics(request, env, cors) {
  const token = (env.METRICS_TOKEN || '').trim()
  const auth = request.headers.get('Authorization') || ''
  if (!token || auth !== `Bearer ${token}`) {
    return new Response('Not found', { status: 404, headers: cors })
  }
  const now = Date.now()
  try {
    const qs = metricsQueries(now)
    const rows = await Promise.all(qs.map(q =>
      (q.binds.length ? env.DB.prepare(q.sql).bind(...q.binds) : env.DB.prepare(q.sql)).first()
    ))
    return json(cors, shapeMetrics(rows, now), 200, { 'Cache-Control': 'no-store' })
  } catch (e) {
    console.error('metrics error:', e.message)
    return json(cors, { error: 'db read failed' }, 500)
  }
}

/** 计时 + 记一行结构化请求日志（第 4 步 4.8）；5xx 走 console.error，便于 CF 侧按级别告警 */
function logRequest(request, url, res, started) {
  try {
    const line = buildLogLine({
      method: request.method,
      path: url.pathname,
      route: routeOf(url.pathname),
      status: res.status,
      ms: Date.now() - started,
      ip: clientIp(request),
    })
    if (res.status >= 500) console.error(line)
    else console.log(line)
  } catch { /* 日志失败绝不影响响应 */ }
}

/**
 * 解析 M-W Collegiate 响应为前端 dictEntry 结构。
 * 词不收录时 M-W 返回字符串数组（拼写建议）。
 */
function parseMW(word, data) {
  if (!Array.isArray(data) || data.length === 0 || typeof data[0] === 'string') {
    return { notFound: true, suggestions: Array.isArray(data) ? data.slice(0, 5) : [] }
  }

  // 取第一个有释义的词条
  const entry = data.find(e => e.shortdef?.length) || data[0]
  const prs = entry.hwi?.prs?.[0]

  let definitions = entry.shortdef || []
  // 纯交叉引用条目（went/saw 等不规则变形）：shortdef 为空，用 cxs 拼 "past tense of go"
  if (!definitions.length && entry.cxs?.length) {
    const cx = entry.cxs[0]
    const targets = (cx.cxtis || []).map(t => t.cxt?.replace(/\*/g, '')).filter(Boolean).join(', ')
    if (cx.cxl && targets) definitions = [`${cx.cxl} ${targets}`]
  }
  // 仍无释义就按未收录处理，避免空释义的 200 被永久缓存
  if (!definitions.length) {
    return { notFound: true, suggestions: [] }
  }

  return {
    lemma: (entry.hwi?.hw || word).replace(/\*/g, ''), // hw 里的 * 是音节分隔符
    phonetic: prs?.mw || '',
    partOfSpeech: entry.fl || '',
    definitions,
    audioUrl: mwAudioUrl(prs?.sound?.audio)
  }
}

/** M-W 音频文件名 → 完整 URL（子目录规则见 dictionaryapi.com 文档） */
function mwAudioUrl(audio) {
  if (!audio) return ''
  let subdir
  if (audio.startsWith('bix')) subdir = 'bix'
  else if (audio.startsWith('gg')) subdir = 'gg'
  else if (/^[^a-zA-Z]/.test(audio)) subdir = 'number'
  else subdir = audio[0]
  return `https://media.merriam-webster.com/audio/prons/en/us/mp3/${subdir}/${audio}.mp3`
}
