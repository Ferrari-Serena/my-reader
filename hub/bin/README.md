# hub/bin · W11 本地音频生成链

这两个脚本运行在 hub 主机（沙箱外），不是浏览器端代码。

## 依赖与环境

| 项 | 默认位置 | 覆盖变量 |
|---|---|---|
| 脚本运行目录 | `~/hub/bin` | — |
| Node 依赖 | `~/hub/bin/node_modules -> ~/hub/library/fw/.repos/my-reader-deps/reader/node_modules` | — |
| my-reader 代码（lib 导入） | `~/hub/library/fw/my-reader` | `MY_READER_REPO` |
| Kokoro 模型 | `~/hub/models/kokoro-82m/onnx-community/Kokoro-82M-v1.0-ONNX` | `KOKORO_MODEL_ROOT` |
| 输入 | `~/hub/_scratch/campaigns/<campaignId>/input/book.json` | `HUB_SCRATCH` |
| 输出（本地 `_archive`） | `~/hub/_archive/audio-campaigns/<campaignId>/<bookId>/` | `HUB_AUDIO_ARCHIVE` |

## 脚本

### `hub-audio-fetch.mjs`（W11-2a）

用 Worker 现签的短时 R2 读凭据取 `books/<code>/<bookId>.json`，落 `input/book.json`；`--delete-after` 用完即删。hub 对 Cloudflare CDN 有 SNI 阻断，脚本固定走 `curl + HTTP/1.1`，并经 `127.0.0.1:7890` 代理重试。

### `hub-audio-campaign.mjs`（W11-2b）

```bash
node hub-audio-campaign.mjs --campaign <id> [--input <book.json>] [--voice am_michael|af_heart] \
  [--max-chapters 60] [--fail-chapter ch-03] [--delete-input] [--out-root <dir>]
```

- 60 章硬上限；断点续跑按 `sha256` 跳过；单章 3 次重试。
- 产物：`manifest.json` / `result.json` / `stats.json` / `ch-*.mp3` / `ch-*.timings.json`。
- 生成侧自 2026-12-27 起走阅读器 v2 **方案 A**（`planSentenceChapter`／`stitchSentenceChapter`：正文按真句子合成、句间 0.15 s；timings 为 v2 ＝ `version:2` ＋ `sentences` ＋ `paragraphs` 兜底）。旧 campaign 产物仍 v1、不回填。
- `result.json.outputs[].path` 相对 `outDir`；`outDir` 在 `result.json` 与 `stats.json` 中给出。
- 不接 R2、不写索引、不打印正文。
- `--fail-chapter` 只用于验收（C3）；`--delete-input` 按设计 §12.4a 清掉输入。

### `hub-audio-uploader.mjs`（W11-3）

```bash
node hub-audio-uploader.mjs --campaign <id> [--book <bk_...>] [--result <path>]
  [--ttl 1800] [--chapter ch-01] [--limit <n>] [--dry-run] [--no-proxy]
```

- 读 `result.json.outputs[]`，校验本地 `sha256`；调 `staging-token` 换临时写凭据。
- `curl`＋SigV4 PUT 到 `staging/<campaignId>/<bookId>/<file>`；单文件最多 3 次。
- 成功后用 `GET Range: bytes=0-0` 校验 `Content-Range`／`ETag`（R2 临时凭据下 HEAD 会 403）。
- 回执写 `upload.json`；只写 staging 桶，不碰正式桶／索引。
- `--test-fail-first <n>` 仅验收用；`--chapter/--limit` 便于单章重传。

### `hub-campaign-runner.mjs`（W11-7）

```bash
node hub-campaign-runner.mjs --once
```

- 列 Worker 的 queued campaign → claim → `fetch`／`generate --chapters`／`upload`／`promote`。
- 单次只处理一条；失败置 `failed`，promote 422/409 由 Worker 置 `blocked`。
- 依赖 Worker 内部接口 `/api/internal/audio/campaigns…`（`INTERNAL_TOKEN`）。
- cron 每 5 分钟，`pgrep` 防重叠：
  `*/5 * * * * pgrep -f "[h]ub-campaign-runner.mjs" >/dev/null || /usr/bin/node ~/hub/bin/hub-campaign-runner.mjs --once >> ~/hub/_dispatch/log/campaign-runner.log 2>&1`

## 部署

```bash
# 在 hub 上
cp hub/bin/hub-audio-{fetch,campaign}.mjs ~/hub/bin/
chmod +x ~/hub/bin/hub-audio-*.mjs
ln -sfn ~/hub/library/fw/.repos/my-reader-deps/reader/node_modules ~/hub/bin/node_modules
# 模型
mv ~/hub/_scratch/kokoro-spike/models ~/hub/models/kokoro-82m
```
