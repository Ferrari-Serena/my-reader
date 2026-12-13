-- W-16 · BYO-OCR 服务端端点：按「用户 × UTC 日」计页
-- 只存计数；不存页图、识别文本、bbox、文档名或内容哈希。
-- 清理：现有 17 3 * * * cron 同批 DELETE WHERE day < date('now','-90 days')（90 天）。

CREATE TABLE IF NOT EXISTS ocr_usage (
  user_id TEXT    NOT NULL,
  day     TEXT    NOT NULL,   -- UTC YYYY-MM-DD
  pages   INTEGER NOT NULL DEFAULT 0,
  bytes   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_ocr_usage_day ON ocr_usage (day);
