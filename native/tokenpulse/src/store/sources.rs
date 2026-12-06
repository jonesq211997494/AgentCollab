//! 数据源与设置页的查询：每个 agent 的数据目录和入库情况、数据库信息；
//! agent 自己报告的额度（Codex 日志里的 rate_limits；Claude Code 的由宿主转来）；用到的模型和单价（M3）。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::Store;
use crate::adapters::AdapterInfo;
use crate::pipeline::pricing::{normalize_model, Origin, Pricing, Rates};

/// 一组单价（美元 / 百万 token）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceDto {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
}

impl From<Rates> for PriceDto {
    fn from(r: Rates) -> Self {
        Self {
            input: r.input,
            output: r.output,
            cache_read: r.cache_read,
            cache_write_5m: r.cache_write_5m,
            cache_write_1h: r.cache_write_1h,
        }
    }
}

/// 一个模型（按价格表的规则规范化后的名字）的用量和单价。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPriceRow {
    pub model: String,
    /// 库里出现过的原名（最多 5 个），例如带日期后缀、平台前缀的
    pub names: Vec<String>,
    pub requests: i64,
    /// 价格缺失、没算进费用的请求数
    pub unpriced: i64,
    pub last_ts: Option<i64>,
    /// `manual` 手动价格 / `builtin` 内置价格表 / `missing` 没有价格
    pub origin: &'static str,
    /// 现在用的单价；分档计价的取最低一档；没有价格时为空
    pub price: Option<PriceDto>,
    /// 内置价格表里的单价（有手动价格时对照用）
    pub builtin: Option<PriceDto>,
    /// 内置价格按单次请求的输入量分档（手动价格不分档）
    pub tiered: bool,
}

/// 一个 agent 的数据源。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSource {
    pub id: &'static str,
    pub name: &'static str,
    /// 日志格式已经用真实日志核对过
    pub verified: bool,
    /// 会去找的目录
    pub candidates: Vec<String>,
    /// 实际找到、正在读取的目录
    pub roots: Vec<String>,
    /// 读过的日志文件数
    pub files: i64,
    /// 入库的请求数
    pub events: i64,
    pub first_ts: Option<i64>,
    pub last_ts: Option<i64>,
    pub note: &'static str,
}

impl AgentSource {
    /// 只有说明和目录、还没有入库统计。
    pub fn new(id: &'static str, info: AdapterInfo, roots: &[PathBuf]) -> Self {
        Self {
            id,
            name: info.name,
            verified: info.verified,
            candidates: info
                .candidates
                .iter()
                .map(|p| p.display().to_string())
                .collect(),
            roots: roots.iter().map(|p| p.display().to_string()).collect(),
            files: 0,
            events: 0,
            first_ts: None,
            last_ts: None,
            note: info.note,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub path: String,
    /// 数据库文件加上 WAL、共享内存文件的大小
    pub size_bytes: u64,
    pub events: i64,
    pub sessions: i64,
    pub quota_events: i64,
    pub first_ts: Option<i64>,
    pub last_ts: Option<i64>,
    pub schema_version: String,
    pub pricing_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sources {
    pub agents: Vec<AgentSource>,
    pub db: DbInfo,
}

/// agent 自己报告的额度，每个 (agent, 限额) 取最新一条。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialQuota {
    pub agent: String,
    /// `five_hour` / `seven_day` / 其他
    pub limit: String,
    /// 这条记录的时间（Unix 毫秒）
    pub ts: i64,
    /// 已用比例 0–1
    pub used_pct: f64,
    pub resets_at: Option<i64>,
    pub window_min: Option<i64>,
}

#[derive(Default)]
struct AgentStats {
    files: i64,
    events: i64,
    first_ts: Option<i64>,
    last_ts: Option<i64>,
}

impl Store {
    /// 给 `agents` 填上入库统计，附上数据库信息。
    pub fn sources(&self, mut agents: Vec<AgentSource>, pricing_version: &str) -> Result<Sources> {
        let mut stats: HashMap<String, AgentStats> = HashMap::new();
        {
            let mut stmt = self.conn.prepare(
                "SELECT agent, COUNT(*), MIN(ts), MAX(ts) FROM usage_events GROUP BY agent",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let s = stats.entry(r.get(0)?).or_default();
                s.events = r.get(1)?;
                s.first_ts = r.get(2)?;
                s.last_ts = r.get(3)?;
            }
            let mut stmt = self
                .conn
                .prepare("SELECT agent, COUNT(*) FROM file_cursors GROUP BY agent")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                stats.entry(r.get(0)?).or_default().files = r.get(1)?;
            }
        }
        for a in &mut agents {
            if let Some(s) = stats.get(a.id) {
                a.files = s.files;
                a.events = s.events;
                a.first_ts = s.first_ts;
                a.last_ts = s.last_ts;
            }
        }

        let count = |table: &str| -> Result<i64> {
            Ok(self
                .conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?)
        };
        let schema_version: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let db = DbInfo {
            path: self.path.display().to_string(),
            size_bytes: db_size(&self.path),
            events: stats.values().map(|s| s.events).sum(),
            sessions: count("sessions")?,
            quota_events: count("quota_events")?,
            first_ts: stats.values().filter_map(|s| s.first_ts).min(),
            last_ts: stats.values().filter_map(|s| s.last_ts).max(),
            schema_version: schema_version.unwrap_or_default(),
            pricing_version: pricing_version.to_string(),
        };
        Ok(Sources { agents, db })
    }

    /// 库里用到的模型和手动设置过价格的模型：价格缺失的在前，其余按请求数从多到少。
    pub fn model_prices(&self, pricing: &Pricing) -> Result<Vec<ModelPriceRow>> {
        let mut by_key: BTreeMap<String, ModelPriceRow> = BTreeMap::new();
        let row = |key: String| -> ModelPriceRow {
            let (price, origin) = match pricing.lookup_with_origin(&key) {
                Some((p, Origin::Manual)) => (Some(p.rates_at(0, None).into()), "manual"),
                Some((p, Origin::Builtin)) => (Some(p.rates_at(0, None).into()), "builtin"),
                None => (None, "missing"),
            };
            let table = pricing.lookup_in_table(&key);
            ModelPriceRow {
                model: key,
                names: Vec::new(),
                requests: 0,
                unpriced: 0,
                last_ts: None,
                origin,
                price,
                builtin: table.map(|p| p.rates_at(0, None).into()),
                tiered: table.is_some_and(|p| !p.tiers.is_empty()),
            }
        };
        for (name, requests, unpriced, last_ts) in self.model_usage()? {
            let key = normalize_model(&name);
            let r = by_key.entry(key.clone()).or_insert_with(|| row(key));
            r.requests += requests;
            r.unpriced += unpriced;
            r.last_ts = r.last_ts.max(Some(last_ts));
            if r.names.len() < 5 && name != r.model {
                r.names.push(name);
            }
        }
        for o in &self.settings()?.price_overrides {
            by_key
                .entry(o.model.clone())
                .or_insert_with(|| row(o.model.clone()));
        }
        let mut rows: Vec<ModelPriceRow> = by_key.into_values().collect();
        rows.sort_by(|a, b| {
            (b.unpriced > 0)
                .cmp(&(a.unpriced > 0))
                .then(b.requests.cmp(&a.requests))
                .then(a.model.cmp(&b.model))
        });
        Ok(rows)
    }

    /// 宿主（AgentCollab）转来的额度读数：它运行 Claude Code 时，CLI 在 stream-json 的
    /// `rate_limit_event` 里报告的 5 小时 / 每周已用比例。Claude Code 的日志里没有这些，
    /// 只有被拒那一刻的记录，所以只能由运行 CLI 的程序转过来。`used_pct` 是 0–100。
    /// 同一时刻、同一种额度的重复读数忽略。
    pub fn record_official_quota(
        &self,
        agent: &str,
        limit: &str,
        ts: i64,
        used_pct: f64,
        resets_at: Option<i64>,
        window_min: Option<i64>,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO quota_events (agent, limit_type, ts, status, resets_at, used_pct, \
             window_min, session_id) VALUES (?1, ?2, ?3, 'allowed', ?4, ?5, ?6, NULL) \
             ON CONFLICT (agent, limit_type, ts, status) DO NOTHING",
            params![agent, limit, ts, resets_at, used_pct, window_min],
        )?;
        Ok(())
    }

    /// agent 自己报告的额度：`since` 之后、带已用百分比的记录，每个 (agent, 限额) 取最新一条。
    pub fn official_quotas(&self, since: i64) -> Result<Vec<OfficialQuota>> {
        // SQLite 的 MAX() 聚合里，其他裸列取自 ts 最大的那一行
        let mut stmt = self.conn.prepare_cached(
            "SELECT agent, limit_type, MAX(ts), used_pct, resets_at, window_min FROM quota_events \
             WHERE used_pct IS NOT NULL AND ts >= ?1 GROUP BY agent, limit_type \
             ORDER BY agent, COALESCE(window_min, 0), limit_type",
        )?;
        let rows = stmt.query_map(params![since], |r| {
            Ok(OfficialQuota {
                agent: r.get(0)?,
                limit: r.get(1)?,
                ts: r.get(2)?,
                used_pct: r.get::<_, f64>(3)? / 100.0,
                resets_at: r.get(4)?,
                window_min: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

/// 数据库文件、WAL 和共享内存文件的大小之和（不存在的按 0 算）。
fn db_size(path: &Path) -> u64 {
    let mut total = 0;
    for suffix in ["", "-wal", "-shm"] {
        let mut p = path.as_os_str().to_owned();
        p.push(suffix);
        total += std::fs::metadata(&p).map_or(0, |m| m.len());
    }
    total
}
