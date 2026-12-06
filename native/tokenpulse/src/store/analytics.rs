//! 分析页的查询：一段时间内按天、按星期 × 小时、按 agent / 模型 / 项目的汇总。
//! 日期和钟点都按本机时区（SQLite 的 `localtime`，和界面上的时间一致）。

use anyhow::Result;
use rusqlite::params;
use serde::Serialize;

use super::views::{cache_saved, share_row, Share, Sums, TokenDto};
use super::{tokens_at, Store, SUMS};
use crate::pipeline::pricing::Pricing;

/// 项目排行最多返回多少个
const TOP_PROJECTS: i64 = 50;

/// 某天某个 agent 的汇总；没有请求的日子不返回，前端补零。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayRow {
    /// 本地日期 YYYY-MM-DD
    pub day: String,
    pub agent: String,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
}

/// 星期 × 小时的一格（全部 agent 合计）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HourCell {
    /// 0 = 周日
    pub weekday: u8,
    pub hour: u8,
    pub requests: i64,
    pub tokens: TokenDto,
    pub cost: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analytics {
    pub from: i64,
    pub to: i64,
    pub totals: Sums,
    pub days: Vec<DayRow>,
    pub heat: Vec<HourCell>,
    pub by_agent: Vec<Share>,
    pub by_model: Vec<Share>,
    /// 按工作目录；没有目录的请求归到空字符串
    pub by_project: Vec<Share>,
    pub cache_saved: f64,
}

impl Store {
    /// `since` 到现在的分析数据；`since` 为空表示全部。
    pub fn analytics(&self, pricing: &Pricing, since: Option<i64>, now: i64) -> Result<Analytics> {
        let to = now + 1;
        let from = match since {
            Some(t) => t,
            None => self
                .conn
                .query_row("SELECT MIN(ts) FROM usage_events", [], |r| {
                    r.get::<_, Option<i64>>(0)
                })?
                .unwrap_or(now),
        };
        let by_model = self.shares_by("model", from, to, -1)?;
        Ok(Analytics {
            from,
            to: now,
            totals: self.sums(from, to)?,
            days: self.days(from, to)?,
            heat: self.heat(from, to)?,
            by_agent: self.shares_by("agent", from, to, -1)?,
            cache_saved: cache_saved(pricing, &by_model),
            by_model,
            by_project: self.shares_by("COALESCE(project, '')", from, to, TOP_PROJECTS)?,
        })
    }

    fn days(&self, from: i64, to: i64) -> Result<Vec<DayRow>> {
        let sql = format!(
            "SELECT date(ts / 1000, 'unixepoch', 'localtime') AS d, agent, COUNT(*), {SUMS}, \
             COALESCE(SUM(cost_usd), 0.0) FROM usage_events WHERE ts >= ?1 AND ts < ?2 \
             GROUP BY d, agent ORDER BY d, agent"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(params![from, to], |r| {
                Ok(DayRow {
                    day: r.get(0)?,
                    agent: r.get(1)?,
                    requests: r.get(2)?,
                    tokens: TokenDto::from(&tokens_at(r, 3)?),
                    cost: r.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn heat(&self, from: i64, to: i64) -> Result<Vec<HourCell>> {
        let sql = format!(
            "SELECT CAST(strftime('%w', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS w, \
             CAST(strftime('%H', ts / 1000, 'unixepoch', 'localtime') AS INTEGER) AS h, \
             COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0) FROM usage_events \
             WHERE ts >= ?1 AND ts < ?2 GROUP BY w, h ORDER BY w, h"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(params![from, to], |r| {
                Ok(HourCell {
                    weekday: r.get(0)?,
                    hour: r.get(1)?,
                    requests: r.get(2)?,
                    tokens: TokenDto::from(&tokens_at(r, 3)?),
                    cost: r.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// 按 `key`（列名或固定的 SQL 表达式）汇总，费用高的在前；`limit` 为负表示不限。
    fn shares_by(&self, key: &'static str, from: i64, to: i64, limit: i64) -> Result<Vec<Share>> {
        let sql = format!(
            "SELECT {key} AS k, COUNT(*), {SUMS}, COALESCE(SUM(cost_usd), 0.0), \
             COALESCE(SUM(cost_usd IS NULL), 0) FROM usage_events WHERE ts >= ?1 AND ts < ?2 \
             GROUP BY k ORDER BY 10 DESC, 2 DESC LIMIT ?3"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(params![from, to, limit], share_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}
