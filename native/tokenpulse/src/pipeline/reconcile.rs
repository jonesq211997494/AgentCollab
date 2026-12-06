//! 对账：TokenPulse 算出的费用 vs agent 自报的累计费用（Claude Code 的 cost-state）。
//!
//! 分两层：
//! 1. 价格核对：拿快照里记录的 token 数套我们的价格表，和它自报的费用比，验证计价引擎。
//! 2. 覆盖核对：每个会话取最后一次快照，日志里的请求只算到快照生效时间为止，逐模型比较：
//!    - 一致：各类 token 完全相同
//!    - 日志少于自报：agent 发了请求，但没写进会话日志（例如后台请求）
//!    - 快照不完整：日志里的请求比快照多（旧版本没写快照、进程没正常退出就漏了最后一次）
//!    - 两边各有多：不计入偏差
//!
//! 快照本身没有时间戳，生效时间取它之前最后一条请求的时间；但 Claude Code 偶尔先写快照、
//! 后写刚完成的请求。所以"日志少于自报"时会往后看最多 [`ALIGN_WINDOW`] 条同模型请求：
//! 加上前 k 条后各类 token 完全一致，就认定这 k 条已经算在快照里（对齐边界，不是估算）。

use std::collections::{BTreeMap, BTreeSet, HashMap};

use anyhow::Result;

use crate::adapters::Tokens;
use crate::pipeline::pricing::Pricing;
use crate::store::{Snapshot, Store};

/// 对齐快照边界时最多往后看几条请求
pub const ALIGN_WINDOW: usize = 20;

#[derive(Debug, Default)]
pub struct PriceCheck {
    /// 参与核对的（会话 × 模型）条目数
    pub checked: usize,
    /// 偏差小于百万分之一的条目数
    pub matched: usize,
    pub max_rel_diff: f64,
    /// 跳过的条目：模型 → (条数, 原因)
    pub skipped: BTreeMap<String, (usize, &'static str)>,
    /// 不一致的条目：(模型, 自报, 计算)
    pub mismatches: Vec<(String, f64, f64)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Status {
    Exact,
    LogLess,
    SnapshotIncomplete,
    Mixed,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Status::Exact => "一致",
            Status::LogLess => "日志少于自报",
            Status::SnapshotIncomplete => "快照不完整",
            Status::Mixed => "两边各有多",
        }
    }

    pub fn note(self) -> &'static str {
        match self {
            Status::Exact => "各类 token 完全相同",
            Status::LogLess => "有请求没写进会话日志",
            Status::SnapshotIncomplete => "快照漏了请求（旧版本、进程未正常退出），不计入偏差",
            Status::Mixed => "不计入偏差",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ModelCheck {
    pub model: String,
    pub status: Status,
    pub reported: Tokens,
    pub reported_cost: f64,
    pub logged: Tokens,
    pub logged_cost: f64,
    pub logged_requests: i64,
    pub missing_price: i64,
    /// 快照点之后才写进日志、但已算在快照里的请求数（逐类 token 完全对上才对齐，见模块说明）
    pub aligned: usize,
}

#[derive(Debug, Clone)]
pub struct SessionCheck {
    pub session_id: String,
    pub title: Option<String>,
    pub snapshots: usize,
    pub effective_ts: Option<i64>,
    /// 快照生效之后又发生的请求数（不参与比较）
    pub requests_after: i64,
    pub models: Vec<ModelCheck>,
}

/// 一个模型在"日志少于自报"的条目里缺了多少（自报 − 日志）
#[derive(Debug, Default, Clone)]
pub struct Gap {
    pub model: String,
    /// 涉及的（会话 × 模型）条目数
    pub entries: usize,
    /// 缓存写合并记在 `cache_write_5m`：快照和旧日志的 5 分钟 / 1 小时拆分不一定一致，和 `compare` 口径相同
    pub tokens: Tokens,
    pub cost: f64,
}

#[derive(Debug, Default)]
pub struct Report {
    pub pricing_version: String,
    pub price: PriceCheck,
    pub sessions: Vec<SessionCheck>,
    /// 快照里没有费用、日志里也没有对应请求的会话数
    pub empty_sessions: usize,
}

impl Report {
    /// 按状态汇总：(条目数, 自报费用, 日志费用)
    pub fn by_status(&self) -> BTreeMap<Status, (usize, f64, f64)> {
        let mut m = BTreeMap::new();
        for s in &self.sessions {
            for x in &s.models {
                let e = m.entry(x.status).or_insert((0, 0.0, 0.0));
                e.0 += 1;
                e.1 += x.reported_cost;
                e.2 += x.logged_cost;
            }
        }
        m
    }

    /// 快照完整的部分（一致 + 日志少于自报）：(自报费用, 日志费用)
    pub fn coverage(&self) -> Option<(f64, f64)> {
        let (mut reported, mut logged) = (0.0, 0.0);
        for s in &self.sessions {
            for x in &s.models {
                if matches!(x.status, Status::Exact | Status::LogLess) {
                    reported += x.reported_cost;
                    logged += x.logged_cost;
                }
            }
        }
        (reported > 0.0).then_some((reported, logged))
    }

    /// 对齐了快照边界的条目：(条目数, 对齐的请求数)
    pub fn aligned(&self) -> (usize, usize) {
        self.sessions
            .iter()
            .flat_map(|s| &s.models)
            .filter(|m| m.aligned > 0)
            .fold((0, 0), |(n, k), m| (n + 1, k + m.aligned))
    }

    /// "日志少于自报"的差额按模型汇总，费用差额大的在前：看缺的是哪个模型、哪类 token
    pub fn gaps(&self) -> Vec<Gap> {
        let mut m: BTreeMap<&str, Gap> = BTreeMap::new();
        for s in &self.sessions {
            for x in s.models.iter().filter(|x| x.status == Status::LogLess) {
                let g = m.entry(x.model.as_str()).or_insert_with(|| Gap {
                    model: x.model.clone(),
                    ..Gap::default()
                });
                let (r, l) = (&x.reported, &x.logged);
                g.entries += 1;
                g.tokens.input += r.input.saturating_sub(l.input);
                g.tokens.output += r.output.saturating_sub(l.output);
                g.tokens.cache_read += r.cache_read.saturating_sub(l.cache_read);
                g.tokens.cache_write_5m += r.cache_write().saturating_sub(l.cache_write());
                g.tokens.web_search += r.web_search.saturating_sub(l.web_search);
                g.cost += x.reported_cost - x.logged_cost;
            }
        }
        let mut v: Vec<Gap> = m.into_values().collect();
        v.sort_by(|a, b| b.cost.total_cmp(&a.cost));
        v
    }
}

pub fn run(store: &Store, pricing: &Pricing) -> Result<Report> {
    let snaps = store.snapshots()?;
    let titles = store.session_titles()?;
    let mut report = Report {
        pricing_version: pricing.version().to_string(),
        ..Report::default()
    };
    check_prices(&snaps, pricing, &mut report.price);

    // 每个会话取最后一次快照：生效时间最晚的；相同则取文件里靠后的
    let mut latest: BTreeMap<&str, &Snapshot> = BTreeMap::new();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for s in &snaps {
        *counts.entry(s.session_id.as_str()).or_default() += 1;
        let e = latest.entry(s.session_id.as_str()).or_insert(s);
        if (s.effective_ts, s.path.as_str(), s.line_offset)
            > (e.effective_ts, e.path.as_str(), e.line_offset)
        {
            *e = s;
        }
    }

    for (sid, snap) in latest {
        let logged = match snap.effective_ts {
            Some(until) => store.session_model_totals(sid, until)?,
            None => BTreeMap::new(),
        };
        let requests_after = store.requests_after(sid, snap.effective_ts.unwrap_or(i64::MIN))?;
        let names: BTreeSet<&str> = snap
            .models
            .iter()
            .map(|m| m.model.as_str())
            .chain(logged.keys().map(String::as_str))
            .collect();
        let mut models = Vec::new();
        for name in names {
            let (rt, rc) = snap
                .models
                .iter()
                .find(|m| m.model == name)
                .map_or((Tokens::default(), 0.0), |m| (m.tokens, m.cost_usd));
            let (mut lt, mut lc, mut ln, mut lm) = logged
                .get(name)
                .map_or((Tokens::default(), 0.0, 0, 0), |x| {
                    (x.tokens, x.cost, x.requests, x.missing_price)
                });
            if rt.total() == 0 && rt.web_search == 0 && rc == 0.0 && ln == 0 {
                continue;
            }
            let mut status = compare(&rt, &lt);
            let mut aligned = 0;
            if let (Status::LogLess, Some(until)) = (status, snap.effective_ts) {
                let (mut t, mut c, mut m) = (lt, lc, lm);
                for (k, (tok, cost)) in store
                    .events_after(sid, name, until, ALIGN_WINDOW)?
                    .into_iter()
                    .enumerate()
                {
                    t.add(&tok);
                    match cost {
                        Some(x) => c += x,
                        None => m += 1,
                    }
                    match compare(&rt, &t) {
                        Status::LogLess => continue,
                        Status::Exact => {
                            (lt, lc, lm, status, aligned) = (t, c, m, Status::Exact, k + 1);
                            ln += to_i64(aligned);
                        }
                        // 加过头了：差额不是边界造成的，保持原样
                        Status::SnapshotIncomplete | Status::Mixed => {}
                    }
                    break;
                }
            }
            models.push(ModelCheck {
                model: name.to_string(),
                status,
                reported: rt,
                reported_cost: rc,
                logged: lt,
                logged_cost: lc,
                logged_requests: ln,
                missing_price: lm,
                aligned,
            });
        }
        if models.is_empty() {
            report.empty_sessions += 1;
            continue;
        }
        let aligned: usize = models.iter().map(|m| m.aligned).sum();
        report.sessions.push(SessionCheck {
            session_id: sid.to_string(),
            title: titles.get(sid).cloned(),
            snapshots: counts.get(sid).copied().unwrap_or(0),
            effective_ts: snap.effective_ts,
            requests_after: requests_after - to_i64(aligned),
            models,
        });
    }
    Ok(report)
}

fn check_prices(snaps: &[Snapshot], pricing: &Pricing, out: &mut PriceCheck) {
    let mut seen = BTreeSet::new();
    for s in snaps {
        for m in &s.models {
            if m.tokens.total() == 0 && m.cost_usd == 0.0 {
                continue;
            }
            // 同一会话的多次快照内容常常相同，只算一次
            if !seen.insert((
                s.session_id.clone(),
                m.model.clone(),
                m.tokens,
                m.cost_usd.to_bits(),
            )) {
                continue;
            }
            let skip = if pricing.lookup(&m.model).is_none() {
                Some("价格表里没有这个模型")
            } else if pricing.is_tiered(&m.model) {
                Some("按单次请求分档计价，汇总数没法复算")
            } else {
                None
            };
            if let Some(why) = skip {
                out.skipped.entry(m.model.clone()).or_insert((0, why)).0 += 1;
                continue;
            }
            let ours = pricing.cost(&m.model, &m.tokens, None, None).unwrap_or(0.0);
            let rel = rel_diff(m.cost_usd, ours);
            out.checked += 1;
            out.max_rel_diff = out.max_rel_diff.max(rel);
            if rel < 1e-6 {
                out.matched += 1;
            } else {
                out.mismatches.push((m.model.clone(), m.cost_usd, ours));
            }
        }
    }
}

fn to_i64(n: usize) -> i64 {
    i64::try_from(n).unwrap_or(i64::MAX)
}

fn rel_diff(reported: f64, ours: f64) -> f64 {
    if reported != 0.0 {
        (ours - reported).abs() / reported.abs()
    } else if ours == 0.0 {
        0.0
    } else {
        1.0
    }
}

fn compare(reported: &Tokens, logged: &Tokens) -> Status {
    let pairs = [
        (reported.input, logged.input),
        (reported.output, logged.output),
        (reported.cache_read, logged.cache_read),
        (reported.cache_write(), logged.cache_write()),
        (reported.web_search, logged.web_search),
    ];
    let less = pairs.iter().any(|(r, l)| l < r);
    let more = pairs.iter().any(|(r, l)| l > r);
    match (less, more) {
        (false, false) => Status::Exact,
        (true, false) => Status::LogLess,
        (false, true) => Status::SnapshotIncomplete,
        (true, true) => Status::Mixed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tok(input: u64, output: u64, cache_read: u64, w5: u64, w1: u64) -> Tokens {
        Tokens {
            input,
            output,
            cache_read,
            cache_write_5m: w5,
            cache_write_1h: w1,
            ..Tokens::default()
        }
    }

    fn check(model: &str, status: Status, r: Tokens, rc: f64, l: Tokens, lc: f64) -> ModelCheck {
        ModelCheck {
            model: model.into(),
            status,
            reported: r,
            reported_cost: rc,
            logged: l,
            logged_cost: lc,
            logged_requests: 1,
            missing_price: 0,
            aligned: 0,
        }
    }

    #[test]
    fn gaps_sum_only_log_less_entries_by_model() {
        let r = Report {
            sessions: vec![SessionCheck {
                session_id: "s".into(),
                title: None,
                snapshots: 1,
                effective_ts: Some(0),
                requests_after: 0,
                models: vec![
                    // 缓存写按合计比：自报 50 + 50，日志 80 + 0，差 20
                    check(
                        "a",
                        Status::LogLess,
                        tok(10, 100, 1000, 50, 50),
                        2.0,
                        tok(10, 60, 900, 80, 0),
                        1.5,
                    ),
                    check(
                        "b",
                        Status::LogLess,
                        tok(5, 5, 5, 5, 0),
                        0.1,
                        tok(4, 5, 5, 5, 0),
                        0.09,
                    ),
                    check(
                        "a",
                        Status::Mixed,
                        tok(0, 999, 0, 0, 0),
                        9.0,
                        tok(1, 0, 0, 0, 0),
                        0.0,
                    ),
                ],
            }],
            ..Report::default()
        };
        let g = r.gaps();
        assert_eq!(g.len(), 2);
        assert_eq!(
            (g[0].model.as_str(), g[0].entries),
            ("a", 1),
            "费用差额大的在前，两边各有多的不算"
        );
        let t = &g[0].tokens;
        assert_eq!(
            (t.input, t.output, t.cache_read, t.cache_write()),
            (0, 40, 100, 20)
        );
        assert!((g[0].cost - 0.5).abs() < 1e-9);
        assert_eq!((g[1].model.as_str(), g[1].tokens.input), ("b", 1));
    }
}
