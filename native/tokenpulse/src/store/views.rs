//! 界面用的查询：总览、实时会话、会话列表和详情。
//!
//! 结果直接序列化给前端（字段名 camelCase）。所有"现在"都由调用方传入，方便测试。

use std::collections::HashMap;

use anyhow::Result;
use rusqlite::types::ToSql;
use rusqlite::{params, Row};
use serde::Serialize;

use super::{to_u64, tokens_at, Change, EventRow, Store, SUMS};
use crate::adapters::Tokens;
use crate::pipeline::pricing::{context_window, Pricing};

/// 最后一次请求在这么久以内算"运行中"
pub const RUNNING_MS: i64 = 2 * 60_000;
/// 总览里的"活跃会话"：最近这么久有过请求
pub const ACTIVE_MS: i64 = 30 * 60_000;
const MINUTE: i64 = 60_000;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 86_400_000;

/// 一组 token 数。`cache_write` 是 5 分钟和 1 小时两档之和，`total` = 输入 + 输出 + 缓存读 + 缓存写。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenDto {
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub web_search: u64,
    pub total: u64,
}

impl From<&Tokens> for TokenDto {
    fn from(t: &Tokens) -> Self {
        Self {
            input: t.input,
            output: t.output,
            reasoning: t.reasoning,
            cache_read: t.cache_read,
            cache_write: t.cache_write(),
            web_search: t.web_search,
            total: t.total(),
        }
    }
}

/// 一段时间的汇总。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sums {
    pub requests: i64,
    pub sessions: i64,
    pub tokens: TokenDto,
    pub cost: f64,
    /// 模型不在价格表里、没算进费用的请求数
    pub missing_price: i64,
}

/// 时间桶（小时 / 分钟）× agent 的汇总；空桶不返回，前端补零。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub start: i64,
    pub agent: String,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
}

/// 按 agent 或模型的占比。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub key: String,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
    pub missing_price: i64,
}

/// 一次请求（事件流、推送用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDto {
    pub key: String,
    pub ts: i64,
    pub agent: String,
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub project: Option<String>,
    pub model: String,
    pub tokens: TokenDto,
    pub cost: Option<f64>,
    /// 推送时才有："new" 新请求 / "updated" 已有请求的用量变大了
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<&'static str>,
}

impl From<&EventRow> for EventDto {
    fn from(e: &EventRow) -> Self {
        Self {
            key: e.dedupe_key.clone(),
            ts: e.ts,
            agent: e.agent.to_string(),
            session_id: e.session_id.clone(),
            subagent_id: e.subagent_id.clone(),
            project: e.project.clone(),
            model: e.model.clone(),
            tokens: TokenDto::from(&e.tokens),
            cost: e.cost_usd,
            change: Some(match e.change {
                Change::New => "new",
                Change::Updated => "updated",
            }),
        }
    }
}

/// 一个会话的概况。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBrief {
    pub session_id: String,
    pub agent: String,
    pub project: Option<String>,
    pub title: Option<String>,
    /// 主线程最近一次请求的模型
    pub model: Option<String>,
    /// 用过的模型，按 token 从多到少
    pub models: Vec<String>,
    pub first_ts: i64,
    pub last_ts: i64,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
    pub missing_price: i64,
    /// 子代理个数
    pub subagents: i64,
    /// 主线程最近一次请求的输入总量（输入 + 缓存读 + 缓存写），也就是当前上下文占用
    pub context: Option<u64>,
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub now: i64,
    pub day_start: i64,
    /// 数据库里最早一条请求的时间；没有任何数据时为空（首次导入前）
    pub first_ts: Option<i64>,
    pub today: Sums,
    /// 昨天同一时段（昨天 0 点到"现在 − 24 小时"）
    pub yesterday: Sums,
    /// 今天每小时
    pub hourly: Vec<Bucket>,
    /// 近 60 分钟每分钟（含当前分钟），第一个桶从 `minute_start` 开始
    pub minute_start: i64,
    pub minutes: Vec<Bucket>,
    /// 近 3 分钟的汇总，前端除以 3 得到每分钟速率
    pub last3m: Sums,
    pub by_agent: Vec<Share>,
    pub by_model: Vec<Share>,
    /// 今天的缓存读取如果按输入价计费要多花的钱（估算，不含 fast 等倍率）
    pub cache_saved: f64,
    /// 最近 30 分钟有请求的会话（整个会话的累计）
    pub active: Vec<SessionBrief>,
    pub recent: Vec<EventDto>,
}

/// 一个会话里一次请求的大小，实时页的迷你柱图用。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestBar {
    pub ts: i64,
    pub tokens: u64,
    pub output: u64,
    pub cost: Option<f64>,
    pub subagent: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    #[serde(flatten)]
    pub brief: SessionBrief,
    /// 最近的请求（按时间先后）
    pub recent: Vec<RequestBar>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub now: i64,
    /// 近 3 分钟的汇总，前端除以 3 得到每分钟速率
    pub last3m: Sums,
    /// 当前这一分钟（还在累计）
    pub minute: Sums,
    pub today: Sums,
    pub sessions: Vec<LiveSession>,
    pub events: Vec<EventDto>,
}

/// 会话里的一条线程：主线程（`subagent_id` 为空）或一个子代理。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRow {
    pub subagent_id: Option<String>,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
    pub first_ts: i64,
    pub last_ts: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestRow {
    pub ts: i64,
    pub model: String,
    pub subagent_id: Option<String>,
    pub tokens: TokenDto,
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub brief: SessionBrief,
    pub by_model: Vec<Share>,
    pub threads: Vec<ThreadRow>,
    /// 全部请求，按时间先后
    pub request_rows: Vec<RequestRow>,
}

/// 选会话的方式
enum Pick<'a> {
    /// 时间范围内有请求的会话，只汇总范围内的请求
    Range(i64),
    /// 这个时间之后有请求的会话，汇总整个会话
    ActiveSince(i64),
    One(&'a str),
}

impl Store {
    /// 总览页的全部数据。`day_start` 是今天本地 0 点。
    pub fn overview(&self, pricing: &Pricing, now: i64, day_start: i64) -> Result<Overview> {
        let end = now + 1;
        let minute_start = now - now.rem_euclid(MINUTE) - 59 * MINUTE;
        let by_model = self.shares("model", day_start, end)?;
        let cache_saved = cache_saved(pricing, &by_model);
        Ok(Overview {
            now,
            day_start,
            first_ts: self
                .conn
                .query_row("SELECT MIN(ts) FROM usage_events", [], |r| r.get(0))?,
            today: self.sums(day_start, end)?,
            yesterday: self.sums(day_start - DAY, end - DAY)?,
            hourly: self.buckets(day_start, HOUR, end)?,
            minute_start,
            minutes: self.buckets(minute_start, MINUTE, end)?,
            last3m: self.sums(now - 3 * MINUTE, end)?,
            by_agent: self.shares("agent", day_start, end)?,
            by_model,
            cache_saved,
            active: self.briefs(Pick::ActiveSince(now - ACTIVE_MS))?,
            recent: self.recent_events(30)?,
        })
    }

    /// 实时页：最近 `window_ms` 内有请求的会话（最多 `limit` 个，按最近活动排序）和最近 200 条请求。
    pub fn live(&self, now: i64, day_start: i64, window_ms: i64, limit: usize) -> Result<Live> {
        let end = now + 1;
        let mut briefs = self.briefs(Pick::ActiveSince(now - window_ms))?;
        briefs.truncate(limit);
        let mut sessions = Vec::with_capacity(briefs.len());
        for brief in briefs {
            let recent = self.request_bars(&brief.session_id, 40)?;
            sessions.push(LiveSession { brief, recent });
        }
        Ok(Live {
            now,
            last3m: self.sums(now - 3 * MINUTE, end)?,
            minute: self.sums(now - now.rem_euclid(MINUTE), end)?,
            today: self.sums(day_start, end)?,
            sessions,
            events: self.recent_events(200)?,
        })
    }

    /// 会话列表：`since` 之后有请求的会话，只汇总这段时间的用量；`None` 表示全部。按最近活动排序。
    pub fn session_list(&self, since: Option<i64>) -> Result<Vec<SessionBrief>> {
        self.briefs(Pick::Range(since.unwrap_or(i64::MIN)))
    }

    /// 会话详情；会话不存在时返回 `None`。
    pub fn session_detail(&self, session_id: &str) -> Result<Option<SessionDetail>> {
        let Some(brief) = self.briefs(Pick::One(session_id))?.into_iter().next() else {
            return Ok(None);
        };
        let sql = format!(
            "SELECT model, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE session_id = ?1 \
             GROUP BY model ORDER BY 10 DESC, 2 DESC"
        );
        let by_model = self
            .conn
            .prepare_cached(&sql)?
            .query_map([session_id], share_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let sql = format!(
            "SELECT subagent_id, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), MIN(ts), MAX(ts) \
             FROM usage_events WHERE session_id = ?1 GROUP BY subagent_id \
             ORDER BY subagent_id IS NOT NULL, MIN(ts)"
        );
        let threads = self
            .conn
            .prepare_cached(&sql)?
            .query_map([session_id], |r| {
                Ok(ThreadRow {
                    subagent_id: r.get(0)?,
                    requests: r.get(1)?,
                    tokens: TokenDto::from(&tokens_at(r, 2)?),
                    cost: r.get(9)?,
                    first_ts: r.get(10)?,
                    last_ts: r.get(11)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let request_rows = self
            .conn
            .prepare_cached(
                "SELECT ts, model, subagent_id, input_tokens, output_tokens, reasoning_tokens, \
                 cache_read_tokens, cache_write_5m, cache_write_1h, web_search_requests, cost_usd \
                 FROM usage_events WHERE session_id = ?1 ORDER BY ts, id",
            )?
            .query_map([session_id], |r| {
                Ok(RequestRow {
                    ts: r.get(0)?,
                    model: r.get(1)?,
                    subagent_id: r.get(2)?,
                    tokens: TokenDto::from(&tokens_at(r, 3)?),
                    cost: r.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Some(SessionDetail {
            brief,
            by_model,
            threads,
            request_rows,
        }))
    }

    /// 最近的 `limit` 条请求，新的在前。
    pub fn recent_events(&self, limit: usize) -> Result<Vec<EventDto>> {
        self.events_since(None, limit)
    }

    /// `since`（Unix 毫秒，不含）之后的请求，新的在前，最多 `limit` 条；`None` 表示不限时间。
    pub fn events_since(&self, since: Option<i64>, limit: usize) -> Result<Vec<EventDto>> {
        let rows = self
            .conn
            .prepare_cached(
                "SELECT dedupe_key, ts, agent, session_id, subagent_id, project, model, \
                 input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_5m, \
                 cache_write_1h, web_search_requests, cost_usd \
                 FROM usage_events WHERE ts > ?2 ORDER BY ts DESC, id DESC LIMIT ?1",
            )?
            .query_map(
                params![limit_param(limit), since.unwrap_or(i64::MIN)],
                |r| {
                    Ok(EventDto {
                        key: r.get(0)?,
                        ts: r.get(1)?,
                        agent: r.get(2)?,
                        session_id: r.get(3)?,
                        subagent_id: r.get(4)?,
                        project: r.get(5)?,
                        model: r.get(6)?,
                        tokens: TokenDto::from(&tokens_at(r, 7)?),
                        cost: r.get(14)?,
                        change: None,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// [from, to) 的汇总。
    pub(super) fn sums(&self, from: i64, to: i64) -> Result<Sums> {
        let sql = format!(
            "SELECT COUNT(*), COUNT(DISTINCT session_id), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE ts >= ?1 AND ts < ?2"
        );
        let s = self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![from, to], |r| {
                Ok(Sums {
                    requests: r.get(0)?,
                    sessions: r.get(1)?,
                    tokens: TokenDto::from(&tokens_at(r, 2)?),
                    cost: r.get(9)?,
                    missing_price: r.get(10)?,
                })
            })?;
        Ok(s)
    }

    /// [from, to) 按 `width` 分桶、再按 agent 拆开；空桶不返回。
    fn buckets(&self, from: i64, width: i64, to: i64) -> Result<Vec<Bucket>> {
        let sql = format!(
            "SELECT (ts - ?1) / ?2 AS b, agent, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0) \
             FROM usage_events WHERE ts >= ?1 AND ts < ?3 GROUP BY b, agent ORDER BY b, agent"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(params![from, width, to], |r| {
                Ok(Bucket {
                    start: from + r.get::<_, i64>(0)? * width,
                    agent: r.get(1)?,
                    requests: r.get(2)?,
                    tokens: TokenDto::from(&tokens_at(r, 3)?),
                    cost: r.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// [from, to) 按 agent 或模型汇总，费用高的在前。
    fn shares(&self, column: &'static str, from: i64, to: i64) -> Result<Vec<Share>> {
        debug_assert!(matches!(column, "agent" | "model"));
        let sql = format!(
            "SELECT {column}, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE ts >= ?1 AND ts < ?2 \
             GROUP BY {column} ORDER BY 10 DESC, 2 DESC"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(params![from, to], share_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// 会话概况，按最近活动排序。
    fn briefs(&self, pick: Pick<'_>) -> Result<Vec<SessionBrief>> {
        let (filter, arg): (&str, Box<dyn ToSql>) = match pick {
            Pick::Range(since) => ("e.ts >= ?1", Box::new(since)),
            Pick::ActiveSince(since) => (
                "e.session_id IN (SELECT DISTINCT session_id FROM usage_events WHERE ts >= ?1)",
                Box::new(since),
            ),
            Pick::One(id) => ("e.session_id = ?1", Box::new(id.to_string())),
        };
        let sql = format!(
            "SELECT e.session_id, MIN(e.agent), MAX(COALESCE(s.project, e.project)), MAX(s.title), \
             MIN(e.ts), MAX(e.ts), COUNT(*), {SUMS}, COALESCE(SUM(e.cost_usd), 0.0), \
             COALESCE(SUM(e.cost_usd IS NULL), 0), COUNT(DISTINCT e.subagent_id) \
             FROM usage_events e LEFT JOIN sessions s ON s.session_id = e.session_id \
             WHERE {filter} GROUP BY e.session_id ORDER BY MAX(e.ts) DESC"
        );
        let mut out: Vec<SessionBrief> = self
            .conn
            .prepare_cached(&sql)?
            .query_map([&arg], |r| {
                Ok(SessionBrief {
                    session_id: r.get(0)?,
                    agent: r.get(1)?,
                    project: r.get(2)?,
                    title: r.get(3)?,
                    model: None,
                    models: Vec::new(),
                    first_ts: r.get(4)?,
                    last_ts: r.get(5)?,
                    requests: r.get(6)?,
                    tokens: TokenDto::from(&tokens_at(r, 7)?),
                    cost: r.get(14)?,
                    missing_price: r.get(15)?,
                    subagents: r.get(16)?,
                    context: None,
                    context_window: None,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if out.is_empty() {
            return Ok(out);
        }

        // 每个会话用过的模型（按 token 从多到少），以及主线程最近一次请求的模型和上下文
        let mut models: HashMap<String, Vec<String>> = HashMap::new();
        let mut stmt = self.conn.prepare_cached(&format!(
            "SELECT e.session_id, e.model FROM usage_events e WHERE {filter} \
             GROUP BY e.session_id, e.model \
             ORDER BY e.session_id, SUM(e.input_tokens + e.output_tokens + e.cache_read_tokens \
             + e.cache_write_5m + e.cache_write_1h) DESC"
        ))?;
        for row in stmt.query_map([&arg], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })? {
            let (sid, model) = row?;
            models.entry(sid).or_default().push(model);
        }
        let mut latest = self.conn.prepare_cached(
            "SELECT model, input_tokens + cache_read_tokens + cache_write_5m + cache_write_1h \
             FROM usage_events WHERE session_id = ?1 AND subagent_id IS NULL \
             ORDER BY ts DESC, id DESC LIMIT 1",
        )?;
        for b in &mut out {
            b.models = models.remove(&b.session_id).unwrap_or_default();
            let last: Option<(String, i64)> = latest
                .query_row([&b.session_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map(Some)
                .or_else(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    e => Err(e),
                })?;
            if let Some((model, ctx)) = last {
                b.context_window = context_window(&model);
                b.context = Some(to_u64(ctx));
                b.model = Some(model);
            } else {
                b.model = b.models.first().cloned();
            }
        }
        Ok(out)
    }

    fn request_bars(&self, session_id: &str, limit: usize) -> Result<Vec<RequestBar>> {
        let mut bars = self
            .conn
            .prepare_cached(
                "SELECT ts, input_tokens + output_tokens + cache_read_tokens + cache_write_5m \
                 + cache_write_1h, output_tokens, cost_usd, subagent_id IS NOT NULL \
                 FROM usage_events WHERE session_id = ?1 ORDER BY ts DESC, id DESC LIMIT ?2",
            )?
            .query_map(params![session_id, limit_param(limit)], |r| {
                Ok(RequestBar {
                    ts: r.get(0)?,
                    tokens: to_u64(r.get(1)?),
                    output: to_u64(r.get(2)?),
                    cost: r.get(3)?,
                    subagent: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        bars.reverse();
        Ok(bars)
    }
}

/// 缓存读取省下的钱：这些 token 如果按普通输入价计费要多花多少。`by_model` 是按模型的汇总。
pub(super) fn cache_saved(pricing: &Pricing, by_model: &[Share]) -> f64 {
    by_model
        .iter()
        .filter_map(|m| {
            let r = pricing.lookup(&m.key)?.rates_for(0);
            Some(m.tokens.cache_read as f64 * (r.input - r.cache_read).max(0.0) / 1e6)
        })
        .sum()
}

/// 查询列依次是：分组键、请求数、7 列 token（[`SUMS`]）、费用、缺价请求数。
pub(super) fn share_row(r: &Row<'_>) -> rusqlite::Result<Share> {
    Ok(Share {
        key: r.get(0)?,
        requests: r.get(1)?,
        tokens: TokenDto::from(&tokens_at(r, 2)?),
        cost: r.get(9)?,
        missing_price: r.get(10)?,
    })
}

fn limit_param(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}
