//! 订阅额度估算（M2）：Claude 的 5 小时窗口。
//!
//! Claude 订阅不公开上限，日志里只有被拒时写下的重置时间。做法（docs/方案-v1.md §6）：
//! - **窗口**：上一个窗口过期后的第一次请求开始计时，向下取整到 10 分钟，持续 5 小时
//!   （本机 16 个触顶窗口的重置时间都落在整 10 分钟上，窗口内第一个本地请求一般在开始后几分钟）。
//!   被拒记录里的 `resetsAt` 是准确的终点，用它锚定窗口。被拒之后很快又有新请求
//!   （换了账号，或额度被提前重置），就从那时起算一个新窗口
//! - **上限**：每个触顶窗口里，第一次被拒之前的本地用量（按折算费用）是一个上限样本。
//!   显示用中位数；提醒用 25% 分位，宁早勿晚
//! - **预测**：按近 20 分钟的平均速率外推，得到预计触顶时间
//!
//! 本地日志看不到网页版、手机等其他地方的用量，所以结果都是估算。

use std::collections::BTreeMap;

use anyhow::Result;
use serde::Serialize;

use crate::store::settings::Settings;
use crate::store::Store;

pub const AGENT: &str = "claude-code";
pub const LIMIT: &str = "five_hour";

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

pub const WINDOW_MS: i64 = 5 * HOUR;
/// 窗口开始时间按这个粒度向下取整
const ROUND_MS: i64 = 10 * MINUTE;
/// 被拒之后这么久内写进日志的请求仍算这个窗口（被拒时还在进行中的子代理请求）
const GRACE_MS: i64 = 3 * MINUTE;
/// 速率按最近这么久的用量计算
pub const RATE_SPAN_MS: i64 = 20 * MINUTE;
/// 估算只看最近这么久的记录：太早的可能对应另一档订阅
pub const LOOKBACK_MS: i64 = 30 * DAY;

/// 一次被拒：(被拒时间, 窗口重置时间)，都是 Unix 毫秒。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hit {
    pub ts: i64,
    pub resets_at: i64,
}

impl From<(i64, i64)> for Hit {
    fn from((ts, resets_at): (i64, i64)) -> Self {
        Self { ts, resets_at }
    }
}

/// 一个 5 小时窗口。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub start: i64,
    pub end: i64,
    /// 起止时间来自被拒记录（准确）；否则按第一次请求推算
    pub anchored: bool,
    /// 第一次被拒的时间
    pub hit_at: Option<i64>,
    pub requests: i64,
    /// 窗口内的本地用量（折算费用，美元）
    pub used: f64,
    /// 第一次被拒之前的用量：一个上限样本
    pub used_at_hit: Option<f64>,
}

/// 上限估计（美元），来自历史触顶窗口。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cap {
    pub samples: usize,
    pub median: f64,
    /// 25% 分位：提醒用
    pub low: f64,
    /// 75% 分位
    pub high: f64,
    pub min: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Options {
    /// 手动指定的上限，优先于估算
    pub cap_override: Option<f64>,
    /// 提醒用保守估计（25% 分位）；否则用中位数
    pub conservative: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            cap_override: None,
            conservative: true,
        }
    }
}

impl From<&Settings> for Options {
    fn from(s: &Settings) -> Self {
        Self {
            cap_override: s.quota_cap_usd,
            conservative: s.quota_conservative,
        }
    }
}

/// 当前的额度状态。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub now: i64,
    /// `idle`：没有进行中的窗口，下一次请求开始新窗口；`active`：进行中；`limited`：已触顶，等待重置
    pub state: &'static str,
    pub window: Option<Window>,
    /// 显示和预测用的上限：手动设置优先，否则是估算的中位数
    pub cap: Option<f64>,
    /// `manual` / `estimate` / `none`
    pub cap_source: &'static str,
    pub estimate: Option<Cap>,
    /// 提醒用的上限
    pub alert_cap: Option<f64>,
    /// 已用占 `cap` 的比例（0–1，可能超过 1）
    pub used_pct: Option<f64>,
    /// 近 20 分钟的平均速率（美元 / 分钟）
    pub rate: f64,
    /// 按当前速率预计用到 `cap` 的时间；没在用、已经超过、或窗口结束前到不了时为空
    pub eta: Option<i64>,
    /// 进行中的窗口已经用超过 `cap` 却还没被拒：这个窗口的实际上限比估计的高
    /// （历史样本只算本机用量，其他设备同时在用时样本偏低）
    pub over_cap: bool,
    /// 按当前速率预计用到 `alert_cap` 的时间
    pub eta_alert: Option<i64>,
    /// 当前窗口每分钟结束时的累计用量：(分钟起点, 累计美元)，只含有请求的分钟
    pub curve: Vec<(i64, f64)>,
    /// 最近的窗口，新的在前（含当前窗口）
    pub history: Vec<Window>,
    /// 近 7 天（滚动）的本地用量
    pub week_used: f64,
    /// 近 7 天的触顶次数
    pub week_hits: usize,
}

struct Built {
    win: Window,
    events: Vec<(i64, f64)>,
}

impl Built {
    fn new(start: i64, end: i64, anchored: bool, hit_at: Option<i64>) -> Self {
        Self {
            win: Window {
                start,
                end,
                anchored,
                hit_at,
                requests: 0,
                used: 0.0,
                used_at_hit: hit_at.map(|_| 0.0),
            },
            events: Vec::new(),
        }
    }

    fn push(&mut self, ts: i64, cost: f64) {
        self.win.requests += 1;
        self.win.used += cost;
        if let (Some(h), Some(u)) = (self.win.hit_at, self.win.used_at_hit.as_mut()) {
            if ts <= h {
                *u += cost;
            }
        }
        self.events.push((ts, cost));
    }
}

/// 把请求分到窗口里。`events` 是 (时间, 费用)，按时间先后；`hits` 是被拒记录。
fn assign(events: &[(i64, f64)], hits: &[Hit]) -> Vec<Built> {
    // 1. 每个重置时间一个锚定窗口，记第一次被拒的时间
    let mut first: BTreeMap<i64, i64> = BTreeMap::new();
    for h in hits {
        first
            .entry(h.resets_at)
            .and_modify(|t| *t = (*t).min(h.ts))
            .or_insert(h.ts);
    }
    let mut out: Vec<Built> = first
        .iter()
        .map(|(&r, &t)| Built::new(r - WINDOW_MS, r, true, Some(t)))
        .collect();
    let anchored = out.len();

    // 2. 落在锚定窗口里的请求归它；重叠时（换了账号）归第一个还没被拒的窗口。
    //    被拒之后（宽限期外）的请求说明额度已经恢复，留给下一步另起窗口
    let mut loose = Vec::new();
    for &(ts, cost) in events {
        let pick = (0..anchored)
            .filter(|&i| out[i].win.start <= ts && ts < out[i].win.end)
            .find(|&i| out[i].win.hit_at.is_none_or(|h| ts <= h + GRACE_MS));
        match pick {
            Some(i) => out[i].push(ts, cost),
            None => loose.push((ts, cost)),
        }
    }

    // 3. 其余的请求：窗口过期后的第一次请求开始新窗口，不与后面的锚定窗口重叠
    let starts: Vec<i64> = out.iter().map(|b| b.win.start).collect();
    let mut cur: Option<usize> = None;
    for (ts, cost) in loose {
        let i = match cur {
            Some(i) if ts < out[i].win.end => i,
            _ => {
                let start = ts - ts.rem_euclid(ROUND_MS);
                let end = starts
                    .iter()
                    .copied()
                    .filter(|&a| a > start && a < start + WINDOW_MS)
                    .min()
                    .unwrap_or(start + WINDOW_MS);
                out.push(Built::new(start, end, false, None));
                out.len() - 1
            }
        };
        out[i].push(ts, cost);
        cur = Some(i);
    }
    out.sort_by_key(|b| (b.win.start, b.win.end));
    out
}

/// 重建窗口（按开始时间先后）。
pub fn windows(events: &[(i64, f64)], hits: &[Hit]) -> Vec<Window> {
    assign(events, hits).into_iter().map(|b| b.win).collect()
}

/// 上限样本：有本地用量的触顶窗口里，第一次被拒之前的用量。
fn sample(w: &Window) -> Option<f64> {
    w.used_at_hit.filter(|&u| u > 0.0)
}

/// 由样本估计上限；`min_samples` 个以下返回 `None`。
pub fn estimate(mut xs: Vec<f64>, min_samples: usize) -> Option<Cap> {
    if xs.is_empty() || xs.len() < min_samples {
        return None;
    }
    xs.sort_by(f64::total_cmp);
    let n = xs.len();
    let at = |q: f64| xs[(q * (n - 1) as f64).floor() as usize];
    let median = if n % 2 == 1 {
        xs[n / 2]
    } else {
        (xs[n / 2 - 1] + xs[n / 2]) / 2.0
    };
    Some(Cap {
        samples: n,
        median,
        low: at(0.25),
        high: at(0.75).max(median),
        min: xs[0],
        max: xs[n - 1],
    })
}

/// 该不该提醒"即将触顶"：已经用到 `cap`，或者按当前速率 `lead_min` 分钟内会用到、而且在窗口结束之前。
pub fn should_alert(now: i64, end: i64, used: f64, rate: f64, cap: f64, lead_min: f64) -> bool {
    if used >= cap {
        return true;
    }
    if rate <= 0.0 {
        return false;
    }
    let minutes = (cap - used) / rate;
    minutes <= lead_min && (now as f64) + minutes * (MINUTE as f64) < (end as f64)
}

/// 按当前速率用到 `cap` 的时间；已经超过、用不到（没在用、窗口先结束）时为空。
fn eta(now: i64, end: i64, used: f64, rate: f64, cap: f64) -> Option<i64> {
    if used >= cap || rate <= 0.0 {
        return None;
    }
    let t = now as f64 + (cap - used) / rate * MINUTE as f64;
    (t < end as f64).then_some(t as i64)
}

/// `(now - RATE_SPAN_MS, now]` 内的平均速率（美元 / 分钟）。
fn rate(events: &[(i64, f64)], now: i64) -> f64 {
    let sum: f64 = events
        .iter()
        .filter(|(ts, _)| now - RATE_SPAN_MS < *ts && *ts <= now)
        .map(|(_, c)| c)
        .sum();
    sum / (RATE_SPAN_MS / MINUTE) as f64
}

/// 当前状态。`events`、`hits` 是最近一段时间（[`LOOKBACK_MS`]）的数据，按时间先后。
pub fn status(now: i64, events: &[(i64, f64)], hits: &[Hit], opts: &Options) -> Status {
    let events: Vec<(i64, f64)> = events.iter().copied().filter(|e| e.0 <= now).collect();
    let hits: Vec<Hit> = hits.iter().copied().filter(|h| h.ts <= now).collect();
    let built = assign(&events, &hits);
    let estimate = self::estimate(built.iter().filter_map(|b| sample(&b.win)).collect(), 1);
    let (cap, cap_source) = match (opts.cap_override, &estimate) {
        (Some(c), _) => (Some(c), "manual"),
        (None, Some(e)) => (Some(e.median), "estimate"),
        (None, None) => (None, "none"),
    };
    let alert_cap = match (opts.cap_override, &estimate) {
        (Some(c), _) => Some(c),
        (None, Some(e)) => Some(if opts.conservative { e.low } else { e.median }),
        (None, None) => None,
    };

    // 当前窗口：包含现在的窗口里开始得最晚的那个
    let current = built
        .iter()
        .filter(|b| b.win.start <= now && now < b.win.end)
        .max_by_key(|b| b.win.start);
    let mut st = Status {
        now,
        state: "idle",
        window: None,
        cap,
        cap_source,
        estimate,
        alert_cap,
        used_pct: None,
        rate: 0.0,
        eta: None,
        over_cap: false,
        eta_alert: None,
        curve: Vec::new(),
        history: built.iter().rev().map(|b| b.win.clone()).collect(),
        week_used: events
            .iter()
            .filter(|e| e.0 > now - 7 * DAY)
            .map(|e| e.1)
            .sum(),
        week_hits: built
            .iter()
            .filter(|b| b.win.hit_at.is_some_and(|h| h > now - 7 * DAY))
            .count(),
    };
    if let Some(b) = current {
        let w = &b.win;
        st.state = if w.hit_at.is_some() {
            "limited"
        } else {
            "active"
        };
        st.rate = rate(&b.events, now);
        if st.state == "active" {
            st.used_pct = cap.map(|c| w.used / c);
            st.over_cap = cap.is_some_and(|c| w.used >= c);
            st.eta = cap.and_then(|c| eta(now, w.end, w.used, st.rate, c));
            st.eta_alert = alert_cap.and_then(|c| eta(now, w.end, w.used, st.rate, c));
        } else {
            st.used_pct = cap.map(|c| w.used.max(c) / c);
        }
        let mut acc = 0.0;
        for &(ts, c) in &b.events {
            acc += c;
            let m = ts - ts.rem_euclid(MINUTE);
            match st.curve.last_mut() {
                Some(last) if last.0 == m => last.1 = acc,
                _ => st.curve.push((m, acc)),
            }
        }
        st.window = Some(w.clone());
    }
    st
}

/// `since` 之后的被拒记录。
pub fn hits(store: &Store, since: i64) -> Result<Vec<Hit>> {
    Ok(store
        .quota_hits(AGENT, LIMIT, since)?
        .into_iter()
        .map(Hit::from)
        .collect())
}

/// 从数据库读最近 [`LOOKBACK_MS`] 的数据，计算当前状态。
pub fn load(store: &Store, now: i64, opts: &Options) -> Result<Status> {
    let since = now - LOOKBACK_MS;
    // 触顶窗口最早在被拒前 5 小时开始，用量多取这一段
    let events = store.cost_series(AGENT, since - WINDOW_MS, now + 1)?;
    Ok(status(now, &events, &hits(store, since)?, opts))
}

/// 回测规则。
#[derive(Debug, Clone, Copy)]
pub struct Rule {
    pub lead_min: f64,
    /// 上限取 25% 分位；否则取中位数
    pub conservative: bool,
}

/// 回测结果。只评估已经结束（或已触顶）、并且当时已经有至少 3 次触顶记录的窗口。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Backtest {
    /// 每个触顶窗口提前多少分钟提醒，`None` 表示没有提醒（按时间先后）
    pub leads: Vec<Option<f64>>,
    /// 没有触顶的窗口数
    pub quiet: usize,
    /// 没有触顶、但也提醒了的窗口数
    pub false_alarms: usize,
}

/// 用历史数据回放提醒规则：每个窗口从开始起每分钟判断一次，上限只用当时已经发生的触顶记录估算。
pub fn backtest(now: i64, events: &[(i64, f64)], hits: &[Hit], rule: Rule) -> Backtest {
    let built = assign(events, hits);
    // (第一次被拒的时间, 上限样本)
    let samples: Vec<(i64, f64)> = built
        .iter()
        .filter_map(|b| Some((b.win.hit_at?, sample(&b.win)?)))
        .collect();
    let cap_at = |t: i64| {
        let xs = samples
            .iter()
            .filter(|(h, _)| *h < t)
            .map(|(_, x)| *x)
            .collect();
        estimate(xs, 3).map(|c| if rule.conservative { c.low } else { c.median })
    };
    let mut out = Backtest::default();
    for b in &built {
        let w = &b.win;
        let stop = w.hit_at.unwrap_or(w.end);
        // 还在进行中的窗口不知道会不会触顶，不评估
        if stop > now || cap_at(stop).is_none() {
            continue;
        }
        let mut fired = None;
        let mut t = w.start;
        while t <= stop {
            if let Some(cap) = cap_at(t) {
                let used: f64 = b.events.iter().filter(|e| e.0 <= t).map(|e| e.1).sum();
                if should_alert(t, w.end, used, rate(&b.events, t), cap, rule.lead_min) {
                    fired = Some(t);
                    break;
                }
            }
            t += MINUTE;
        }
        match w.hit_at {
            Some(h) => out
                .leads
                .push(fired.map(|f| (h - f) as f64 / MINUTE as f64)),
            None => {
                out.quiet += 1;
                out.false_alarms += usize::from(fired.is_some());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_795_000_000_000 - 1_795_000_000_000 % ROUND_MS; // 整 10 分钟

    fn ev(min: i64, cost: f64) -> (i64, f64) {
        (T0 + min * MINUTE, cost)
    }

    #[test]
    fn window_starts_at_first_request_rounded_down_to_10_minutes() {
        let w = windows(&[ev(7, 1.0), ev(100, 2.0), ev(310, 1.0)], &[]);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].start, T0);
        assert_eq!(w[0].end, T0 + WINDOW_MS);
        assert_eq!(w[0].requests, 2);
        assert!(!w[0].anchored);
        // 第三个请求在第一个窗口结束之后：新窗口从 310 分取整到 310 分
        assert_eq!(w[1].start, T0 + 310 * MINUTE);
    }

    #[test]
    fn rejection_anchors_the_window_and_gives_a_cap_sample() {
        // 网页版先用了，所以真实窗口比本地第一个请求早 30 分钟开始
        let hit = Hit {
            ts: T0 + 200 * MINUTE,
            resets_at: T0 + 270 * MINUTE,
        };
        let w = windows(&[ev(0, 5.0), ev(150, 10.0), ev(201, 1.0)], &[hit]);
        assert_eq!(w.len(), 1);
        assert!(w[0].anchored);
        assert_eq!(w[0].start, T0 - 30 * MINUTE);
        // 被拒后 1 分钟写进来的请求还算这个窗口，但不算进上限样本
        assert_eq!(w[0].used, 16.0);
        assert_eq!(w[0].used_at_hit, Some(15.0));
    }

    #[test]
    fn usage_soon_after_a_rejection_starts_a_new_window() {
        // 被拒（重置在 4 小时后），10 分钟后又能用了：换了账号或者额度被提前重置
        let hit = Hit {
            ts: T0 + 60 * MINUTE,
            resets_at: T0 + 300 * MINUTE,
        };
        let w = windows(&[ev(30, 20.0), ev(70, 3.0), ev(80, 4.0)], &[hit]);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].used, 20.0);
        assert_eq!(w[1].start, T0 + 70 * MINUTE);
        assert_eq!(w[1].used, 7.0);
        let st = status(
            T0 + 90 * MINUTE,
            &[ev(30, 20.0), ev(70, 3.0), ev(80, 4.0)],
            &[hit],
            &Options::default(),
        );
        assert_eq!(st.state, "active");
        assert_eq!(st.window.unwrap().start, T0 + 70 * MINUTE);
    }

    #[test]
    fn overlapping_anchored_windows_split_at_the_first_rejection() {
        // 账号 A 在 38 分被拒（窗口 −20 ~ 280），账号 B 的窗口 30 ~ 330，113 分被拒
        let a = Hit {
            ts: T0 + 38 * MINUTE,
            resets_at: T0 + 280 * MINUTE,
        };
        let b = Hit {
            ts: T0 + 113 * MINUTE,
            resets_at: T0 + 330 * MINUTE,
        };
        let events = [ev(0, 10.0), ev(35, 10.0), ev(45, 5.0), ev(110, 5.0)];
        let w = windows(&events, &[a, b]);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].used_at_hit, Some(20.0));
        assert_eq!(w[1].used_at_hit, Some(10.0));
    }

    #[test]
    fn estimate_uses_median_for_display_and_lower_quartile_for_alerts() {
        let c = estimate(vec![30.0, 10.0, 40.0, 20.0, 50.0], 1).unwrap();
        assert_eq!(c.median, 30.0);
        assert_eq!(c.low, 20.0);
        assert_eq!(c.high, 40.0);
        assert_eq!((c.min, c.max), (10.0, 50.0));
        assert_eq!(estimate(vec![1.0, 2.0], 3), None);
        assert_eq!(estimate(vec![2.0, 4.0], 1).unwrap().median, 3.0);
    }

    #[test]
    fn status_projects_when_the_cap_will_be_reached() {
        // 历史：一个触顶窗口，被拒前用了 $30
        let past = Hit {
            ts: T0 + 100 * MINUTE,
            resets_at: T0 + 200 * MINUTE,
        };
        let mut events = vec![ev(-90, 30.0)];
        // 当前窗口从 300 分开始，已经用了 $20，近 20 分钟每分钟 $0.5
        events.push(ev(300, 10.0));
        for m in 0..20 {
            events.push(ev(341 + m, 0.5));
        }
        let now = T0 + 360 * MINUTE;
        let st = status(now, &events, &[past], &Options::default());
        assert_eq!(st.state, "active");
        assert_eq!(st.cap, Some(30.0));
        assert_eq!(st.cap_source, "estimate");
        let w = st.window.as_ref().unwrap();
        assert_eq!(w.start, T0 + 300 * MINUTE);
        assert!((w.used - 20.0).abs() < 1e-9);
        assert!((st.rate - 0.5).abs() < 1e-9);
        // 还差 $10，每分钟 $0.5：20 分钟后
        assert_eq!(st.eta, Some(now + 20 * MINUTE));
        assert!(should_alert(now, w.end, w.used, st.rate, 30.0, 30.0));
        assert!(!should_alert(now, w.end, w.used, st.rate, 30.0, 15.0));
        // 手动上限优先。窗口还剩 240 分钟，按每分钟 $0.5 还能用 $120
        let manual = |cap| Options {
            cap_override: Some(cap),
            conservative: true,
        };
        let st = status(now, &events, &[past], &manual(100.0));
        assert_eq!((st.cap, st.cap_source), (Some(100.0), "manual"));
        assert_eq!(st.eta, Some(now + 160 * MINUTE));
        let st = status(now, &events, &[past], &manual(200.0));
        assert_eq!(st.eta, None, "到窗口结束也用不到 $200");
    }

    #[test]
    fn limited_and_idle_states() {
        let hit = Hit {
            ts: T0 + 100 * MINUTE,
            resets_at: T0 + 250 * MINUTE,
        };
        let events = [ev(0, 30.0)];
        let st = status(T0 + 120 * MINUTE, &events, &[hit], &Options::default());
        assert_eq!(st.state, "limited");
        assert_eq!(st.window.as_ref().unwrap().end, T0 + 250 * MINUTE);
        let st = status(T0 + 260 * MINUTE, &events, &[hit], &Options::default());
        assert_eq!(st.state, "idle");
        assert!(st.window.is_none());
        assert_eq!(st.history.len(), 1);
    }

    #[test]
    fn backtest_counts_lead_time_and_false_alarms() {
        // 4 个触顶窗口（每个被拒前用了 $30，匀速 3 小时），之后一个没触顶、只用了 $5 的窗口
        let mut events = Vec::new();
        let mut hits = Vec::new();
        for k in 0..4 {
            let start = k * 600;
            for m in 0..180 {
                events.push(ev(start + m, 30.0 / 180.0));
            }
            hits.push(Hit {
                ts: T0 + (start + 180) * MINUTE,
                resets_at: T0 + (start + 300) * MINUTE,
            });
        }
        for m in 0..50 {
            events.push(ev(2400 + m, 0.1));
        }
        let rule = Rule {
            lead_min: 30.0,
            conservative: false,
        };
        let bt = backtest(T0 + 3000 * MINUTE, &events, &hits, rule);
        // 前 3 个窗口当时还没有 3 个样本，不评估；第 4 个提前约 30 分钟提醒
        assert_eq!(bt.leads.len(), 1);
        let lead = bt.leads[0].unwrap();
        assert!((29.0..=31.0).contains(&lead), "提前量 {lead}");
        assert_eq!((bt.quiet, bt.false_alarms), (1, 0));
        // 最后一个窗口还没结束时不评估
        let bt = backtest(T0 + 2500 * MINUTE, &events, &hits, rule);
        assert_eq!((bt.leads.len(), bt.quiet), (1, 0));
    }
}
