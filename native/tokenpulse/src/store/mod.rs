//! SQLite 存储：用量事件、会话、读取进度、自报费用快照（表结构见 schema.sql）。
//!
//! 写入只走 [`Store::apply`]：一次扫描读到的所有文件在同一个事务里提交，
//! 事件和读取进度要么一起写进去，要么都不写，中途退出也不会重复计数。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::adapters::{FileCtx, QuotaEvent, Record, ReportedModel, Tokens};
use crate::collector::FileBatch;
use crate::pipeline::pricing::Pricing;
use crate::util::now_ms;

pub mod analytics;
pub mod settings;
pub mod sources;
pub mod views;

const SCHEMA: &str = include_str!("schema.sql");
const SCHEMA_VERSION: &str = "4";

/// 7 个 token 列的合计，列顺序同 [`tokens_at`]。
const SUMS: &str = "COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0), \
                    COALESCE(SUM(reasoning_tokens), 0), COALESCE(SUM(cache_read_tokens), 0), \
                    COALESCE(SUM(cache_write_5m), 0), COALESCE(SUM(cache_write_1h), 0), \
                    COALESCE(SUM(web_search_requests), 0)";

pub struct Store {
    conn: Connection,
    path: PathBuf,
}

/// 一次请求的全部用量字段（导出用）。
#[derive(Debug, Clone)]
pub struct ExportRow {
    /// Unix 毫秒
    pub ts: i64,
    pub agent: String,
    /// log / otel / proxy
    pub source: String,
    pub session_id: String,
    /// 子代理 ID，主线程为空
    pub subagent_id: Option<String>,
    pub project: Option<String>,
    pub model: String,
    pub speed: Option<String>,
    pub service_tier: Option<String>,
    pub tokens: Tokens,
    /// 空表示价格缺失
    pub cost_usd: Option<f64>,
    pub request_id: Option<String>,
}

/// 一个日志文件的读取进度。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cursor {
    pub dev: u64,
    pub inode: u64,
    /// 上次读取时的文件大小
    pub size: u64,
    /// 上次读取时的修改时间（Unix 毫秒，0 表示不知道）
    pub mtime: i64,
    /// 已消费到的位置（最后一个完整行之后）
    pub offset: u64,
    /// 指纹覆盖的开头字节数
    pub head_len: u64,
    /// 开头字节的 FNV-1a
    pub head_hash: u64,
    /// 适配器的解析上下文，下次从断点继续时还原
    pub ctx: FileCtx,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    New,
    Updated,
}

/// 一次入库的变化，给 `tail` 显示用。
#[derive(Debug, Clone)]
pub struct EventRow {
    pub change: Change,
    pub dedupe_key: String,
    pub agent: &'static str,
    pub ts: i64,
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub project: Option<String>,
    pub model: String,
    pub tokens: Tokens,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Default)]
pub struct ApplyStats {
    pub new_events: usize,
    pub updated_events: usize,
    /// 命中已入库请求的行（同一请求的多个内容块、分叉时复制过去的行、重读的行）
    pub duplicate_lines: usize,
    /// 新增请求里模型不在价格表中的
    pub new_missing_price: usize,
    pub snapshots: usize,
    /// 标题新设或改变了的会话数（日志会反复写同一个标题，没变的不算）
    pub titles: usize,
    /// 新增 / 更新的事件，`collect` 为真时才收集
    pub changed: Vec<EventRow>,
    /// 新入库的额度记录数
    pub quota: usize,
    /// 新入库的额度记录，`collect` 为真时才收集
    pub new_quota: Vec<QuotaEvent>,
    /// 日志里读到了之前由 OTLP / 代理补上的请求（请求 ID 相同），删掉补的那条，以日志为准
    pub superseded: usize,
    /// OTLP / 代理报告的请求已经在库里（请求 ID 相同），没有再记
    pub merged: usize,
}

/// 一批要写入的记录：来自一个日志文件，或者来自 OTLP / 代理（没有文件和读取进度）。
pub struct Batch<'a> {
    /// `log` / `otel` / `proxy`
    pub source: &'static str,
    pub agent: &'static str,
    /// 日志文件路径（自报费用快照和读取进度用）
    pub path: Option<&'a str>,
    pub records: &'a [Record],
    pub cursor: Option<&'a Cursor>,
    /// 文件被整体改写，这次是从头重读的
    pub reset: bool,
}

#[derive(Debug, Default, Clone)]
pub struct Totals {
    pub requests: i64,
    pub sessions: i64,
    pub tokens: Tokens,
    /// 有价格的请求的费用合计（价格缺失的不算 0，单独计数）
    pub cost: f64,
    pub missing_price: i64,
}

#[derive(Debug, Default, Clone)]
pub struct ModelTotals {
    pub model: String,
    pub requests: i64,
    pub tokens: Tokens,
    pub cost: f64,
    pub missing_price: i64,
}

/// 一条自报费用快照。
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub path: String,
    pub line_offset: u64,
    pub agent: String,
    pub session_id: String,
    pub effective_ts: Option<i64>,
    pub total_cost_usd: f64,
    pub models: Vec<ReportedModel>,
}

/// 默认数据库位置：`$TOKENPULSE_DB`；否则 `$XDG_DATA_HOME/tokenpulse/usage.db`；
/// 否则 `~/.local/share/tokenpulse/usage.db`。
pub fn default_path() -> PathBuf {
    if let Some(p) = std::env::var_os("TOKENPULSE_DB").filter(|p| !p.is_empty()) {
        return PathBuf::from(p);
    }
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("tokenpulse").join("usage.db")
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("创建目录 {} 失败", dir.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("打开数据库 {} 失败", path.display()))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // journal_mode 会返回一行结果，所以单独用 query_row
        let _mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        conn.execute_batch("PRAGMA synchronous = NORMAL;")?;
        conn.execute_batch(SCHEMA).context("初始化数据库结构失败")?;
        let old: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if old.as_deref() == Some("1") {
            // 版本 1 不解析额度记录：清掉读取进度，下次扫描把日志全部重读一遍补上。
            // 用量按去重键合并、值不变，不会重复计数
            conn.execute_batch("DELETE FROM file_cursors; DELETE FROM reported_costs;")?;
        }
        // 版本 3 给读取进度加了修改时间（原地改写的 JSON 文件靠它发现变化）。
        // 旧数据库补上这一列，值为 0：下次扫描每个文件看一眼开头、记下修改时间，不会重读内容
        let has_mtime = conn
            .prepare("SELECT 1 FROM pragma_table_info('file_cursors') WHERE name = 'mtime'")?
            .exists([])?;
        if !has_mtime {
            conn.execute_batch(
                "ALTER TABLE file_cursors ADD COLUMN mtime INTEGER NOT NULL DEFAULT 0",
            )?;
        }
        // 版本 4 给用量加了请求 ID。Claude Code 的去重键是 `cc:<消息 ID>:<请求 ID>`，
        // 旧数据直接从去重键里取出来（消息 ID 里没有冒号），不用重读日志
        let has_request_id = conn
            .prepare("SELECT 1 FROM pragma_table_info('usage_events') WHERE name = 'request_id'")?
            .exists([])?;
        if !has_request_id {
            conn.execute_batch(
                "BEGIN; ALTER TABLE usage_events ADD COLUMN request_id TEXT; \
                 UPDATE usage_events SET request_id = \
                 NULLIF(substr(dedupe_key, 4 + instr(substr(dedupe_key, 4), ':')), '') \
                 WHERE dedupe_key LIKE 'cc:%'; COMMIT;",
            )?;
        }
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_events_request ON usage_events(request_id) \
             WHERE request_id IS NOT NULL;",
        )?;
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            [SCHEMA_VERSION],
        )?;
        Ok(Self {
            conn,
            path: path.to_path_buf(),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 所有文件的读取进度，键是文件路径。
    pub fn load_cursors(&self) -> Result<HashMap<String, Cursor>> {
        let mut stmt = self.conn.prepare(
            "SELECT path, dev, inode, size, read_offset, head_len, head_hash, ctx_json, mtime \
             FROM file_cursors",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                [
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                ],
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })?;
        let mut out = HashMap::new();
        for row in rows {
            let (path, [dev, inode, size, offset, head_len], hash, ctx, mtime) = row?;
            // 指纹或上下文读不出来就当作新文件从头重读；事件按去重键合并，不会重复计数
            let (Ok(head_hash), Ok(ctx)) = (
                u64::from_str_radix(&hash, 16),
                serde_json::from_str::<FileCtx>(&ctx),
            ) else {
                continue;
            };
            out.insert(
                path,
                Cursor {
                    // 设备号和 inode 按位存成 i64，原样转回
                    dev: dev as u64,
                    inode: inode as u64,
                    size: to_u64(size),
                    mtime,
                    offset: to_u64(offset),
                    head_len: to_u64(head_len),
                    head_hash,
                    ctx,
                },
            );
        }
        Ok(out)
    }

    /// 按 `pricing` 重新计算全部请求的费用，只写回变了的行；记下这次的计价口径。返回改了几行。
    pub fn reprice(&mut self, pricing: &Pricing) -> Result<usize> {
        let version = pricing.version();
        let tx = self.conn.transaction()?;
        let mut changed: Vec<(i64, Option<f64>)> = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT id, model, speed, inference_geo, ts, input_tokens, output_tokens, \
                 reasoning_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, \
                 web_search_requests, cost_usd FROM usage_events",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let model: String = r.get(1)?;
                let speed: Option<String> = r.get(2)?;
                let geo: Option<String> = r.get(3)?;
                let tokens = tokens_at(r, 5)?;
                let old: Option<f64> = r.get(12)?;
                let new = pricing.cost_at(
                    &model,
                    &tokens,
                    speed.as_deref(),
                    geo.as_deref(),
                    Some(r.get(4)?),
                );
                // 同样的输入算出来的是同一个数，按位比较就行
                if new.map(f64::to_bits) != old.map(f64::to_bits) {
                    changed.push((r.get(0)?, new));
                }
            }
        }
        {
            let mut put = tx.prepare(
                "UPDATE usage_events SET cost_usd = ?2, cost_source = ?3, pricing_version = ?4 \
                 WHERE id = ?1",
            )?;
            for (id, cost) in &changed {
                let source = if cost.is_some() {
                    "computed"
                } else {
                    "missing"
                };
                put.execute(params![id, cost, source, version])?;
            }
        }
        tx.execute(
            "INSERT INTO meta (key, value) VALUES ('priced_with', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            [version],
        )?;
        tx.commit()?;
        Ok(changed.len())
    }

    /// 计价口径变了（价格表升级、改了手动价格）就重新计价，返回改了几行；没变时返回 `None`。
    pub fn ensure_priced(&mut self, pricing: &Pricing) -> Result<Option<usize>> {
        let cur: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'priced_with'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if cur.as_deref() == Some(pricing.version()) {
            return Ok(None);
        }
        self.reprice(pricing).map(Some)
    }

    /// 按模型（库里的原名）统计请求数、价格缺失的请求数和最近一次的时间。
    pub fn model_usage(&self) -> Result<Vec<(String, i64, i64, i64)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT model, COUNT(*), COALESCE(SUM(cost_usd IS NULL), 0), MAX(ts) \
             FROM usage_events GROUP BY model",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 清空读取进度和自报快照，下次扫描全部重读（价格表更新后用来重新计价）。
    pub fn reset_progress(&self) -> Result<()> {
        self.conn
            .execute_batch("DELETE FROM file_cursors; DELETE FROM reported_costs;")?;
        Ok(())
    }

    /// 把一次扫描读到的内容写进数据库（同一个事务）。
    ///
    /// 同一请求（去重键相同）再次出现时：各类 token 逐项取最大值，时间取最早的；
    /// 只要在主会话日志里出现过就归主线程（分叉的子代理会把父会话的最后一条消息复制到自己日志的开头）。
    pub fn apply(
        &mut self,
        batches: &[FileBatch],
        pricing: &Pricing,
        collect: bool,
    ) -> Result<ApplyStats> {
        let views: Vec<Batch<'_>> = batches
            .iter()
            .map(|b| Batch {
                source: "log",
                agent: b.agent,
                path: Some(b.path.as_str()),
                records: &b.records,
                cursor: Some(&b.cursor),
                reset: b.reset,
            })
            .collect();
        self.apply_batches(&views, pricing, collect)
    }

    /// 写入 OTLP / 代理收到的记录。同一请求（请求 ID 相同）以日志为准：库里已有的不再记，
    /// 之后日志里读到时删掉这里补的那条。
    pub fn apply_external(
        &mut self,
        source: &'static str,
        records: &[Record],
        pricing: &Pricing,
        collect: bool,
    ) -> Result<ApplyStats> {
        let batch = Batch {
            source,
            agent: "",
            path: None,
            records,
            cursor: None,
            reset: false,
        };
        self.apply_batches(&[batch], pricing, collect)
    }

    pub fn apply_batches(
        &mut self,
        batches: &[Batch<'_>],
        pricing: &Pricing,
        collect: bool,
    ) -> Result<ApplyStats> {
        let mut st = ApplyStats::default();
        let version = pricing.version();
        let now = now_ms();
        let tx = self.conn.transaction()?;
        {
            let mut get_event = tx.prepare_cached(
                "SELECT ts, subagent_id, project, pricing_version, input_tokens, output_tokens, \
                 reasoning_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, \
                 web_search_requests FROM usage_events WHERE dedupe_key = ?1",
            )?;
            let mut put_event = tx.prepare_cached(
                "INSERT INTO usage_events (dedupe_key, ts, agent, source, session_id, subagent_id, \
                 project, model, speed, service_tier, inference_geo, input_tokens, output_tokens, \
                 reasoning_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, \
                 web_search_requests, context_tokens, cost_usd, cost_source, pricing_version, \
                 request_id) \
                 VALUES (?1, ?2, ?3, ?22, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, \
                 ?16, ?17, ?18, ?19, ?20, ?21, ?23) \
                 ON CONFLICT (dedupe_key) DO UPDATE SET ts = excluded.ts, \
                 subagent_id = excluded.subagent_id, project = excluded.project, \
                 input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, \
                 reasoning_tokens = excluded.reasoning_tokens, \
                 cache_read_tokens = excluded.cache_read_tokens, \
                 cache_write_5m = excluded.cache_write_5m, cache_write_1h = excluded.cache_write_1h, \
                 web_search_requests = excluded.web_search_requests, \
                 context_tokens = excluded.context_tokens, cost_usd = excluded.cost_usd, \
                 cost_source = excluded.cost_source, pricing_version = excluded.pricing_version, \
                 request_id = COALESCE(excluded.request_id, usage_events.request_id)",
            )?;
            // 同一请求在别的来源里已经记过（日志优先，其次先到的）
            let mut same_request = tx.prepare_cached(
                "SELECT 1 FROM usage_events WHERE request_id = ?1 AND dedupe_key <> ?2 LIMIT 1",
            )?;
            let mut drop_external = tx.prepare_cached(
                "DELETE FROM usage_events WHERE request_id = ?1 AND source <> 'log'",
            )?;
            let mut put_session = tx.prepare_cached(
                "INSERT INTO sessions (session_id, agent, project, first_ts, last_ts) \
                 VALUES (?1, ?2, ?3, ?4, ?4) \
                 ON CONFLICT (session_id) DO UPDATE SET \
                 project = COALESCE(sessions.project, excluded.project), \
                 first_ts = MIN(COALESCE(sessions.first_ts, excluded.first_ts), excluded.first_ts), \
                 last_ts = MAX(COALESCE(sessions.last_ts, excluded.last_ts), excluded.last_ts)",
            )?;
            // 同一级别的标题后写的覆盖先写的；用户自定义标题（2）不会被 agent 名称（1）覆盖；
            // 标题和级别都没变就不写（返回 0 行），这样才能数出真正有变化的会话
            let mut put_title = tx.prepare_cached(
                "INSERT INTO sessions (session_id, agent, title, title_rank) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT (session_id) DO UPDATE SET title = excluded.title, \
                 title_rank = excluded.title_rank WHERE excluded.title_rank >= sessions.title_rank \
                 AND (sessions.title IS NOT excluded.title OR sessions.title_rank <> excluded.title_rank)",
            )?;
            let mut retitled: HashSet<String> = HashSet::new();
            let mut del_reported =
                tx.prepare_cached("DELETE FROM reported_costs WHERE path = ?1")?;
            let mut put_reported = tx.prepare_cached(
                "INSERT INTO reported_costs (path, line_offset, agent, session_id, effective_ts, \
                 total_cost_usd, has_unknown, models_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT (path, line_offset) DO UPDATE SET agent = excluded.agent, \
                 session_id = excluded.session_id, effective_ts = excluded.effective_ts, \
                 total_cost_usd = excluded.total_cost_usd, has_unknown = excluded.has_unknown, \
                 models_json = excluded.models_json",
            )?;
            // 分叉的子代理日志会原样复制父会话的最后一条消息，同一条额度记录可能出现多次
            let mut put_quota = tx.prepare_cached(
                "INSERT INTO quota_events (agent, limit_type, ts, status, resets_at, used_pct, \
                 window_min, session_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT (agent, limit_type, ts, status) DO NOTHING",
            )?;
            let mut put_cursor = tx.prepare_cached(
                "INSERT INTO file_cursors (path, agent, dev, inode, size, read_offset, head_len, \
                 head_hash, ctx_json, updated_at, mtime) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
                 ON CONFLICT (path) DO UPDATE SET agent = excluded.agent, dev = excluded.dev, \
                 inode = excluded.inode, size = excluded.size, read_offset = excluded.read_offset, \
                 head_len = excluded.head_len, head_hash = excluded.head_hash, \
                 ctx_json = excluded.ctx_json, updated_at = excluded.updated_at, mtime = excluded.mtime",
            )?;

            for b in batches {
                let from_log = b.source == "log";
                if let (true, Some(path)) = (b.reset, b.path) {
                    // 文件被整体改写，快照的行偏移都变了
                    del_reported.execute([path])?;
                }
                for rec in b.records {
                    match rec {
                        Record::Usage(ev) => {
                            let request_id = ev.request_id.as_deref().filter(|r| !r.is_empty());
                            if let (false, Some(rid)) = (from_log, request_id) {
                                if same_request.exists(params![rid, ev.dedupe_key])? {
                                    st.merged += 1;
                                    continue;
                                }
                            }
                            let old = get_event
                                .query_row([&ev.dedupe_key], |r| {
                                    Ok((
                                        r.get::<_, i64>(0)?,
                                        r.get::<_, Option<String>>(1)?,
                                        r.get::<_, Option<String>>(2)?,
                                        r.get::<_, Option<String>>(3)?,
                                        tokens_at(r, 4)?,
                                    ))
                                })
                                .optional()?;
                            let (change, ts, subagent_id, project, tokens) = match old {
                                None => (
                                    Change::New,
                                    ev.ts,
                                    ev.subagent_id.clone(),
                                    ev.project.clone(),
                                    ev.tokens,
                                ),
                                Some((ts0, sub0, proj0, ver0, tok0)) => {
                                    st.duplicate_lines += 1;
                                    let mut tokens = tok0;
                                    tokens.max_merge(&ev.tokens);
                                    let ts = ts0.min(ev.ts);
                                    let subagent_id = if ev.subagent_id.is_none() {
                                        None
                                    } else {
                                        sub0.clone()
                                    };
                                    let project = proj0.clone().or_else(|| ev.project.clone());
                                    if tokens == tok0
                                        && ts == ts0
                                        && subagent_id == sub0
                                        && project == proj0
                                        && ver0.as_deref() == Some(version)
                                    {
                                        continue;
                                    }
                                    (Change::Updated, ts, subagent_id, project, tokens)
                                }
                            };
                            let cost = pricing.cost_at(
                                &ev.model,
                                &tokens,
                                ev.speed.as_deref(),
                                ev.inference_geo.as_deref(),
                                Some(ts),
                            );
                            let cost_source = if cost.is_some() {
                                "computed"
                            } else {
                                "missing"
                            };
                            put_event.execute(params![
                                ev.dedupe_key,
                                ts,
                                ev.agent,
                                ev.session_id,
                                subagent_id,
                                project,
                                ev.model,
                                ev.speed,
                                ev.service_tier,
                                ev.inference_geo,
                                to_i64(tokens.input),
                                to_i64(tokens.output),
                                to_i64(tokens.reasoning),
                                to_i64(tokens.cache_read),
                                to_i64(tokens.cache_write_5m),
                                to_i64(tokens.cache_write_1h),
                                to_i64(tokens.web_search),
                                to_i64(tokens.prompt()),
                                cost,
                                cost_source,
                                version,
                                b.source,
                                request_id,
                            ])?;
                            if let (true, Some(rid)) = (from_log, request_id) {
                                st.superseded += drop_external.execute([rid])?;
                            }
                            put_session.execute(params![ev.session_id, ev.agent, project, ts])?;
                            if change == Change::New {
                                st.new_events += 1;
                                if cost.is_none() {
                                    st.new_missing_price += 1;
                                }
                            } else {
                                st.updated_events += 1;
                            }
                            if collect {
                                st.changed.push(EventRow {
                                    change,
                                    dedupe_key: ev.dedupe_key.clone(),
                                    agent: ev.agent,
                                    ts,
                                    session_id: ev.session_id.clone(),
                                    subagent_id,
                                    project,
                                    model: ev.model.clone(),
                                    tokens,
                                    cost_usd: cost,
                                });
                            }
                        }
                        Record::Title(t) => {
                            if put_title.execute(params![t.session_id, t.agent, t.title, t.rank])?
                                > 0
                            {
                                retitled.insert(t.session_id.clone());
                            }
                        }
                        Record::Reported(c) => {
                            // 快照按文件和行偏移存，只来自日志
                            let Some(path) = b.path else { continue };
                            let models = serde_json::to_string(&c.models)?;
                            put_reported.execute(params![
                                path,
                                to_i64(c.line_offset),
                                c.agent,
                                c.session_id,
                                c.effective_ts,
                                c.total_cost_usd,
                                c.has_unknown_model_cost,
                                models,
                            ])?;
                            st.snapshots += 1;
                        }
                        Record::Quota(q) => {
                            let n = put_quota.execute(params![
                                q.agent,
                                q.limit,
                                q.ts,
                                q.status,
                                q.resets_at,
                                q.used_pct,
                                q.window_min,
                                q.session_id,
                            ])?;
                            if n > 0 {
                                st.quota += 1;
                                if collect {
                                    st.new_quota.push(q.clone());
                                }
                            }
                        }
                    }
                }
                let (Some(path), Some(cur)) = (b.path, b.cursor) else {
                    continue;
                };
                put_cursor.execute(params![
                    path,
                    b.agent,
                    cur.dev as i64,
                    cur.inode as i64,
                    to_i64(cur.size),
                    to_i64(cur.offset),
                    to_i64(cur.head_len),
                    format!("{:016x}", cur.head_hash),
                    serde_json::to_string(&cur.ctx)?,
                    now,
                    cur.mtime,
                ])?;
            }
            st.titles = retitled.len();
        }
        tx.commit()?;
        Ok(st)
    }

    /// `since`（Unix 毫秒）之后的汇总；`None` 表示全部。
    pub fn totals(&self, since: Option<i64>) -> Result<Totals> {
        let sql = format!(
            "SELECT COUNT(*), COUNT(DISTINCT session_id), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE ts >= ?1"
        );
        let t = self
            .conn
            .query_row(&sql, [since.unwrap_or(i64::MIN)], |r| {
                Ok(Totals {
                    requests: r.get(0)?,
                    sessions: r.get(1)?,
                    tokens: tokens_at(r, 2)?,
                    cost: r.get(9)?,
                    missing_price: r.get(10)?,
                })
            })?;
        Ok(t)
    }

    /// 按模型汇总，费用高的在前。
    pub fn by_model(&self, since: Option<i64>) -> Result<Vec<ModelTotals>> {
        let sql = format!(
            "SELECT model, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE ts >= ?1 \
             GROUP BY model ORDER BY 10 DESC, 2 DESC"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map([since.unwrap_or(i64::MIN)], model_totals)?;
        let out = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(out)
    }

    /// 某个会话截至 `until`（含）的按模型汇总，键是模型名。
    pub fn session_model_totals(
        &self,
        session_id: &str,
        until: i64,
    ) -> Result<BTreeMap<String, ModelTotals>> {
        let sql = format!(
            "SELECT model, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events \
             WHERE session_id = ?1 AND ts <= ?2 GROUP BY model"
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(params![session_id, until], model_totals)?;
        let mut out = BTreeMap::new();
        for row in rows {
            let m = row?;
            out.insert(m.model.clone(), m);
        }
        Ok(out)
    }

    /// 某个会话某个模型在 `ts` 之后的前 `limit` 条请求（按时间先后）：(token, 费用)，费用 `None` 表示价格缺失。
    /// 对账时用来对齐快照边界。
    pub fn events_after(
        &self,
        session_id: &str,
        model: &str,
        ts: i64,
        limit: usize,
    ) -> Result<Vec<(Tokens, Option<f64>)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, \
             cache_write_5m, cache_write_1h, web_search_requests, cost_usd FROM usage_events \
             WHERE session_id = ?1 AND model = ?2 AND ts > ?3 ORDER BY ts, id LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![session_id, model, ts, to_i64(limit as u64)], |r| {
            Ok((tokens_at(r, 0)?, r.get::<_, Option<f64>>(7)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 按时间先后逐条读 `[since, until)` 之间的请求（导出用，不一次读进内存）。
    pub fn for_each_event(
        &self,
        since: i64,
        until: i64,
        mut f: impl FnMut(ExportRow) -> Result<()>,
    ) -> Result<()> {
        let mut stmt = self.conn.prepare(
            "SELECT ts, agent, source, session_id, subagent_id, project, model, speed, service_tier, \
             input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_5m, \
             cache_write_1h, web_search_requests, cost_usd, request_id FROM usage_events \
             WHERE ts >= ?1 AND ts < ?2 ORDER BY ts, id",
        )?;
        let mut rows = stmt.query(params![since, until])?;
        while let Some(r) = rows.next()? {
            f(ExportRow {
                ts: r.get(0)?,
                agent: r.get(1)?,
                source: r.get(2)?,
                session_id: r.get(3)?,
                subagent_id: r.get(4)?,
                project: r.get(5)?,
                model: r.get(6)?,
                speed: r.get(7)?,
                service_tier: r.get(8)?,
                tokens: tokens_at(r, 9)?,
                cost_usd: r.get(16)?,
                request_id: r.get(17)?,
            })?;
        }
        Ok(())
    }

    /// 某个会话在 `ts` 之后的请求数。
    pub fn requests_after(&self, session_id: &str, ts: i64) -> Result<i64> {
        let n = self.conn.query_row(
            "SELECT COUNT(*) FROM usage_events WHERE session_id = ?1 AND ts > ?2",
            params![session_id, ts],
            |r| r.get(0),
        )?;
        Ok(n)
    }

    pub fn snapshots(&self) -> Result<Vec<Snapshot>> {
        let mut stmt = self.conn.prepare(
            "SELECT path, line_offset, agent, session_id, effective_ts, total_cost_usd, models_json \
             FROM reported_costs ORDER BY path, line_offset",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                Snapshot {
                    path: r.get(0)?,
                    line_offset: to_u64(r.get(1)?),
                    agent: r.get(2)?,
                    session_id: r.get(3)?,
                    effective_ts: r.get(4)?,
                    total_cost_usd: r.get(5)?,
                    models: Vec::new(),
                },
                r.get::<_, String>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (mut s, json) = row?;
            s.models = serde_json::from_str(&json).with_context(|| {
                format!("快照 {}:{} 的 models_json 格式错误", s.path, s.line_offset)
            })?;
            out.push(s);
        }
        Ok(out)
    }

    /// `since` 之后被限额拒绝的记录，按时间先后：(被拒时间, 重置时间)，只取有重置时间的。
    pub fn quota_hits(&self, agent: &str, limit: &str, since: i64) -> Result<Vec<(i64, i64)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT ts, resets_at FROM quota_events WHERE agent = ?1 AND limit_type = ?2 \
             AND status = 'rejected' AND resets_at IS NOT NULL AND ts >= ?3 ORDER BY ts",
        )?;
        let rows = stmt.query_map(params![agent, limit, since], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 某个 agent 在 [from, to) 的每次请求：(时间, 费用)，按时间先后；价格缺失的按 0 算。
    pub fn cost_series(&self, agent: &str, from: i64, to: i64) -> Result<Vec<(i64, f64)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT ts, COALESCE(cost_usd, 0.0) FROM usage_events \
             WHERE agent = ?1 AND ts >= ?2 AND ts < ?3 ORDER BY ts, id",
        )?;
        let rows = stmt.query_map(params![agent, from, to], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 会话 ID → 会话名称（只含有名称的会话）。
    pub fn session_titles(&self) -> Result<HashMap<String, String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT session_id, title FROM sessions WHERE title IS NOT NULL")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let out = rows.collect::<rusqlite::Result<HashMap<_, _>>>()?;
        Ok(out)
    }
}

/// 列：模型、请求数、7 个 token 合计、费用、价格缺失数。
fn model_totals(r: &Row<'_>) -> rusqlite::Result<ModelTotals> {
    Ok(ModelTotals {
        model: r.get(0)?,
        requests: r.get(1)?,
        tokens: tokens_at(r, 2)?,
        cost: r.get(9)?,
        missing_price: r.get(10)?,
    })
}

/// 从第 `start` 列起依次读 7 个 token 数（顺序同 [`SUMS`]）。
fn tokens_at(r: &Row<'_>, start: usize) -> rusqlite::Result<Tokens> {
    let g = |k: usize| r.get::<_, i64>(start + k).map(to_u64);
    Ok(Tokens {
        input: g(0)?,
        output: g(1)?,
        reasoning: g(2)?,
        cache_read: g(3)?,
        cache_write_5m: g(4)?,
        cache_write_1h: g(5)?,
        web_search: g(6)?,
    })
}

fn to_i64(x: u64) -> i64 {
    i64::try_from(x).unwrap_or(i64::MAX)
}

fn to_u64(x: i64) -> u64 {
    u64::try_from(x).unwrap_or(0)
}
