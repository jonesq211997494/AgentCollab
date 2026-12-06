//! 悬浮窗（M3）：屏幕角落的小窗，显示今日费用、Claude 5 小时额度、速率和预算。
//!
//! 悬浮窗是单独的小进程 `tokenpulse float`（GTK3，见 `ui`），由桥接进程（`crate::bridge`）拉起：
//! - 不占 WebKit 的内存（一个网页进程两三百 MB），出了问题也不影响主程序
//! - 优先走 X11（Wayland 会话里经 XWayland）：Wayland 下普通窗口不能置顶，也不能自己定位
//!
//! 两个进程用管道通信，一行一个 JSON：
//! - 主进程 → 悬浮窗（标准输入）：[`View`]，已经排好的文字，悬浮窗只管显示
//! - 悬浮窗 → 主进程（标准输出）：[`Event`]，拖动、展开、不透明度、打开主窗口、隐藏。
//!   位置等由主进程存进设置。标准输入关闭（主进程退出）时悬浮窗跟着退出

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::alerts::agent_label;
use crate::store::settings::Settings;
use crate::summary::{BudgetBrief, QuotaBrief, Summary};
use crate::util::{fmt_hm, fmt_money_short, fmt_tokens};

#[cfg(all(feature = "float", target_os = "linux"))]
pub mod ui;

/// 右键菜单里可选的不透明度
pub const OPACITIES: [f64; 5] = [1.0, 0.92, 0.8, 0.7, 0.6];
/// 详情里最多列几条预算（按用掉的比例排）
const MAX_BUDGETS: usize = 3;

/// 悬浮窗显示的内容。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// 今日费用
    pub cost: String,
    /// 有预算快用完时，今日费用跟着变色
    pub cost_level: Level,
    /// 今日 token 和请求数
    pub today: String,
    /// 近 5 分钟的速率；这段时间没有请求时为空
    pub rate: Option<String>,
    /// 胶囊里的速率（短）
    pub rate_short: Option<String>,
    /// 近 5 分钟有请求
    pub live: bool,
    /// Claude 订阅的 5 小时窗口；从来没用过 Claude Code 时为空
    pub quota: Option<Meter>,
    pub budgets: Vec<Meter>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    #[default]
    Ok,
    Warn,
    Crit,
}

/// 一行进度：额度或预算。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meter {
    pub label: String,
    /// 进度条 0–1；估不出比例时为空，只显示文字
    pub fraction: Option<f64>,
    /// 胶囊里的短文字，比如 `61%`
    pub short: String,
    /// 详情里的文字
    pub text: String,
    pub level: Level,
}

/// 悬浮窗的位置（屏幕坐标）。在屏幕右半边时记右边缘，否则记左边缘：
/// 内容变长、展开时朝屏幕中间长，贴着的那条边不动，重开也还在原处。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Anchor {
    /// `right` 时是右边缘，否则是左边缘
    pub x: i32,
    /// 上边缘
    pub y: i32,
    pub right: bool,
}

impl Anchor {
    /// 窗口宽 `width` 时左边缘在哪
    pub fn left(&self, width: i32) -> i32 {
        if self.right {
            self.x - width
        } else {
            self.x
        }
    }
}

/// 悬浮窗告诉主进程的事。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum Event {
    /// 挪到了新位置（拖动或者窗口管理器挪的）
    Moved(Anchor),
    /// 展开或收起详情
    Expanded {
        on: bool,
    },
    Opacity {
        value: f64,
    },
    /// 打开主窗口
    Open,
    /// 关掉悬浮窗
    Hide,
}

/// 把当前状态排成悬浮窗上的文字。
pub fn view(s: &Summary, settings: &Settings) -> View {
    let money = |usd: f64| fmt_money_short(usd, &s.currency, s.cny_rate);
    let mut today = format!(
        "{} token · {} 次请求",
        fmt_tokens(s.today.tokens),
        s.today.requests
    );
    if s.today.missing_price > 0 {
        today.push_str(&format!(" · {} 次缺价格", s.today.missing_price));
    }
    let live = s.rate.tokens_per_min >= 1.0;
    let rate = live.then(|| {
        let mut r = format!(
            "{} token/分 · {}/分",
            fmt_tokens(s.rate.tokens_per_min as u64),
            money(s.rate.cost_per_min)
        );
        if s.rate.active_sessions > 1 {
            r.push_str(&format!(" · {} 个会话", s.rate.active_sessions));
        }
        r
    });
    let rate_short = live.then(|| format!("{}/分", fmt_tokens(s.rate.tokens_per_min as u64)));
    let mut budgets: Vec<&BudgetBrief> = s.budgets.iter().collect();
    budgets.sort_by(|a, b| b.pct.total_cmp(&a.pct));
    let budgets: Vec<Meter> = budgets
        .into_iter()
        .take(MAX_BUDGETS)
        .map(|b| budget_meter(b, &money))
        .collect();
    View {
        cost: money(s.today.cost),
        cost_level: budgets
            .iter()
            .map(|b| b.level)
            .max_by_key(|l| *l as u8)
            .unwrap_or_default(),
        today,
        rate,
        rate_short,
        live,
        quota: s
            .quota
            .as_ref()
            .map(|q| quota_meter(q, s.now, settings.quota_lead_min, &money)),
        budgets,
    }
}

fn level(pct: f64, warn: f64, crit: f64) -> Level {
    if pct >= crit {
        Level::Crit
    } else if pct >= warn {
        Level::Warn
    } else {
        Level::Ok
    }
}

fn quota_meter(q: &QuotaBrief, now: i64, lead_min: i64, money: &dyn Fn(f64) -> String) -> Meter {
    let label = "Claude 5h".to_string();
    let reset = q.resets_at.map(|t| format!("{} 重置", fmt_hm(t)));
    let join = |first: String| {
        std::iter::once(first)
            .chain(reset.clone())
            .collect::<Vec<_>>()
            .join(" · ")
    };
    match (q.state, q.used_pct) {
        ("limited", _) => Meter {
            label,
            fraction: Some(1.0),
            short: "已满".into(),
            text: join("额度已用完".into()),
            level: Level::Crit,
        },
        ("active", Some(p)) => {
            let soon = q.eta.is_some_and(|t| t - now <= lead_min * 60_000);
            let mut lv = level(p, 0.7, 0.9);
            if q.over_cap {
                lv = Level::Crit;
            } else if soon && lv == Level::Ok {
                lv = Level::Warn;
            }
            let first = if q.over_cap {
                "超过估计的上限".to_string()
            } else {
                match q.eta {
                    Some(t) => format!("{:.0}% · 预计 {} 用完", p * 100.0, fmt_hm(t)),
                    None => format!("{:.0}%", p * 100.0),
                }
            };
            Meter {
                label,
                fraction: Some(p.clamp(0.0, 1.0)),
                short: if q.over_cap {
                    ">100%".into()
                } else {
                    format!("{:.0}%", p * 100.0)
                },
                text: join(first),
                level: lv,
            }
        }
        // 没有触顶记录、也没有手动设上限：只能显示用了多少
        ("active", None) => {
            let used = money(q.used.unwrap_or(0.0));
            Meter {
                label,
                fraction: None,
                short: used.clone(),
                text: join(format!("已用 {used}")),
                level: Level::Ok,
            }
        }
        _ => Meter {
            label,
            fraction: Some(0.0),
            short: "空闲".into(),
            text: "空闲：下一次请求开始新窗口".into(),
            level: Level::Ok,
        },
    }
}

fn budget_meter(b: &BudgetBrief, money: &dyn Fn(f64) -> String) -> Meter {
    let label = match b.period.as_str() {
        "week" => "周预算",
        "month" => "月预算",
        _ => "日预算",
    };
    let v = b.scope_value.as_deref().unwrap_or("");
    let scope = match b.scope.as_str() {
        "agent" => format!(" · {}", agent_label(v)),
        "project" => {
            let name = Path::new(v)
                .file_name()
                .map_or_else(|| v.to_string(), |n| n.to_string_lossy().into_owned());
            format!(" · {name}")
        }
        _ => String::new(),
    };
    Meter {
        label: label.into(),
        fraction: Some(b.pct.clamp(0.0, 1.0)),
        short: format!("{:.0}%", b.pct * 100.0),
        text: format!("{} / {}{scope}", money(b.spent), money(b.amount_usd)),
        level: level(b.pct, 0.8, 1.0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::summary::{Rate, Today};

    fn summary() -> Summary {
        Summary {
            version: "test",
            now: 1_000_000_000,
            currency: "USD".into(),
            cny_rate: 7.2,
            today: Today {
                cost: 12.34,
                tokens: 3_200_000,
                requests: 41,
                sessions: 3,
                missing_price: 0,
            },
            rate: Rate {
                tokens_per_min: 1_234.0,
                cost_per_min: 0.0512,
                active_sessions: 2,
            },
            quota: Some(QuotaBrief {
                state: "active",
                used: Some(20.0),
                cap: Some(32.0),
                cap_source: "estimate",
                used_pct: Some(0.61),
                eta: Some(1_000_000_000 + 3_600_000),
                resets_at: Some(1_000_000_000 + 7_200_000),
                over_cap: false,
            }),
            budgets: vec![
                BudgetBrief {
                    id: Some(1),
                    period: "day".into(),
                    scope: "all".into(),
                    scope_value: None,
                    amount_usd: 15.0,
                    spent: 12.34,
                    pct: 12.34 / 15.0,
                },
                BudgetBrief {
                    id: Some(2),
                    period: "month".into(),
                    scope: "agent".into(),
                    scope_value: Some("codex".into()),
                    amount_usd: 100.0,
                    spent: 30.0,
                    pct: 0.3,
                },
            ],
        }
    }

    #[test]
    fn view_formats_what_the_float_shows() {
        let v = view(&summary(), &Settings::default());
        assert_eq!(v.cost, "$12.34");
        assert_eq!(v.today, "3.2M token · 41 次请求");
        assert_eq!(
            v.rate.as_deref(),
            Some("1.2K token/分 · $0.05/分 · 2 个会话")
        );
        assert_eq!(v.rate_short.as_deref(), Some("1.2K/分"));
        assert!(v.live);
        let q = v.quota.unwrap();
        assert_eq!(q.short, "61%");
        assert!(q.text.starts_with("61% · 预计 "), "{}", q.text);
        assert!(q.text.ends_with(" 重置"), "{}", q.text);
        assert_eq!(q.level, Level::Ok);
        // 日预算用了 82%，排在前面，今日费用跟着提醒
        assert_eq!(v.budgets[0].label, "日预算");
        assert_eq!(v.budgets[0].level, Level::Warn);
        assert_eq!(v.budgets[1].text, "$30.00 / $100.00 · Codex");
        assert_eq!(v.cost_level, Level::Warn);
    }

    #[test]
    fn quiet_and_limited_states() {
        let mut s = summary();
        s.rate = Rate::default();
        s.budgets.clear();
        if let Some(q) = s.quota.as_mut() {
            q.state = "limited";
        }
        let settings = Settings {
            currency: "CNY".into(),
            ..Settings::default()
        };
        s.currency = "CNY".into();
        let v = view(&s, &settings);
        assert_eq!(v.cost, "¥88.85");
        assert!(!v.live);
        assert_eq!(v.rate, None);
        assert_eq!(v.cost_level, Level::Ok);
        let q = v.quota.unwrap();
        assert_eq!((q.short.as_str(), q.level), ("已满", Level::Crit));

        // 估不出上限时只显示用了多少
        let mut s = summary();
        if let Some(q) = s.quota.as_mut() {
            q.used_pct = None;
        }
        let q = view(&s, &Settings::default()).quota.unwrap();
        assert_eq!((q.short.as_str(), q.fraction), ("$20.00", None));
    }

    #[test]
    fn events_round_trip_as_json_lines() {
        let a = Anchor {
            x: -40,
            y: 12,
            right: true,
        };
        let line = serde_json::to_string(&Event::Moved(a)).unwrap();
        assert_eq!(line, r#"{"event":"moved","x":-40,"y":12,"right":true}"#);
        assert_eq!(
            serde_json::from_str::<Event>(&line).unwrap(),
            Event::Moved(a)
        );
        // 贴右边：变宽时左边缘跟着往左
        assert_eq!((a.left(100), a.left(160)), (-140, -200));
        let l = Anchor { right: false, ..a };
        assert_eq!((l.left(100), l.left(160)), (-40, -40));
        assert_eq!(
            serde_json::from_str::<Event>(r#"{"event":"open"}"#).unwrap(),
            Event::Open
        );
        let v = view(&summary(), &Settings::default());
        let back: View = serde_json::from_str(&serde_json::to_string(&v).unwrap()).unwrap();
        assert_eq!(back, v);
    }
}
