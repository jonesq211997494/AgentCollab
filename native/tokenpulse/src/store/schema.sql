-- TokenPulse 数据库结构。说明见 docs/方案-v1.md §5。
-- 版本 1（M0）：用量、会话、读取进度、自报费用；版本 2（M2）：额度记录、设置、预算、提醒记录；
-- 版本 3（M2）：读取进度加修改时间（旧库由 Store::open 补列）。
-- 版本 4（M3）：用量加请求 ID（日志、OTLP、代理三个来源靠它去重；旧库由 Store::open 补列并回填）。

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 每行一次模型请求
CREATE TABLE IF NOT EXISTS usage_events (
  id                  INTEGER PRIMARY KEY,
  dedupe_key          TEXT NOT NULL UNIQUE,   -- agent 前缀 + message_id + request_id
  ts                  INTEGER NOT NULL,       -- Unix 毫秒
  agent               TEXT NOT NULL,
  source              TEXT NOT NULL,          -- log / otel / proxy：同一请求以日志为准
  session_id          TEXT NOT NULL,          -- 用户看到的会话；子代理的用量归到父会话
  subagent_id         TEXT,                   -- 子代理 ID，主线程为 NULL
  project             TEXT,
  model               TEXT NOT NULL,
  speed               TEXT,
  service_tier        TEXT,
  inference_geo       TEXT,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens    INTEGER NOT NULL DEFAULT 0,  -- 已含在 output_tokens 里，单独存只为展示
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_5m      INTEGER NOT NULL DEFAULT 0,
  cache_write_1h      INTEGER NOT NULL DEFAULT 0,
  web_search_requests INTEGER NOT NULL DEFAULT 0,
  context_tokens      INTEGER,                -- 输入总量：输入 + 缓存读 + 缓存写
  cost_usd            REAL,                   -- NULL 表示价格缺失
  cost_source         TEXT NOT NULL,          -- computed / missing
  pricing_version     TEXT,
  request_id          TEXT                    -- 服务端的请求 ID（Anthropic 的 req_…），没有为 NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON usage_events(ts);
CREATE INDEX IF NOT EXISTS idx_events_session ON usage_events(session_id, ts);

CREATE TABLE IF NOT EXISTS sessions (
  session_id  TEXT PRIMARY KEY,
  agent       TEXT NOT NULL,
  project     TEXT,
  title       TEXT,
  title_rank  INTEGER NOT NULL DEFAULT 0,     -- 2 = 用户自定义标题，1 = agent 名称
  first_ts    INTEGER,
  last_ts     INTEGER
);

-- 每个日志文件的读取进度
CREATE TABLE IF NOT EXISTS file_cursors (
  path        TEXT PRIMARY KEY,
  agent       TEXT NOT NULL,
  dev         INTEGER NOT NULL,
  inode       INTEGER NOT NULL,
  size        INTEGER NOT NULL,     -- 上次读取时的文件大小
  read_offset INTEGER NOT NULL,     -- 已消费到的位置（最后一个完整行之后）
  head_len    INTEGER NOT NULL,     -- 指纹覆盖的开头字节数
  head_hash   TEXT NOT NULL,        -- 开头字节的 FNV-1a，用来发现文件被整体改写
  ctx_json    TEXT NOT NULL,        -- 适配器的解析上下文（项目路径、最近事件时间等）
  updated_at  INTEGER NOT NULL,
  mtime       INTEGER NOT NULL DEFAULT 0  -- 上次读取时的修改时间（Unix 毫秒）
);

-- agent 自报的累计费用快照（Claude Code 的 cost-state 行），用于对账
CREATE TABLE IF NOT EXISTS reported_costs (
  path            TEXT NOT NULL,
  line_offset     INTEGER NOT NULL,
  agent           TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  effective_ts    INTEGER,          -- 同一文件里这一行之前最后一条用量事件的时间
  total_cost_usd  REAL NOT NULL,
  has_unknown     INTEGER,
  models_json     TEXT NOT NULL,    -- [{model, tokens, cost_usd}]
  PRIMARY KEY (path, line_offset)
);
CREATE INDEX IF NOT EXISTS idx_reported_session ON reported_costs(session_id);

-- 额度记录：Claude Code 被限额拒绝时的 quotaLimits；以后也存 Codex 的官方已用百分比
CREATE TABLE IF NOT EXISTS quota_events (
  agent       TEXT NOT NULL,
  limit_type  TEXT NOT NULL,          -- five_hour / seven_day ...
  ts          INTEGER NOT NULL,       -- Unix 毫秒
  status      TEXT NOT NULL,          -- rejected ...
  resets_at   INTEGER,                -- 窗口重置时间（Unix 毫秒）
  used_pct    REAL,                   -- 官方给出的已用百分比
  window_min  INTEGER,                -- 窗口长度（分钟）
  session_id  TEXT,
  PRIMARY KEY (agent, limit_type, ts, status)
);

-- 设置：值是 JSON
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 预算规则
CREATE TABLE IF NOT EXISTS budgets (
  id          INTEGER PRIMARY KEY,
  period      TEXT NOT NULL,          -- day / week / month
  scope       TEXT NOT NULL,          -- all / agent / project
  scope_value TEXT,                   -- agent ID 或项目路径；scope = all 时为空
  amount_usd  REAL NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

-- 发出过的提醒。key 唯一：同一件事（某个窗口即将触顶、某个预算本期到 80%）只提醒一次
CREATE TABLE IF NOT EXISTS alert_log (
  id     INTEGER PRIMARY KEY,
  key    TEXT NOT NULL UNIQUE,
  ts     INTEGER NOT NULL,
  kind   TEXT NOT NULL,               -- quota / budget
  level  TEXT NOT NULL,               -- info / warning / critical
  title  TEXT NOT NULL,
  body   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_ts ON alert_log(ts);
