//! M0 集成测试：用 tests/fixtures 里的示例日志跑一遍扫描、去重、计价、增量读取和对账。
//!
//! 示例会话里的请求（Opus 5.5：输入 4 / 输出 20 / 缓存读 0.2 / 5 分钟写 5 / 1 小时写 8 美元每百万）：
//! - msg_A：两行（思考块、文本块），合并后 输入 3、输出 120、缓存读 1000、1 小时写 500 → $0.006612
//! - msg_B：输入 5、输出 200、缓存读 2000、5 分钟写 300 → $0.00592
//! - msg_C：输入 1、输出 10、缓存读 500 → $0.000304（在 cost-state 快照之后）
//! - 子代理 msg_S（Haiku 5.5）：输入 20、输出 50、缓存读 90000、5 分钟写 20000，
//!   输入总量 110,020 超过 10 万，整条按高档 → $0.017135
//! - 另有一条工具结果里的 usage（子代理汇总，不是请求）和一条 `<synthetic>` 消息，都应忽略

mod common;

use common::TempDir;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use tokenpulse::adapters::claude_code::ClaudeCode;
use tokenpulse::adapters::AgentAdapter;
use tokenpulse::collector::Collector;
use tokenpulse::pipeline::pricing::Pricing;
use tokenpulse::pipeline::reconcile::{self, Status};
use tokenpulse::store::{Change, Store};

const SID: &str = "0f8e4a52-1d3b-4c6e-9a7f-2b5c8d9e1f00";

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

fn collector_for(root: &Path) -> Collector {
    let adapters: Vec<Box<dyn AgentAdapter>> =
        vec![Box::new(ClaudeCode::new(vec![root.to_path_buf()]))];
    Collector::new(adapters)
}

struct Env {
    root: PathBuf,
    store: Store,
    collector: Collector,
    pricing: Pricing,
    /// 放在最后：先关掉数据库，再删目录
    _dir: TempDir,
}

impl Env {
    fn main_file(&self) -> PathBuf {
        self.root
            .join("-home-demo-app")
            .join(format!("{SID}.jsonl"))
    }
}

fn setup(name: &str) -> Env {
    let dir = TempDir::new(name);
    let fixtures =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-code/projects");
    copy_dir(&fixtures, &dir.join("projects"));
    let root = dir.join("projects").canonicalize().unwrap();
    Env {
        store: Store::open(&dir.join("usage.db")).unwrap(),
        collector: collector_for(&root),
        pricing: Pricing::builtin(),
        root,
        _dir: dir,
    }
}

fn append(path: &Path, s: &str) {
    let mut f = fs::OpenOptions::new().append(true).open(path).unwrap();
    f.write_all(s.as_bytes()).unwrap();
}

fn only(p: &Path) -> HashSet<PathBuf> {
    [p.to_path_buf()].into_iter().collect()
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn scan_dedups_prices_and_reconciles() {
    let mut env = setup("scan");
    let rep = env
        .collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    assert!(rep.errors.is_empty(), "{:?}", rep.errors);
    assert_eq!(rep.files, 2);
    assert_eq!(rep.files_read, 2);
    assert_eq!(rep.resets, 0);
    let s = &rep.stats;
    assert_eq!(s.new_events, 4, "msg_A、msg_B、msg_C、子代理 msg_S");
    assert_eq!(s.updated_events, 1, "msg_A 的第二行 output 更大");
    assert_eq!(s.duplicate_lines, 1);
    assert_eq!(s.new_missing_price, 0);
    assert_eq!(s.snapshots, 1);
    assert_eq!(
        s.titles, 1,
        "同一会话：先写自定义标题，之后的 agent 名称级别低、不覆盖"
    );

    let t = env.store.totals(None).unwrap();
    assert_eq!(t.requests, 4);
    assert_eq!(t.sessions, 1, "子代理的用量归到父会话");
    assert_eq!(t.tokens.input, 3 + 5 + 1 + 20);
    assert_eq!(t.tokens.output, 120 + 200 + 10 + 50);
    assert_eq!(t.tokens.reasoning, 30);
    assert_eq!(t.tokens.cache_read, 1000 + 2000 + 500 + 90_000);
    assert_eq!(t.tokens.cache_write_5m, 300 + 20_000);
    assert_eq!(t.tokens.cache_write_1h, 500);
    assert_eq!(t.missing_price, 0);
    assert!(close(t.cost, 0.029971), "{}", t.cost);

    let models = env.store.by_model(None).unwrap();
    let names: Vec<&str> = models.iter().map(|m| m.model.as_str()).collect();
    assert_eq!(
        names,
        ["claude-haiku-5-5", "claude-opus-5-5"],
        "按费用从高到低"
    );

    // 再扫一遍：没有新内容，一个文件都不读
    let again = env
        .collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    assert_eq!(again.files_read, 0);
    assert_eq!(again.stats.new_events + again.stats.updated_events, 0);

    // 全部重读（scan --full）：请求按去重键合并、标题没变，什么都不算变化；快照重建、不重复
    env.store.reset_progress().unwrap();
    let full = env
        .collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    assert_eq!(full.files_read, 2);
    assert_eq!(full.stats.new_events + full.stats.updated_events, 0);
    assert_eq!(full.stats.titles, 0);
    assert_eq!(full.stats.snapshots, 1);
    assert_eq!(env.store.totals(None).unwrap().requests, 4);

    let r = reconcile::run(&env.store, &env.pricing).unwrap();
    assert_eq!(r.price.checked, 1, "Opus 那一条；Haiku 5.5 分档计价，跳过");
    assert_eq!(r.price.matched, 1);
    assert_eq!(
        r.price.skipped.get("claude-haiku-5-5").map(|x| x.0),
        Some(1)
    );
    assert_eq!(r.sessions.len(), 1);
    let sess = &r.sessions[0];
    assert_eq!(
        sess.title.as_deref(),
        Some("示例会话"),
        "自定义标题优先于 agent 名称"
    );
    assert_eq!(sess.snapshots, 1);
    assert_eq!(sess.requests_after, 1, "msg_C 在快照之后");
    assert_eq!(sess.models.len(), 2);
    assert!(
        sess.models.iter().all(|m| m.status == Status::Exact),
        "{:?}",
        sess.models
    );
    let (reported, logged) = r.coverage().unwrap();
    assert!(close(reported, 0.029667), "{reported}");
    assert!(close(logged, 0.029667), "{logged}");
}

#[test]
fn incremental_reads_partial_lines_and_rewrites() {
    let mut env = setup("incr");
    env.collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    let main = env.main_file();
    let line = r#"{"type":"assistant","sessionId":"__SID__","cwd":"/home/demo/app","requestId":"req_D","timestamp":"2026-11-20T08:06:00.000Z","message":{"id":"msg_D","model":"claude-opus-5-5","usage":{"input_tokens":2,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#
        .replace("__SID__", SID);
    let (first, rest) = line.split_at(line.len() / 2);

    // agent 只写了半行：不消费
    append(&main, first);
    let rep = env
        .collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    assert_eq!(rep.files_read, 1);
    assert_eq!(rep.lines, 0);
    assert_eq!(rep.stats.new_events, 0);

    // 写完这一行：只扫这个文件，从上次的位置接着读
    append(&main, &format!("{rest}\n"));
    let rep = env
        .collector
        .scan(&mut env.store, &env.pricing, Some(&only(&main)), true)
        .unwrap();
    assert_eq!(rep.lines, 1, "只读新增的那一行");
    assert_eq!(rep.stats.new_events, 1);
    assert_eq!(rep.stats.changed.len(), 1);
    let ev = &rep.stats.changed[0];
    assert_eq!(ev.change, Change::New);
    assert_eq!(ev.dedupe_key, "cc:msg_D:req_D");
    assert_eq!(ev.session_id, SID);
    assert_eq!(ev.project.as_deref(), Some("/home/demo/app"));
    assert!(close(ev.cost_usd.unwrap(), 0.000108), "{:?}", ev.cost_usd);

    // 文件被改写成更短的内容：从头重读；已入库的请求不丢也不重复
    let text = fs::read_to_string(&main).unwrap();
    let head: String = text.split_inclusive('\n').take(3).collect();
    fs::write(&main, head).unwrap();
    let rep = env
        .collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    assert_eq!(rep.resets, 1);
    assert_eq!(rep.stats.new_events, 0);
    assert_eq!(env.store.totals(None).unwrap().requests, 5);
}

#[test]
fn forked_subagent_copy_stays_on_main_thread() {
    // 分叉的子代理会把父会话最后一条助手消息原样复制到自己日志的开头（带上自己的 agentId）
    let dir = TempDir::new("fork");
    fs::create_dir_all(dir.join("projects")).unwrap();
    let root = dir.join("projects").canonicalize().unwrap();
    let sid = "11111111-2222-3333-4444-555555555555";
    let main = root.join("-p").join(format!("{sid}.jsonl"));
    let sub = root
        .join("-p")
        .join(sid)
        .join("subagents")
        .join("agent-f1.jsonl");
    fs::create_dir_all(sub.parent().unwrap()).unwrap();
    let template = r#"{"type":"assistant","sessionId":"__SID__",__AGENT__"requestId":"req_X","timestamp":"2026-11-20T09:00:00.000Z","message":{"id":"msg_X","model":"claude-opus-5-5","usage":{"input_tokens":1,"output_tokens":1}}}"#;
    let line = |agent: &str| template.replace("__SID__", sid).replace("__AGENT__", agent);
    fs::write(&main, line("") + "\n").unwrap();
    fs::write(
        &sub,
        format!(
            "{{\"type\":\"fork-context-ref\",\"agentId\":\"f1\"}}\n{}\n",
            line(r#""agentId":"f1","#)
        ),
    )
    .unwrap();

    let mut store = Store::open(&dir.join("usage.db")).unwrap();
    let collector = collector_for(&root);
    let pricing = Pricing::builtin();

    // 先读到子代理文件（tail 时可能发生）：暂时记在子代理名下
    let rep = collector
        .scan(&mut store, &pricing, Some(&only(&sub)), true)
        .unwrap();
    assert_eq!(rep.stats.changed[0].subagent_id.as_deref(), Some("f1"));

    // 再读到主会话里的同一请求：改归主线程，不重复计数
    let rep = collector
        .scan(&mut store, &pricing, Some(&only(&main)), true)
        .unwrap();
    assert_eq!(rep.stats.updated_events, 1);
    assert_eq!(rep.stats.changed[0].subagent_id, None);
    assert_eq!(store.totals(None).unwrap().requests, 1);
}

/// Claude Code 偶尔先写费用快照、后写刚完成的请求：加上快照点之后的前 k 条正好各类 token 一致时对齐边界；
/// 对不上的（快照里有、日志里根本没有的请求）保持"日志少于自报"。
#[test]
fn reconcile_aligns_snapshot_written_before_its_last_request() {
    let mut env = setup("align");
    let dir = env.root.join("-home-demo-app");
    let assistant = |sid: &str, id: &str, ts: &str, input: u64, output: u64, cache_read: u64| {
        format!(
            r#"{{"type":"assistant","sessionId":"{sid}","cwd":"/home/demo/app","requestId":"req_{id}","timestamp":"{ts}","message":{{"id":"msg_{id}","model":"claude-opus-5-5","usage":{{"input_tokens":{input},"output_tokens":{output},"cache_read_input_tokens":{cache_read},"cache_creation_input_tokens":0}}}}}}"#
        )
    };
    let cost_state = |sid: &str, input: u64, output: u64, cache_read: u64| {
        format!(
            r#"{{"type":"cost-state","sessionId":"{sid}","totalCostUSD":0.01,"hasUnknownModelCost":false,"modelUsage":{{"claude-opus-5-5":{{"inputTokens":{input},"outputTokens":{output},"cacheReadInputTokens":{cache_read},"cacheCreationInputTokens":0,"thinkingTokens":0,"webSearchRequests":0,"costUSD":0.01}}}}}}"#
        )
    };

    // 会话 a：快照算了 X 和 Y，但 Y 写在快照之后；Z 才是真正在快照之后的请求
    let a = "aaaaaaaa-0000-4000-8000-000000000001";
    let lines_a = [
        assistant(a, "X", "2026-11-21T08:00:00.000Z", 3, 100, 1_000),
        cost_state(a, 3 + 4, 100 + 200, 1_000 + 2_000),
        assistant(a, "Y", "2026-11-21T08:00:10.000Z", 4, 200, 2_000),
        assistant(a, "Z", "2026-11-21T08:05:00.000Z", 5, 300, 3_000),
    ];
    // 会话 b：快照里多出来的请求从没写进日志，之后的请求 V 和它对不上
    let b = "bbbbbbbb-0000-4000-8000-000000000002";
    let lines_b = [
        assistant(b, "U", "2026-11-21T09:00:00.000Z", 3, 100, 1_000),
        cost_state(b, 3 + 6, 100 + 50, 1_000 + 9_000),
        assistant(b, "V", "2026-11-21T09:00:10.000Z", 1, 400, 500),
    ];
    for (sid, lines) in [(a, &lines_a[..]), (b, &lines_b[..])] {
        fs::write(dir.join(format!("{sid}.jsonl")), lines.join("\n") + "\n").unwrap();
    }
    env.collector
        .scan(&mut env.store, &env.pricing, None, false)
        .unwrap();
    let r = reconcile::run(&env.store, &env.pricing).unwrap();

    let sa = r.sessions.iter().find(|s| s.session_id == a).unwrap();
    assert_eq!(sa.models.len(), 1);
    let ma = &sa.models[0];
    assert_eq!(ma.status, Status::Exact);
    assert_eq!(ma.aligned, 1, "Y 写在快照之后，但已算在快照里");
    assert_eq!(ma.logged_requests, 2);
    assert_eq!(sa.requests_after, 1, "只剩 Z");

    let sb = r.sessions.iter().find(|s| s.session_id == b).unwrap();
    let mb = &sb.models[0];
    assert_eq!(mb.status, Status::LogLess, "差额没写进日志，V 补不上");
    assert_eq!((mb.aligned, mb.logged_requests), (0, 1));
    assert_eq!(sb.requests_after, 1);
    assert_eq!(r.aligned(), (1, 1), "示例会话本来就一致，不需要对齐");
}
