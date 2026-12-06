//! 界面查询（store::views）的集成测试：用 tests/fixtures 的示例日志建库，检查总览、实时页、
//! 会话列表和详情的汇总，以及序列化给前端的字段名。
//!
//! 示例会话见 tests/m0.rs 的说明：主线程 msg_A、msg_B、msg_C（Opus 5.5），
//! 子代理 msg_S（Haiku 5.5），合计 4 次请求、$0.029971。

mod common;

use common::TempDir;
use std::fs;
use std::path::Path;

use tokenpulse::adapters::claude_code::ClaudeCode;
use tokenpulse::adapters::AgentAdapter;
use tokenpulse::collector::Collector;
use tokenpulse::pipeline::pricing::Pricing;
use tokenpulse::store::Store;

const SID: &str = "0f8e4a52-1d3b-4c6e-9a7f-2b5c8d9e1f00";
const MIN: i64 = 60_000;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 86_400_000;

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for e in fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let dst = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &dst);
        } else {
            fs::copy(e.path(), dst).unwrap();
        }
    }
}

/// 新建数据库并扫一遍示例日志。数据库所在的临时目录一起交回：调用方要留着它（绑定到 `_dir`，
/// 不能用 `_`），测试结束时才删
fn scanned(name: &str) -> (Store, Pricing, TempDir) {
    let dir = TempDir::new(name);
    let fixtures =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-code/projects");
    copy_dir(&fixtures, &dir.join("projects"));
    let root = dir.join("projects").canonicalize().unwrap();
    let mut store = Store::open(&dir.join("usage.db")).unwrap();
    let pricing = Pricing::builtin();
    let adapters: Vec<Box<dyn AgentAdapter>> = vec![Box::new(ClaudeCode::new(vec![root]))];
    let rep = Collector::new(adapters)
        .scan(&mut store, &pricing, None, false)
        .unwrap();
    assert!(rep.errors.is_empty(), "{:?}", rep.errors);
    (store, pricing, dir)
}

#[test]
fn session_detail_breaks_down_threads_models_and_requests() {
    let (store, _, _dir) = scanned("views-detail");
    let d = store.session_detail(SID).unwrap().expect("示例会话");
    let b = &d.brief;
    assert_eq!(b.agent, "claude-code");
    assert_eq!(b.requests, 4);
    assert_eq!(b.subagents, 1);
    assert_eq!(b.missing_price, 0);
    assert!(close(b.cost, 0.029971), "{}", b.cost);
    assert_eq!(b.tokens.input, 3 + 5 + 1 + 20);
    assert_eq!(b.tokens.output, 120 + 200 + 10 + 50);
    assert_eq!(b.tokens.cache_read, 1000 + 2000 + 500 + 90_000);
    assert_eq!(
        b.tokens.cache_write,
        500 + 300 + 20_000,
        "5 分钟档 + 1 小时档"
    );
    assert_eq!(
        b.tokens.total,
        b.tokens.input + b.tokens.output + b.tokens.cache_read + b.tokens.cache_write
    );
    assert!(b.title.is_some(), "标题来自日志里的自定义标题");
    assert!(b.project.is_some());
    assert_eq!(
        b.models,
        ["claude-haiku-5-5", "claude-opus-5-5"],
        "按 token 从多到少"
    );
    // 当前模型和上下文看主线程最近一次请求（msg_C：输入 1 + 缓存读 500），子代理不算
    assert_eq!(b.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(b.context, Some(1 + 500));
    assert_eq!(b.context_window, Some(1_000_000));

    // 主线程在前、子代理在后，合起来等于整个会话
    assert_eq!(d.threads.len(), 2);
    assert_eq!(d.threads[0].subagent_id, None);
    assert_eq!(d.threads[0].requests, 3);
    assert!(d.threads[1].subagent_id.is_some());
    assert_eq!(d.threads[1].requests, 1);
    assert_eq!(
        d.threads.iter().map(|t| t.tokens.total).sum::<u64>(),
        b.tokens.total
    );

    // 模型按费用从高到低
    let models: Vec<&str> = d.by_model.iter().map(|m| m.key.as_str()).collect();
    assert_eq!(models, ["claude-haiku-5-5", "claude-opus-5-5"]);
    assert!(close(
        d.by_model.iter().map(|m| m.cost).sum::<f64>(),
        b.cost
    ));

    // 全部请求，按时间先后
    let rows = &d.request_rows;
    assert_eq!(rows.len(), 4);
    assert!(rows.windows(2).all(|w| w[0].ts <= w[1].ts));
    assert_eq!(rows.iter().filter(|r| r.subagent_id.is_some()).count(), 1);
    assert_eq!(b.first_ts, rows[0].ts);
    assert_eq!(b.last_ts, rows[3].ts);

    assert!(store.session_detail("no-such-session").unwrap().is_none());
}

#[test]
fn overview_and_live_sum_the_right_windows() {
    let (store, pricing, _dir) = scanned("views-overview");
    let d = store.session_detail(SID).unwrap().unwrap();
    let (first, last) = (d.brief.first_ts, d.brief.last_ts);
    let now = last + 30_000;
    let day_start = first - HOUR;

    let ov = store.overview(&pricing, now, day_start).unwrap();
    assert_eq!(ov.first_ts, Some(first));
    assert_eq!(ov.today.requests, 4);
    assert_eq!(ov.today.sessions, 1);
    assert!(close(ov.today.cost, 0.029971), "{}", ov.today.cost);
    assert_eq!(ov.yesterday.requests, 0);

    // 分桶不丢不重，桶的起点对齐
    assert_eq!(ov.hourly.iter().map(|b| b.requests).sum::<i64>(), 4);
    assert_eq!(ov.minutes.iter().map(|b| b.requests).sum::<i64>(), 4);
    assert_eq!(ov.minute_start.rem_euclid(MIN), 0);
    assert!(ov
        .minutes
        .iter()
        .all(|b| b.start >= ov.minute_start && b.start <= now && b.start.rem_euclid(MIN) == 0));
    let recent3 = d
        .request_rows
        .iter()
        .filter(|r| r.ts >= now - 3 * MIN)
        .count();
    assert_eq!(ov.last3m.requests, recent3 as i64);

    assert_eq!(ov.by_agent.len(), 1);
    assert_eq!(ov.by_agent[0].key, "claude-code");
    assert_eq!(ov.by_agent[0].requests, 4);
    assert_eq!(ov.by_model.len(), 2);

    // 缓存省下的钱：缓存读的 token 按输入价本该付的，减去按缓存读价实际付的
    let expected: f64 = ov
        .by_model
        .iter()
        .map(|m| {
            let r = pricing.lookup(&m.key).unwrap().rates_for(0);
            m.tokens.cache_read as f64 * (r.input - r.cache_read) / 1e6
        })
        .sum();
    assert!(ov.cache_saved > 0.0 && close(ov.cache_saved, expected));

    assert_eq!(ov.active.len(), 1, "30 分钟内有请求");
    assert_eq!(ov.active[0].session_id, SID);
    assert_eq!(ov.recent.len(), 4);
    assert!(ov.recent.windows(2).all(|w| w[0].ts >= w[1].ts), "新的在前");

    // 一小时后：会话不再活跃，分钟图空了，但还算今天
    let later = store.overview(&pricing, last + HOUR, day_start).unwrap();
    assert!(later.active.is_empty());
    assert!(later.minutes.is_empty());
    assert_eq!(later.last3m.requests, 0);
    assert_eq!(later.today.requests, 4);

    // 第二天：今天没有，昨天同时段有
    let next = store
        .overview(&pricing, now + DAY, day_start + DAY)
        .unwrap();
    assert_eq!(next.today.requests, 0);
    assert_eq!(next.yesterday.requests, 4);

    let live = store.live(now, day_start, 3 * HOUR, 24).unwrap();
    assert_eq!(live.sessions.len(), 1);
    let s = &live.sessions[0];
    assert_eq!(s.brief.session_id, SID);
    assert_eq!(s.recent.len(), 4);
    assert!(
        s.recent.windows(2).all(|w| w[0].ts <= w[1].ts),
        "柱子从旧到新"
    );
    assert_eq!(s.recent.iter().filter(|b| b.subagent).count(), 1);
    assert_eq!(live.events.len(), 4);
    assert_eq!(live.today.requests, 4);
    let minute = d
        .request_rows
        .iter()
        .filter(|r| r.ts >= now - now.rem_euclid(MIN))
        .count();
    assert_eq!(live.minute.requests, minute as i64);

    // 超出时间窗口的会话不出现在实时页
    let quiet = store
        .live(last + 4 * HOUR, day_start, 3 * HOUR, 24)
        .unwrap();
    assert!(quiet.sessions.is_empty());
}

#[test]
fn session_list_only_sums_requests_in_range() {
    let (store, _, _dir) = scanned("views-list");
    let all = store.session_list(None).unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].requests, 4);

    let d = store.session_detail(SID).unwrap().unwrap();
    let since = d.request_rows.last().unwrap().ts;
    let part = store.session_list(Some(since)).unwrap();
    assert_eq!(part.len(), 1);
    let n = d.request_rows.iter().filter(|r| r.ts >= since).count();
    assert_eq!(part[0].requests, n as i64, "只汇总范围内的请求");
    assert!(part[0].tokens.total < all[0].tokens.total);

    assert!(store
        .session_list(Some(d.brief.last_ts + 1))
        .unwrap()
        .is_empty());
}

#[test]
fn empty_database() {
    let dir = TempDir::new("views-empty");
    let store = Store::open(&dir.join("usage.db")).unwrap();
    let pricing = Pricing::builtin();
    let now = 1_800_000_000_000;
    let ov = store.overview(&pricing, now, now - 10 * HOUR).unwrap();
    assert_eq!(ov.first_ts, None);
    assert_eq!(ov.today.requests, 0);
    assert!(close(ov.today.cost, 0.0));
    assert!(ov.hourly.is_empty() && ov.minutes.is_empty());
    assert!(ov.by_agent.is_empty() && ov.by_model.is_empty());
    assert!(ov.active.is_empty() && ov.recent.is_empty());
    assert!(close(ov.cache_saved, 0.0));
    assert!(store.session_list(None).unwrap().is_empty());
    let live = store.live(now, now - 10 * HOUR, 3 * HOUR, 24).unwrap();
    assert!(live.sessions.is_empty() && live.events.is_empty());
}

#[test]
fn json_field_names_match_the_frontend() {
    let (store, pricing, _dir) = scanned("views-json");
    let d = store.session_detail(SID).unwrap().unwrap();
    let v = serde_json::to_value(&d).unwrap();
    // 会话概况展开在顶层：请求次数和请求列表不能用同一个字段名
    assert_eq!(v["requests"], 4);
    assert_eq!(v["requestRows"].as_array().map(Vec::len), Some(4));
    for k in [
        "sessionId",
        "agent",
        "project",
        "title",
        "model",
        "models",
        "firstTs",
        "lastTs",
        "tokens",
        "cost",
        "missingPrice",
        "subagents",
        "context",
        "contextWindow",
        "byModel",
        "threads",
    ] {
        assert!(v.get(k).is_some(), "会话详情缺少 {k}");
    }
    assert!(v["tokens"]["cacheRead"].is_u64());
    assert!(v["threads"][0]["subagentId"].is_null());

    let ov = serde_json::to_value(
        store
            .overview(&pricing, d.brief.last_ts, d.brief.first_ts)
            .unwrap(),
    )
    .unwrap();
    for k in [
        "now",
        "dayStart",
        "firstTs",
        "today",
        "yesterday",
        "hourly",
        "minuteStart",
        "minutes",
        "last3m",
        "byAgent",
        "byModel",
        "cacheSaved",
        "active",
        "recent",
    ] {
        assert!(ov.get(k).is_some(), "总览缺少 {k}");
    }
    // 从库里查出的请求不带 change（只有实时推送的新请求才有）
    assert!(ov["recent"][0].get("change").is_none());
    assert!(ov["recent"][0]["sessionId"].is_string());
}

/// 用真实数据库量查询耗时，只打印耗时和行数（不打印项目、标题等内容）。平时跳过：
///
/// ```text
/// TOKENPULSE_BENCH_DB=/path/to/usage.db \
///   cargo test --release --no-default-features --test views -- --ignored --nocapture
/// ```
#[test]
#[ignore]
fn bench_real_database() {
    let Ok(path) = std::env::var("TOKENPULSE_BENCH_DB") else {
        eprintln!("没有设置 TOKENPULSE_BENCH_DB，跳过");
        return;
    };
    let store = Store::open(Path::new(&path)).unwrap();
    let pricing = Pricing::builtin();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let day_start = now - now.rem_euclid(DAY);
    let time = |name: &str, f: &mut dyn FnMut() -> usize| {
        let mut best = u128::MAX;
        let mut rows = 0;
        for _ in 0..7 {
            let t = std::time::Instant::now();
            rows = f();
            best = best.min(t.elapsed().as_micros());
        }
        println!("{name:<16}{:>9.2} ms  {rows} 行", best as f64 / 1000.0);
    };
    let total = store.session_list(None).unwrap();
    println!(
        "数据库：{} 个会话，{} 次请求",
        total.len(),
        total.iter().map(|s| s.requests).sum::<i64>()
    );
    time("overview", &mut || {
        let o = store.overview(&pricing, now, day_start).unwrap();
        o.minutes.len() + o.active.len() + o.recent.len()
    });
    time("live", &mut || {
        store
            .live(now, day_start, 3 * HOUR, 24)
            .unwrap()
            .sessions
            .len()
    });
    time("sessions 30 天", &mut || {
        store.session_list(Some(now - 30 * DAY)).unwrap().len()
    });
    time("sessions 全部", &mut || {
        store.session_list(None).unwrap().len()
    });
    let biggest = total.iter().max_by_key(|s| s.requests).unwrap();
    time("最大会话详情", &mut || {
        store
            .session_detail(&biggest.session_id)
            .unwrap()
            .map_or(0, |d| d.request_rows.len())
    });
}
