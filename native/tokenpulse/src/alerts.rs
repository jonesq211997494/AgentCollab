//! 提醒（M2）：Claude 额度即将用完 / 已用完 / 已重置，预算用到 50% / 80% / 100%。
//! M3 加了：超出预算后每多花一定比例再提醒一次（设置里的 `budget_repeat_pct`）；
//! agent 自己报告的额度（Codex 的 `rate_limits`）用到 80%、用完、用完后重置时提醒。
//!
//! 采集线程每次扫描后调用 [`check`]，按当前数据判断该不该提醒。同一件事只提醒一次
//! （`alert_log.key` 唯一，比如"某个窗口即将用完"、"某条预算本期到 80%"）。
//! 只看"现在"：程序刚启动时不补发历史上的提醒，触顶和重置只在发生后 15 分钟内提醒。
//! 提醒都记进 `alert_log`（界面上的提醒记录），要不要弹系统通知由设置决定。

use std::path::Path;

use anyhow::Result;

use crate::quota::{self, Options, Status};
use crate::store::settings::{Alert, Budget, Settings};
use crate::store::sources::OfficialQuota;
use crate::store::Store;
use crate::util::{fmt_hm, fmt_money, fmt_span, local_period_start};

/// 触顶、重置发生后这么久之内才提醒（之前的算旧消息）
const RECENT_MS: i64 = 15 * 60_000;
/// 预算提醒的档位，从高到低
const BUDGET_STEPS: [f64; 3] = [1.0, 0.8, 0.5];
/// agent 报告的额度用到这个比例时提醒
const OFFICIAL_WARN: f64 = 0.8;
/// 看 agent 报告的额度时往回看多久（最长的周窗口也只有 7 天）
const OFFICIAL_LOOKBACK_MS: i64 = 8 * 86_400_000;

/// 一条新提醒。
#[derive(Debug, Clone)]
pub struct Fired {
    pub alert: Alert,
    /// 要不要弹系统通知（按设置）
    pub notify: bool,
}

/// 检查一遍，返回这次新产生的提醒，以及顺便算出的额度状态（托盘要用）。
pub fn check(store: &Store, now: i64, s: &Settings) -> Result<(Status, Vec<Fired>)> {
    let st = quota::load(store, now, &Options::from(s))?;
    let mut out = Vec::new();
    let official = store.official_quotas(now - OFFICIAL_LOOKBACK_MS)?;
    let drafts = quota_alerts(&st, now, s)
        .into_iter()
        .chain(official.iter().filter_map(|q| official_alert(q, now, s)));
    for (key, level, title, body, flag) in drafts {
        if let Some(alert) = store.log_alert(&key, now, "quota", level, &title, &body)? {
            out.push(Fired {
                alert,
                notify: s.notify && flag,
            });
        }
    }
    for b in store.budgets()?.iter().filter(|b| b.enabled) {
        if let Some((key, level, title, body)) = budget_alert(store, b, now, s)? {
            if let Some(alert) = store.log_alert(&key, now, "budget", level, &title, &body)? {
                out.push(Fired {
                    alert,
                    notify: s.notify,
                });
            }
        }
    }
    Ok((st, out))
}

/// (key, 级别, 标题, 正文, 对应的通知开关)
type Draft = (String, &'static str, String, String, bool);

fn quota_alerts(st: &Status, now: i64, s: &Settings) -> Vec<Draft> {
    let money = |x: f64| fmt_money(x, &s.currency, s.cny_rate);
    let mut out = Vec::new();
    match (st.state, &st.window) {
        ("active", Some(w)) => {
            let Some(alert_cap) = st.alert_cap else {
                return out;
            };
            if quota::should_alert(
                now,
                w.end,
                w.used,
                st.rate,
                alert_cap,
                s.quota_lead_min as f64,
            ) {
                let cap = match (&st.estimate, st.cap_source) {
                    (_, "manual") => format!("上限 {}", money(alert_cap)),
                    (Some(e), _) => format!("估计上限 {}–{}", money(e.low), money(e.median)),
                    (None, _) => String::new(),
                };
                let when = match st.eta_alert {
                    Some(t) => format!("按近 20 分钟的速度，最早约 {} 用完。", fmt_hm(t)),
                    None => "已经到了估计的上限附近。".to_string(),
                };
                out.push((
                    format!("quota:five_hour:{}:soon", w.start),
                    "warning",
                    "Claude 额度可能快用完了".to_string(),
                    format!(
                        "5 小时窗口已用 {}（{cap}）。{when}窗口 {} 重置。",
                        money(w.used),
                        fmt_hm(w.end)
                    ),
                    true,
                ));
            }
        }
        ("limited", Some(w)) if w.hit_at.is_some_and(|h| now - h <= RECENT_MS) => {
            out.push((
                format!("quota:five_hour:{}:limited", w.end),
                "critical",
                "Claude 额度已用完".to_string(),
                format!(
                    "5 小时窗口的额度用完了，{} 重置（还要等 {}）。",
                    fmt_hm(w.end),
                    fmt_span(w.end - now)
                ),
                s.notify_limited,
            ));
        }
        _ => {}
    }
    // 最近重置的触顶窗口
    if let Some(w) = st
        .history
        .iter()
        .find(|w| w.hit_at.is_some() && w.end <= now && now - w.end <= RECENT_MS)
    {
        out.push((
            format!("quota:five_hour:{}:reset", w.end),
            "info",
            "Claude 额度已重置".to_string(),
            "新的 5 小时窗口开始了，可以继续用。".to_string(),
            s.notify_reset,
        ));
    }
    out
}

/// agent 自己报告的额度（目前是 Codex）：当前窗口用到 80% 提醒一次、用完提醒一次；
/// 用完的窗口重置后 15 分钟内提醒可以继续。窗口按重置时间区分，没有重置时间的记录不提醒。
fn official_alert(q: &OfficialQuota, now: i64, s: &Settings) -> Option<Draft> {
    // Claude Code 的 5 小时窗口已经有按本机用量估算的提醒（quota_alerts），官方读数只用来显示，不再重复提醒
    if q.agent == crate::adapters::claude_code::ID && q.limit == "five_hour" {
        return None;
    }
    let resets_at = q.resets_at?;
    let agent = agent_label(&q.agent);
    let limit = limit_label(&q.limit);
    let key = |what: &str| format!("official:{}:{}:{resets_at}:{what}", q.agent, q.limit);
    if resets_at <= now {
        // 记录里的窗口已经过去：用完过的话，刚重置时说一声
        return (q.used_pct >= 1.0 && now - resets_at <= RECENT_MS).then(|| {
            (
                key("reset"),
                "info",
                format!("{agent} {limit}已重置"),
                format!("新的{limit}窗口开始了，可以继续用。"),
                s.notify_reset,
            )
        });
    }
    if q.used_pct >= 1.0 {
        Some((
            key("100"),
            "critical",
            format!("{agent} {limit}已用完"),
            format!(
                "{agent} 报告{limit}已用完，{} 重置（还要等 {}）。",
                fmt_hm(resets_at),
                fmt_span(resets_at - now)
            ),
            s.notify_limited,
        ))
    } else if q.used_pct >= OFFICIAL_WARN {
        Some((
            key("80"),
            "warning",
            format!("{agent} {limit}已用 {:.0}%", q.used_pct * 100.0),
            format!(
                "{agent} 报告{limit}已用 {:.0}%，{} 重置。",
                q.used_pct * 100.0,
                fmt_hm(resets_at)
            ),
            true,
        ))
    } else {
        None
    }
}

/// 额度名称的显示名：`five_hour` → "5 小时额度"，`seven_day` → "每周额度"，其他如 `60m` → "60m 额度"。
fn limit_label(limit: &str) -> String {
    match limit {
        "five_hour" => "5 小时额度".to_string(),
        "seven_day" => "每周额度".to_string(),
        other => format!("{other} 额度"),
    }
}

/// 预算只提醒本期已经越过的最高一档：启动时已经用到 85% 的话只提醒 80%，不连发三条。
/// 超出之后按设置每多花预算的一定比例再提醒一次（同样只提醒最高一档）。
fn budget_alert(
    store: &Store,
    b: &Budget,
    now: i64,
    s: &Settings,
) -> Result<Option<(String, &'static str, String, String)>> {
    let Some(id) = b.id else {
        return Ok(None);
    };
    let start = local_period_start(now, &b.period);
    let spent = store.spend_since(start, &b.scope, b.scope_value.as_deref())?;
    let Some(step) = budget_step(spent, b.amount_usd, s.budget_repeat_pct) else {
        return Ok(None);
    };
    let money = |x: f64| fmt_money(x, &s.currency, s.cny_rate);
    let period = match b.period.as_str() {
        "week" => "本周",
        "month" => "本月",
        _ => "今日",
    };
    let scope = budget_scope_label(b);
    let (level, title) = if step > 100 {
        (
            "critical",
            format!("{scope}{period}预算已超出 {}%", step - 100),
        )
    } else if step == 100 {
        ("critical", format!("{scope}{period}预算已用完"))
    } else if step >= 80 {
        ("warning", format!("{scope}{period}预算已用 80%"))
    } else {
        ("info", format!("{scope}{period}预算已用一半"))
    };
    let body = if step > 100 {
        format!(
            "{period}已花 {}，预算 {}，是预算的 {:.0}%。",
            money(spent),
            money(b.amount_usd),
            spent / b.amount_usd * 100.0
        )
    } else {
        format!(
            "{period}已花 {}，预算 {}。",
            money(spent),
            money(b.amount_usd)
        )
    };
    // 改了金额就是一条新预算：按新金额重新提醒
    let cents = (b.amount_usd * 100.0).round() as i64;
    Ok(Some((
        format!("budget:{id}:{start}:{cents}:{step}"),
        level,
        title,
        body,
    )))
}

/// 已经越过的最高一档（预算的百分之几）：50、80、100，超出后按 `repeat_pct` 往上加
/// （`repeat_pct` = 50 时是 150、200、250……）；还没到一半时为空。
fn budget_step(spent: f64, amount: f64, repeat_pct: u32) -> Option<u32> {
    if amount.is_nan() || amount <= 0.0 {
        return None;
    }
    let base = BUDGET_STEPS.iter().copied().find(|t| spent >= t * amount)?;
    if base < 1.0 || repeat_pct == 0 {
        return Some((base * 100.0).round() as u32);
    }
    // 加一点余量：正好花到 150% 时浮点误差不至于算成 149.999…%
    let over_pct = (spent / amount - 1.0) * 100.0 + 1e-6;
    let k = (over_pct / f64::from(repeat_pct)).floor();
    Some(100 + (k.clamp(0.0, 1e6) as u32) * repeat_pct)
}

fn budget_scope_label(b: &Budget) -> String {
    let v = b.scope_value.as_deref().unwrap_or("");
    match b.scope.as_str() {
        "agent" => format!("{} ", agent_label(v)),
        "project" => {
            let name = Path::new(v)
                .file_name()
                .map_or_else(|| v.to_string(), |n| n.to_string_lossy().into_owned());
            format!("项目 {name} ")
        }
        _ => String::new(),
    }
}

/// agent ID 的显示名。
pub fn agent_label(id: &str) -> &str {
    match id {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "opencode" => "OpenCode",
        "gemini" => "Gemini CLI",
        "api" => "API 代理",
        "otel" => "OpenTelemetry",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_steps_repeat_after_going_over() {
        assert_eq!(budget_step(4.9, 10.0, 50), None);
        assert_eq!(budget_step(5.0, 10.0, 50), Some(50));
        assert_eq!(budget_step(8.5, 10.0, 50), Some(80));
        assert_eq!(budget_step(10.0, 10.0, 50), Some(100));
        assert_eq!(budget_step(14.99, 10.0, 50), Some(100));
        // 正好 150%：浮点误差（1.4999999999999998）不能把它算成上一档
        assert_eq!(budget_step(1.4999999999999998, 1.0, 50), Some(150));
        assert_eq!(budget_step(15.0, 10.0, 50), Some(150));
        assert_eq!(budget_step(26.0, 10.0, 50), Some(250));
        assert_eq!(budget_step(26.0, 10.0, 25), Some(250));
        assert_eq!(budget_step(27.6, 10.0, 25), Some(275));
        // 关掉重复提醒：超出多少都只算 100%
        assert_eq!(budget_step(99.0, 10.0, 0), Some(100));
        assert_eq!(budget_step(1.0, 0.0, 50), None);
        assert_eq!(budget_step(1.0, f64::NAN, 50), None);
    }

    fn codex(limit: &str, used: f64, resets_at: Option<i64>) -> OfficialQuota {
        OfficialQuota {
            agent: "codex".into(),
            limit: limit.into(),
            ts: 0,
            used_pct: used,
            resets_at,
            window_min: None,
        }
    }

    #[test]
    fn official_quota_alerts() {
        let s = Settings::default();
        let now = 1_000_000_000_000;
        let soon = Some(now + 3_600_000);
        assert!(official_alert(&codex("five_hour", 0.79, soon), now, &s).is_none());
        let (key, level, title, _, notify) =
            official_alert(&codex("five_hour", 0.85, soon), now, &s).unwrap();
        assert_eq!(
            key,
            format!("official:codex:five_hour:{}:80", now + 3_600_000)
        );
        assert_eq!((level, notify), ("warning", true));
        assert_eq!(title, "Codex 5 小时额度已用 85%");
        let (key, level, title, ..) =
            official_alert(&codex("seven_day", 1.0, soon), now, &s).unwrap();
        assert!(key.ends_with(":100"));
        assert_eq!(level, "critical");
        assert_eq!(title, "Codex 每周额度已用完");
        // 用完的窗口刚重置：提醒一次；很久以前重置的不提醒；没用完的窗口重置不提醒
        let past = Some(now - 60_000);
        let (key, level, ..) = official_alert(&codex("five_hour", 1.0, past), now, &s).unwrap();
        assert!(key.ends_with(":reset"));
        assert_eq!(level, "info");
        assert!(
            official_alert(&codex("five_hour", 1.0, Some(now - RECENT_MS - 1)), now, &s).is_none()
        );
        assert!(official_alert(&codex("five_hour", 0.5, past), now, &s).is_none());
        // 没有重置时间的记录分不清是哪个窗口，不提醒
        assert!(official_alert(&codex("five_hour", 1.0, None), now, &s).is_none());
        assert_eq!(limit_label("60m"), "60m 额度");
    }
}
