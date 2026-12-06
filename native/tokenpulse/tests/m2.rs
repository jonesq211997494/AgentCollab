//! M2 集成测试：额度记录入库、额度状态、提醒（额度、预算）、设置。
//! 日志都是现场合成的：Opus 5.5 输出 $20 / 百万 token，20,000 输出 token 的请求 = $0.40。

mod common;

use common::TempDir;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat};

use tokenpulse::adapters::claude_code::ClaudeCode;
use tokenpulse::adapters::AgentAdapter;
use tokenpulse::alerts;
use tokenpulse::collector::Collector;
use tokenpulse::pipeline::pricing::Pricing;
use tokenpulse::quota;
use tokenpulse::store::settings::{Budget, Settings};
use tokenpulse::store::sources::AgentSource;
use tokenpulse::store::Store;
use tokenpulse::util::{local_period_start, now_ms};

const MIN: i64 = 60_000;
const SID: &str = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

struct Env {
    file: PathBuf,
    store: Store,
    collector: Collector,
    pricing: Pricing,
    next: usize,
    /// 放在最后：先关掉数据库，再删目录
    _dir: TempDir,
}

impl Env {
    fn new(name: &str) -> Self {
        let dir = TempDir::new(&format!("m2-{name}"));
        let project = dir.join("projects").join("-w-demo");
        fs::create_dir_all(&project).unwrap();
        let file = project.join(format!("{SID}.jsonl"));
        fs::write(&file, "").unwrap();
        let root = dir.join("projects").canonicalize().unwrap();
        let adapters: Vec<Box<dyn AgentAdapter>> = vec![Box::new(ClaudeCode::new(vec![root]))];
        Self {
            store: Store::open(&dir.join("usage.db")).unwrap(),
            collector: Collector::new(adapters),
            pricing: Pricing::builtin(),
            file,
            next: 0,
            _dir: dir,
        }
    }

    fn append(&mut self, lines: &[String]) {
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&self.file)
            .unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        self.collector
            .scan(&mut self.store, &self.pricing, None, false)
            .unwrap();
    }

    /// 一次请求：`output` 个输出 token
    fn usage(&mut self, ts: i64, output: u64) -> String {
        self.next += 1;
        let n = self.next;
        format!(
            r#"{{"type":"assistant","sessionId":"{SID}","requestId":"req_{n}","timestamp":"{}","cwd":"/w/demo","message":{{"id":"msg_{n}","model":"claude-opus-5-5","usage":{{"input_tokens":0,"output_tokens":{output}}}}}}}"#,
            iso(ts)
        )
    }
}

/// 被限额拒绝时 Claude Code 写的那种行（`resetsAt` 是 Unix 秒）
fn rejection(ts: i64, resets_at: i64) -> String {
    format!(
        r#"{{"type":"assistant","sessionId":"{SID}","timestamp":"{}","message":{{"id":"x{ts}","model":"<synthetic>","usage":{{"input_tokens":0,"output_tokens":0}}}},"apiError":"usage_limit_reached","quotaLimits":{{"status":"rejected","resetsAt":{},"rateLimitType":"five_hour","isUsingOverage":false}},"isApiErrorMessage":true}}"#,
        iso(ts),
        resets_at / 1000
    )
}

fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// 整 10 分钟的一个历史时刻
fn t0() -> i64 {
    let t = now_ms() - 20 * 24 * 60 * MIN;
    t - t % (10 * MIN)
}

#[test]
fn quota_status_and_alerts_follow_the_window() {
    let mut env = Env::new("quota");
    let t0 = t0();
    // 3 个历史触顶窗口：每个用 60 分钟、每分钟一次请求（共 $24），然后被拒
    let mut lines = Vec::new();
    for k in 0..3 {
        let start = t0 + k * 600 * MIN;
        for m in 0..60 {
            lines.push(env.usage(start + m * MIN, 20_000));
        }
        lines.push(rejection(start + 61 * MIN, start + 300 * MIN));
        // 被拒后重试，又被拒一次（同一个重置时间）
        lines.push(rejection(start + 70 * MIN, start + 300 * MIN));
    }
    // 当前窗口：同样的速度用了 50 分钟
    let cur = t0 + 1800 * MIN;
    for m in 0..50 {
        lines.push(env.usage(cur + m * MIN, 20_000));
    }
    env.append(&lines);
    assert_eq!(
        env.store
            .quota_hits(quota::AGENT, quota::LIMIT, 0)
            .unwrap()
            .len(),
        6
    );

    let s = Settings::default();
    let now = cur + 50 * MIN;
    let st = quota::load(&env.store, now, &quota::Options::from(&s)).unwrap();
    assert_eq!(st.state, "active");
    let est = st.estimate.as_ref().unwrap();
    assert_eq!(est.samples, 3);
    assert!((est.median - 24.0).abs() < 1e-6, "{est:?}");
    let w = st.window.as_ref().unwrap();
    assert_eq!(w.start, cur);
    assert!((w.used - 20.0).abs() < 1e-6);
    // 还差 $4，近 20 分钟每分钟 $0.38：约 10.5 分钟后
    let eta = st.eta.unwrap();
    assert!((now + 10 * MIN..now + 11 * MIN).contains(&eta), "{eta}");
    assert_eq!(st.history.len(), 4);

    // 即将用完：只提醒一次
    let (_, fired) = alerts::check(&env.store, now, &s).unwrap();
    assert_eq!(fired.len(), 1, "{fired:?}");
    assert_eq!(fired[0].alert.title, "Claude 额度可能快用完了");
    assert!(fired[0].notify);
    assert!(alerts::check(&env.store, now + MIN, &s)
        .unwrap()
        .1
        .is_empty());

    // 被拒：提醒已用完
    let line = rejection(cur + 61 * MIN, cur + 300 * MIN);
    env.append(&[line]);
    let (st, fired) = alerts::check(&env.store, cur + 62 * MIN, &s).unwrap();
    assert_eq!(st.state, "limited");
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].alert.level, "critical");

    // 重置后提醒一次，之后不再重复
    let (st, fired) = alerts::check(&env.store, cur + 301 * MIN, &s).unwrap();
    assert_eq!(st.state, "idle");
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].alert.title, "Claude 额度已重置");
    assert!(alerts::check(&env.store, cur + 302 * MIN, &s)
        .unwrap()
        .1
        .is_empty());

    // 关掉"重置"通知：照样记录，但不弹
    let quiet = Settings {
        notify_reset: false,
        ..Settings::default()
    };
    let line = rejection(cur + 400 * MIN, cur + 600 * MIN);
    env.append(&[line]);
    let (_, fired) = alerts::check(&env.store, cur + 601 * MIN, &quiet).unwrap();
    assert_eq!(fired.len(), 1);
    assert!(!fired[0].notify);
    assert_eq!(env.store.alerts(20).unwrap().len(), 4);
}

#[test]
fn budget_alerts_only_the_highest_step_reached() {
    let mut env = Env::new("budget");
    let now = now_ms();
    let day = local_period_start(now, "day");
    let ts = day + (now - day) / 2;
    let line = env.usage(ts, 100_000); // $2
    env.append(&[line]);
    let spent = env.store.spend_since(day, "all", None).unwrap();
    assert!((spent - 2.0).abs() < 1e-6, "{spent}");
    assert!(
        (env.store
            .spend_since(day, "agent", Some("claude-code"))
            .unwrap()
            - 2.0)
            .abs()
            < 1e-6
    );
    assert_eq!(
        env.store.spend_since(day, "agent", Some("codex")).unwrap(),
        0.0
    );
    assert!(
        (env.store
            .spend_since(day, "project", Some("/w/demo"))
            .unwrap()
            - 2.0)
            .abs()
            < 1e-6
    );

    // 预算 $2.35：已用 85%，只提醒 80% 一档，不连发 50% 和 80%
    let mut budget = Budget {
        id: None,
        period: "day".into(),
        scope: "all".into(),
        scope_value: None,
        amount_usd: 2.35,
        enabled: true,
    };
    budget.id = Some(env.store.save_budget(&budget, now).unwrap());
    let s = Settings {
        currency: "CNY".into(),
        cny_rate: 7.0,
        ..Settings::default()
    };
    let (_, fired) = alerts::check(&env.store, now, &s).unwrap();
    assert_eq!(fired.len(), 1, "{fired:?}");
    assert_eq!(fired[0].alert.level, "warning");
    assert_eq!(fired[0].alert.title, "今日预算已用 80%");
    assert_eq!(fired[0].alert.body, "今日已花 ¥14.00，预算 ¥16.45。");
    assert!(alerts::check(&env.store, now, &s).unwrap().1.is_empty());

    // 超支到 170%：关掉重复提醒时只提醒用完
    let line = env.usage(ts + 1, 100_000);
    env.append(&[line]);
    let no_repeat = Settings {
        budget_repeat_pct: 0,
        ..s.clone()
    };
    let (_, fired) = alerts::check(&env.store, now, &no_repeat).unwrap();
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].alert.title, "今日预算已用完");
    // 默认每多花 50% 再提醒一次：已经越过 150% 这一档，提醒一次，之后不重复
    let (_, fired) = alerts::check(&env.store, now, &s).unwrap();
    assert_eq!(fired.len(), 1, "{fired:?}");
    assert_eq!(fired[0].alert.level, "critical");
    assert_eq!(fired[0].alert.title, "今日预算已超出 50%");
    assert_eq!(
        fired[0].alert.body,
        "今日已花 ¥28.00，预算 ¥16.45，是预算的 170%。"
    );
    assert!(alerts::check(&env.store, now, &s).unwrap().1.is_empty());

    // 改了金额：按新金额重新提醒
    budget.amount_usd = 7.0;
    env.store.save_budget(&budget, now).unwrap();
    let (_, fired) = alerts::check(&env.store, now, &s).unwrap();
    assert_eq!(fired.len(), 1);
    assert_eq!(fired[0].alert.title, "今日预算已用一半");

    // 停用、删除
    budget.enabled = false;
    env.store.save_budget(&budget, now).unwrap();
    assert!(!env.store.budgets().unwrap()[0].enabled);
    env.store.delete_budget(budget.id.unwrap()).unwrap();
    assert!(env.store.budgets().unwrap().is_empty());
    assert_eq!(env.store.alerts(10).unwrap().len(), 4);
}

#[test]
fn bad_budgets_are_rejected() {
    let env = Env::new("bad-budget");
    let ok = Budget {
        id: None,
        period: "week".into(),
        scope: "agent".into(),
        scope_value: Some("claude-code".into()),
        amount_usd: 50.0,
        enabled: true,
    };
    assert!(env.store.save_budget(&ok, 0).is_ok());
    for bad in [
        Budget {
            period: "year".into(),
            ..ok.clone()
        },
        Budget {
            amount_usd: 0.0,
            ..ok.clone()
        },
        Budget {
            scope_value: Some("  ".into()),
            ..ok.clone()
        },
        Budget {
            id: Some(999),
            ..ok.clone()
        },
    ] {
        assert!(env.store.save_budget(&bad, 0).is_err(), "{bad:?}");
    }
}

#[test]
fn settings_round_trip() {
    let env = Env::new("settings");
    assert_eq!(env.store.settings().unwrap(), Settings::default());
    let s = Settings {
        quota_lead_min: 45,
        quota_cap_usd: Some(30.0),
        tray_title: "quota".into(),
        ..Settings::default()
    };
    assert_eq!(env.store.save_settings(&s).unwrap(), s);
    assert_eq!(env.store.settings().unwrap(), s);
}

#[test]
fn analytics_groups_by_local_day_and_hour() {
    use chrono::{Datelike, Local, Timelike};
    let mut env = Env::new("analytics");
    let day0 = local_period_start(t0(), "day");
    // 第一天 10:15 两次请求（$0.40 × 2），第二天 23:40 一次（$0.20）
    let a = day0 + 615 * MIN;
    let b = day0 + (24 * 60 + 23 * 60 + 40) * MIN;
    let lines = vec![
        env.usage(a, 20_000),
        env.usage(a + MIN, 20_000),
        env.usage(b, 10_000),
    ];
    env.append(&lines);
    let local = |ms: i64| {
        DateTime::from_timestamp_millis(ms)
            .unwrap()
            .with_timezone(&Local)
    };

    let an = env
        .store
        .analytics(&env.pricing, Some(day0), now_ms())
        .unwrap();
    assert_eq!(an.totals.requests, 3);
    assert_eq!(an.days.len(), 2);
    assert_eq!(an.days[0].day, local(a).format("%Y-%m-%d").to_string());
    assert_eq!(an.days[0].requests, 2);
    assert!((an.days[0].cost - 0.80).abs() < 1e-9);
    assert_eq!(an.days[1].day, local(b).format("%Y-%m-%d").to_string());
    let cell = an.heat.iter().find(|c| c.requests == 2).unwrap();
    assert_eq!(u32::from(cell.hour), local(a).hour());
    assert_eq!(
        u32::from(cell.weekday),
        local(a).weekday().num_days_from_sunday()
    );
    assert_eq!(an.by_agent.len(), 1);
    assert_eq!(an.by_agent[0].key, "claude-code");
    assert_eq!(an.by_project.len(), 1);
    assert!((an.by_project[0].cost - 1.0).abs() < 1e-9);

    // 只算 since 之后
    let later = env
        .store
        .analytics(&env.pricing, Some(b - MIN), now_ms())
        .unwrap();
    assert_eq!(later.totals.requests, 1);
    assert_eq!(later.days.len(), 1);
    // 不给 since 就从最早的请求算起
    let all = env.store.analytics(&env.pricing, None, now_ms()).unwrap();
    assert_eq!(all.from, a);
}

#[test]
fn sources_list_roots_and_counts() {
    let mut env = Env::new("sources");
    let t = t0();
    let lines = vec![env.usage(t, 1_000), env.usage(t + MIN, 1_000)];
    env.append(&lines);
    let agents: Vec<AgentSource> = env
        .collector
        .adapters()
        .into_iter()
        .map(|(id, info, roots)| AgentSource::new(id, info, &roots))
        .collect();
    let s = env.store.sources(agents, "test-prices").unwrap();
    let cc = s.agents.iter().find(|a| a.id == "claude-code").unwrap();
    assert!(cc.verified);
    assert_eq!(cc.roots.len(), 1);
    assert_eq!(cc.candidates, cc.roots); // 用户指定了目录，就只找这一个
    assert_eq!((cc.files, cc.events), (1, 2));
    assert_eq!((cc.first_ts, cc.last_ts), (Some(t), Some(t + MIN)));
    assert_eq!((s.db.events, s.db.sessions), (2, 1));
    assert_eq!(s.db.schema_version, "4");
    assert_eq!(s.db.pricing_version, "test-prices");
    assert!(s.db.size_bytes > 0);
}

#[test]
fn official_quotas_take_the_latest_per_limit() {
    let env = Env::new("official");
    let t = t0();
    let conn = rusqlite_conn(env.store.path());
    let add = |agent: &str, limit: &str, ts: i64, pct: Option<f64>, win: Option<i64>| {
        conn.execute(
            "INSERT INTO quota_events (agent, limit_type, ts, status, resets_at, used_pct, window_min) \
             VALUES (?1, ?2, ?3, 'ok', ?4, ?5, ?6)",
            rusqlite::params![agent, limit, ts, ts + 60 * MIN, pct, win],
        )
        .unwrap();
    };
    add("codex", "five_hour", t - 10 * MIN, Some(30.0), Some(300));
    add("codex", "five_hour", t, Some(45.0), Some(300));
    add("codex", "seven_day", t - 5 * MIN, Some(12.0), Some(10_080));
    add(
        "codex",
        "five_hour",
        t - 9 * 24 * 60 * MIN,
        Some(99.0),
        Some(300),
    ); // 太旧
    add("claude-code", "five_hour", t, None, None); // 被拒记录，没有百分比
    let q = env.store.official_quotas(t - 8 * 24 * 60 * MIN).unwrap();
    let got: Vec<(&str, &str, i64, f64)> = q
        .iter()
        .map(|o| (o.agent.as_str(), o.limit.as_str(), o.ts, o.used_pct))
        .collect();
    assert_eq!(
        got,
        vec![
            ("codex", "five_hour", t, 0.45),
            ("codex", "seven_day", t - 5 * MIN, 0.12)
        ]
    );
    assert_eq!(q[0].resets_at, Some(t + 60 * MIN));
}

#[test]
fn periods_start_at_local_midnight() {
    let now = now_ms();
    let day = local_period_start(now, "day");
    let week = local_period_start(now, "week");
    let month = local_period_start(now, "month");
    assert!(day <= now && now - day < 25 * 60 * MIN);
    assert!(week <= day && day - week < 7 * 25 * 60 * MIN);
    assert!(month <= day && day - month < 31 * 25 * 60 * MIN);
}

#[test]
fn old_databases_are_migrated_and_reread() {
    // 版本 1 的数据库：读取进度要清掉，下次扫描从头读，补上额度记录
    let dir = TempDir::new("m2-migrate");
    let db = dir.join("usage.db");
    {
        let store = Store::open(&db).unwrap();
        drop(store);
    }
    let conn = rusqlite_conn(&db);
    conn.execute_batch(
        "UPDATE meta SET value = '1' WHERE key = 'schema_version';
         INSERT INTO file_cursors (path, agent, dev, inode, size, read_offset, head_len, head_hash, ctx_json, updated_at)
         VALUES ('/x.jsonl', 'claude-code', 1, 2, 3, 3, 3, 'h', '{}', 0);",
    )
    .unwrap();
    drop(conn);
    let store = Store::open(&db).unwrap();
    drop(store);
    let conn = rusqlite_conn(&db);
    let cursors: i64 = conn
        .query_row("SELECT COUNT(*) FROM file_cursors", [], |r| r.get(0))
        .unwrap();
    let version: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!((cursors, version.as_str()), (0, "4"));
}

fn rusqlite_conn(path: &Path) -> rusqlite::Connection {
    rusqlite::Connection::open(path).unwrap()
}
