//! 一页纸的当前状态（M3）：今日用量、近 5 分钟速率、Claude 5 小时额度、预算进度。
//!
//! 托盘、悬浮窗、本地 API（GNOME 顶栏扩展、脚本）都用它，几处显示的数字保持一致。
//! 金额一律是美元，`currency` / `cny_rate` 只是告诉调用方怎么显示。

use anyhow::Result;
use serde::Serialize;

use crate::quota;
use crate::store::settings::Settings;
use crate::store::Store;
use crate::util::local_day_start_ms;

/// 速率按最近这么久平均
pub const RATE_WINDOW_MS: i64 = 5 * 60_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub version: &'static str,
    /// Unix 毫秒
    pub now: i64,
    /// 显示货币（`USD` / `CNY`）和汇率；金额字段都是美元
    pub currency: String,
    pub cny_rate: f64,
    pub today: Today,
    pub rate: Rate,
    /// Claude 订阅的 5 小时窗口；从来没有用过 Claude Code 时为空
    pub quota: Option<QuotaBrief>,
    pub budgets: Vec<BudgetBrief>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Today {
    pub cost: f64,
    pub tokens: u64,
    pub requests: i64,
    pub sessions: i64,
    /// 价格缺失的请求数（不计入 `cost`）
    pub missing_price: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rate {
    /// 近 5 分钟平均
    pub tokens_per_min: f64,
    pub cost_per_min: f64,
    /// 近 5 分钟有请求的会话数
    pub active_sessions: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBrief {
    /// `idle` / `active` / `limited`
    pub state: &'static str,
    /// 当前窗口已用（美元，按 API 价格折算）
    pub used: Option<f64>,
    /// 上限：手动设置的，或者按触顶记录估算的中位数
    pub cap: Option<f64>,
    /// `manual` / `estimate` / `none`
    pub cap_source: &'static str,
    /// 0–1，可能超过 1
    pub used_pct: Option<f64>,
    /// 按当前速率预计用完的时间
    pub eta: Option<i64>,
    /// 当前窗口的重置时间
    pub resets_at: Option<i64>,
    /// 已经用超过估计的上限却还没被拒
    pub over_cap: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetBrief {
    pub id: Option<i64>,
    /// `day` / `week` / `month`
    pub period: String,
    /// `all` / `agent` / `project`
    pub scope: String,
    pub scope_value: Option<String>,
    pub amount_usd: f64,
    pub spent: f64,
    /// 0–1，可能超过 1
    pub pct: f64,
}

/// 现在的状态。`quota` 给了就直接用（托盘每 5 秒算一次），不给就现算。
pub fn build(
    store: &Store,
    settings: &Settings,
    now: i64,
    quota: Option<&quota::Status>,
) -> Result<Summary> {
    let t = store.totals(Some(local_day_start_ms(0)))?;
    let recent = store.totals(Some(now - RATE_WINDOW_MS))?;
    let minutes = RATE_WINDOW_MS as f64 / 60_000.0;
    let loaded;
    let status = match quota {
        Some(q) => Some(q),
        None => {
            loaded = quota::load(store, now, &quota::Options::from(settings))?;
            Some(&loaded)
        }
    };
    let quota = status
        .filter(|q| !(q.state == "idle" && q.history.is_empty()))
        .map(|q| QuotaBrief {
            state: q.state,
            used: q.window.as_ref().map(|w| w.used),
            cap: q.cap,
            cap_source: q.cap_source,
            used_pct: q.used_pct,
            eta: q.eta,
            resets_at: q.window.as_ref().map(|w| w.end),
            over_cap: q.over_cap,
        });
    let budgets = store
        .budget_views(now)?
        .into_iter()
        .filter(|b| b.budget.enabled)
        .map(|b| BudgetBrief {
            id: b.budget.id,
            pct: if b.budget.amount_usd > 0.0 {
                b.spent / b.budget.amount_usd
            } else {
                0.0
            },
            period: b.budget.period,
            scope: b.budget.scope,
            scope_value: b.budget.scope_value,
            amount_usd: b.budget.amount_usd,
            spent: b.spent,
        })
        .collect();
    Ok(Summary {
        version: env!("CARGO_PKG_VERSION"),
        now,
        currency: settings.currency.clone(),
        cny_rate: settings.cny_rate,
        today: Today {
            cost: t.cost,
            tokens: t.tokens.total(),
            requests: t.requests,
            sessions: t.sessions,
            missing_price: t.missing_price,
        },
        rate: Rate {
            tokens_per_min: recent.tokens.total() as f64 / minutes,
            cost_per_min: recent.cost / minutes,
            active_sessions: recent.sessions,
        },
        quota,
        budgets,
    })
}
