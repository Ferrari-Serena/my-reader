# my-reader 运营后台（只读 · W-18 / M3）

一个受 **Cloudflare Access** 保护的只读页面，回答三个问题：

1. 最近 N 天每天注册多少人（Asia/Shanghai 日界，排除已删除账号）；
2. 反馈待办还有多少、最老的是哪几条（只看状态与时间，不看正文）；
3. 核心用量四项（`model_calls`／`rate_429`／`abstain`／`cache_hits`）最近 N 天走势。

## 已拍的 6 条（2026-12-12 Ferrari）

| 决定 | 取值 |
|---|---|
| Access 允许邮箱 | v1 只放 Ferrari 常用邮箱；加人以后在 Cloudflare 点 |
| 注册日界 | Asia/Shanghai（北京 0 点） |
| 反馈 category | 允许看；正文/联系方式/账号标识一律不返回 |
| 已删除账号 | 排除（`deleted_at IS NULL`） |
| M3 上线日 | 目标 2027-01-16（M2 门禁 2027-01-09 后第一个周六，条件“M2 过门”） |
| 令牌 | **独立只读 `ADMIN_READ_TOKEN`**；现役 `METRICS_TOKEN` 不动、不轮换 |

## 文件

```
worker/src/admin.js                  # 三个 GET 的 SQL + 404 闸 + 最小字段
worker/src/index.js                  # 路由：/api/admin/*
worker/verify-admin.mjs              # fixture：鉴权/日界/字段/补 0
admin/index.html                     # 只读页（A 灰阶）
admin/app.js                         # 同源 fetch 三条契约 + 渲染
admin/style.css                      # A 灰阶 token；无外部依赖
admin/functions/api/[[path]].js      # 白名单代理；注入 ADMIN_READ_TOKEN
admin/wrangler.toml                  # Pages 项目 + WORKER_ORIGIN（不含令牌）
admin/.assetsignore                  # 不把 functions/config 当静态件发布
admin/verify-admin.mjs               # 静态件无令牌、只 GET、白名单
```

## 本地验证

```bash
cd worker && node verify-admin.mjs
cd .. && node admin/verify-admin.mjs
cd worker && npm test          # 已把 verify-admin 挂进链
```

## 部署（需要 CF 凭据；本仓不代部署）

1. **Worker**：生成一枚随机 64 hex 只读令牌，设置 secret：
   ```bash
   cd worker
   npx wrangler secret put ADMIN_READ_TOKEN
   npx wrangler deploy
   ```
   **不要**动 `METRICS_TOKEN`（`/api/metrics`、`/api/feedback`、词组撤稿仍在用它）。
2. **Pages**：建项目 `my-reader-admin`，根目录 `admin/`，生产分支 `main`；
   `pages_build_output_dir = "."`，Functions 自动带上。
3. **Pages 环境变量**：
   - `WORKER_ORIGIN=https://my-reader.ferrari11.com`（普通变量）；
   - `ADMIN_READ_TOKEN` 设为 **Secret**（与 Worker 同一值）。
4. **Cloudflare Access**：给 `admin.<my-reader-domain>` 建 self-hosted application；
   Allow → Emails → Ferrari 指定邮箱；会话 ≤24h；不开 bypass；开 audit log。
5. **验收**：
   - 未登录访问后台 → Access 登录页，不是后台内容；
   - 登录后三条请求 200；DevTools → Sources/Network 搜不到令牌／`Bearer`；
   - 直接 `curl <worker>/api/admin/registrations` 无 token → 404；错 token → 404；对 token → 200；
   - 响应 `Cache-Control: no-store`，且不含 `message`／`contact`／`context`／`user_id`／`anon_key`。
6. **回滚**：删 Pages 项目或撤 Access 策略；撤 Worker 的 `ADMIN_READ_TOKEN` 后端点回到 404。
   不影响主站、`/api/metrics`、`/api/feedback`。

## 安全边界

- 令牌只存在于 Worker secret 与 Pages secret；静态 HTML/CSS/JS 不出现。
- Pages Function 只允许三条 GET；查询串只透传 `days`／`limit`；不回传上游响应头（尤其 `Set-Cookie`）。
- 反馈只回 `id`／`category`／`status`／`created_at`／`read_at`／`first_response_at`。
- 后台没有任何写操作、导出、用户明细。
