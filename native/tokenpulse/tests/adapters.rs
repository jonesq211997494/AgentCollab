//! Codex、Gemini CLI、OpenCode 适配器的集成测试：合成的数据目录 → 扫描 → 入库、计价、额度、标题。
//! 日志格式按各自的公开源码合成，没有真实日志核对过（界面上标"未核对"）。

mod common;

use common::TempDir;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use tokenpulse::adapters::codex::Codex;
use tokenpulse::adapters::gemini::Gemini;
use tokenpulse::adapters::opencode::OpenCode;
use tokenpulse::adapters::AgentAdapter;
use tokenpulse::collector::{Collector, ScanReport};
use tokenpulse::pipeline::pricing::Pricing;
use tokenpulse::store::sources::AgentSource;
use tokenpulse::store::Store;

const CODEX_SID: &str = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const GEMINI_SID: &str = "5b3c0d1e-0000-4000-8000-000000000001";
const HOUR: Duration = Duration::from_secs(3600);

fn ms(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .unwrap()
        .timestamp_millis()
}

fn write(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

/// 把修改时间拨到 `ago` 之前（刚写的整文件 JSON 下一轮会再读一次，测试里避开这个）
fn age(path: &Path, ago: Duration) {
    let f = fs::OpenOptions::new().write(true).open(path).unwrap();
    f.set_modified(SystemTime::now() - ago).unwrap();
}

/// Codex 的 token_count 行。`total` / `last`：[输入（含缓存）, 缓存命中, 输出（含推理）, 推理]
fn token_count(ts: &str, total: [u64; 4], last: [u64; 4], primary_pct: f64) -> String {
    let usage = |u: [u64; 4]| {
        format!(
            r#"{{"input_tokens":{},"cached_input_tokens":{},"output_tokens":{},"reasoning_output_tokens":{},"total_tokens":{}}}"#,
            u[0],
            u[1],
            u[2],
            u[3],
            u[0] + u[2]
        )
    };
    format!(
        r#"{{"timestamp":"{ts}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{},"last_token_usage":{},"model_context_window":272000}},"rate_limits":{{"primary":{{"used_percent":{primary_pct},"window_minutes":300,"resets_at":1764505800}},"secondary":{{"used_percent":3.0,"window_minutes":10080,"resets_in_seconds":3600}}}}}}}}"#,
        usage(total),
        usage(last)
    )
}

fn gemini_msg(id: &str, ts: &str, model: &str, t: [u64; 5]) -> String {
    // t：[input, output, cached, thoughts, tool]
    format!(
        r#"{{"id":"{id}","timestamp":"{ts}","type":"gemini","content":"（合成的回复）","model":"{model}","tokens":{{"input":{},"output":{},"cached":{},"thoughts":{},"tool":{},"total":0}}}}"#,
        t[0], t[1], t[2], t[3], t[4]
    )
}

struct Env {
    dir: PathBuf,
    store: Store,
    collector: Collector,
    pricing: Pricing,
    /// 放在最后：先关掉数据库，再删目录
    tmp: TempDir,
}

impl Env {
    fn new(name: &str) -> Self {
        let tmp = TempDir::new(&format!("adapters-{name}"));
        let dir = tmp.canonicalize().unwrap();
        Self {
            store: Store::open(&dir.join("usage.db")).unwrap(),
            collector: collector(&dir),
            pricing: Pricing::builtin(),
            dir,
            tmp,
        }
    }

    /// 关掉数据库和采集器，交回目录和管着它的 `TempDir`：之后要直接打开这个库时用，
    /// `TempDir` 留着，目录就还在
    fn close(self) -> (PathBuf, TempDir) {
        (self.dir, self.tmp)
    }

    fn scan(&mut self) -> ScanReport {
        let rep = self
            .collector
            .scan(&mut self.store, &self.pricing, None, false)
            .unwrap();
        assert!(rep.errors.is_empty(), "读取出错：{:?}", rep.errors);
        rep
    }

    fn conn(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.store.path()).unwrap()
    }

    /// 每种 agent 的 (请求数, 费用合计)
    fn per_agent(&self) -> Vec<(String, i64, f64)> {
        let conn = self.conn();
        let mut stmt = conn
            .prepare(
                "SELECT agent, COUNT(*), COALESCE(SUM(cost_usd), 0) FROM usage_events \
                 GROUP BY agent ORDER BY agent",
            )
            .unwrap();
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        rows.map(Result::unwrap).collect()
    }

    /// 某个请求的 (会话, 子代理, 项目, 模型, 输入, 输出, 推理, 缓存读, 缓存写)
    #[allow(clippy::type_complexity)]
    fn event(&self, key: &str) -> (String, Option<String>, Option<String>, String, [i64; 5]) {
        self.conn()
            .query_row(
                "SELECT session_id, subagent_id, project, model, input_tokens, output_tokens, \
                 reasoning_tokens, cache_read_tokens, cache_write_5m FROM usage_events \
                 WHERE dedupe_key = ?1",
                [key],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        [r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?],
                    ))
                },
            )
            .unwrap()
    }
}

fn collector(dir: &Path) -> Collector {
    let storage = dir.join("opencode/storage");
    let adapters: Vec<Box<dyn AgentAdapter>> = vec![
        Box::new(Codex::new(vec![dir.join("codex/sessions")])),
        Box::new(Gemini::new(vec![dir.join("gemini/tmp")])),
        Box::new(OpenCode::new(vec![
            storage.join("message"),
            storage.join("session"),
        ])),
    ];
    for p in [
        dir.join("codex/sessions"),
        dir.join("gemini/tmp"),
        storage.join("message"),
        storage.join("session"),
        storage.join("part"),
    ] {
        fs::create_dir_all(p).unwrap();
    }
    Collector::new(adapters)
}

/// 三种 agent 的合成数据目录。返回 Codex 日志和 OpenCode 助手消息的路径（后面的测试要改写它们）
fn seed(dir: &Path) -> (PathBuf, PathBuf) {
    // Codex：会话信息、模型、两次用量（中间夹一行累计值没变的，只更新额度）
    let codex = dir.join(format!(
        "codex/sessions/2025/11/30/rollout-2025-11-30T10-00-00-{CODEX_SID}.jsonl"
    ));
    let lines = [
        format!(
            r#"{{"timestamp":"2025-11-30T10:00:00.000Z","type":"session_meta","payload":{{"id":"{CODEX_SID}","cwd":"/work/demo","instructions":"…"}}}}"#
        ),
        r#"{"timestamp":"2025-11-30T10:00:01.000Z","type":"turn_context","payload":{"cwd":"/work/demo","model":"gpt-5.1-codex","approval_policy":"on-request"}}"#.to_string(),
        r#"{"timestamp":"2025-11-30T10:00:02.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"（合成的提问）"}]}}"#.to_string(),
        token_count("2025-11-30T10:00:05.000Z", [1000, 400, 500, 7], [1000, 400, 500, 7], 12.5),
        token_count("2025-11-30T10:00:06.000Z", [1000, 400, 500, 7], [1000, 400, 500, 7], 12.5),
        token_count("2025-11-30T10:01:00.000Z", [3000, 1400, 800, 10], [2000, 1000, 300, 3], 13.0),
    ];
    write(&codex, &(lines.join("\n") + "\n"));
    // 不是 rollout 的文件不读
    write(&dir.join("codex/sessions/notes.jsonl"), "{}\n");

    // Gemini CLI：哈希命名的项目目录里一个主会话和它的子代理；另一个项目里一个旧版 JSON 会话
    let hashed = dir.join("gemini/tmp").join("ab".repeat(32));
    let main = [
        format!(
            r#"{{"sessionId":"{GEMINI_SID}","projectHash":"{}","startTime":"2025-11-30T10:00:00.000Z","kind":"main"}}"#,
            "ab".repeat(32)
        ),
        r#"{"id":"u1","timestamp":"2025-11-30T10:00:01.000Z","type":"user","content":"（合成的提问）"}"#
            .to_string(),
        gemini_msg(
            "m1",
            "2025-11-30T10:00:05.000Z",
            "gemini-2.5-pro",
            [1000, 200, 600, 50, 5],
        ),
        r#"{"$set":{"lastUpdated":"2025-11-30T10:00:05.000Z"}}"#.to_string(),
    ];
    write(
        &hashed.join("chats/session-2025-11-30T10-00-5b3c0d1e.jsonl"),
        &(main.join("\n") + "\n"),
    );
    let sub = [
        r#"{"sessionId":"child-9","kind":"subagent"}"#.to_string(),
        gemini_msg(
            "s1",
            "2025-11-30T10:00:03.000Z",
            "gemini-2.5-flash",
            [300, 40, 0, 0, 0],
        ),
    ];
    write(
        &hashed.join(format!("chats/{GEMINI_SID}/child-9.jsonl")),
        &(sub.join("\n") + "\n"),
    );
    let app = dir.join("gemini/tmp/my-app");
    write(&app.join(".project_root"), "/work/my-app\n");
    let legacy = app.join("chats/session-2025-06-01T08-00-old1.json");
    write(
        &legacy,
        &format!(
            r#"{{"sessionId":"old-1","projectHash":"x","messages":[{},{}]}}"#,
            gemini_msg(
                "m1",
                "2025-06-01T08:00:00Z",
                "gemini-2.5-flash",
                [100, 10, 0, 0, 0]
            ),
            r#"{"id":"u2","timestamp":"2025-06-01T08:01:00Z","type":"user","content":"（合成）"}"#
        ),
    );
    // 用户输入的记录：不是会话日志，不读
    write(
        &app.join("logs.json"),
        r#"[{"sessionId":"old-1","messageId":0,"type":"user","message":"（合成）"}]"#,
    );

    // OpenCode：一条用户消息、一条助手消息、会话信息；part 目录（对话内容）不在数据目录里
    let storage = dir.join("opencode/storage");
    write(
        &storage.join("message/ses_abc/msg_001.json"),
        r#"{"id":"msg_001","sessionID":"ses_abc","role":"user","time":{"created":1764496800000}}"#,
    );
    let assistant = storage.join("message/ses_abc/msg_002.json");
    write(
        &assistant,
        r#"{"id":"msg_002","sessionID":"ses_abc","role":"assistant","parentID":"msg_001","time":{"created":1764496805000,"completed":1764496809000},"modelID":"claude-sonnet-4-5","providerID":"anthropic","mode":"build","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0.01,"tokens":{"input":120,"output":300,"reasoning":40,"cache":{"read":5000,"write":800}}}"#,
    );
    write(
        &storage.join("session/proj1/ses_abc.json"),
        r#"{"id":"ses_abc","projectID":"proj1","directory":"/work/demo","title":"修复登录","version":"0.9.0","time":{"created":1764496800000,"updated":1764496900000}}"#,
    );
    write(
        &storage.join("part/msg_002/prt_1.json"),
        r#"{"id":"prt_1","type":"text","text":"（合成的回复）"}"#,
    );

    for p in [&legacy, &assistant] {
        age(p, HOUR);
    }
    age(&storage.join("message/ses_abc/msg_001.json"), HOUR);
    age(&storage.join("session/proj1/ses_abc.json"), HOUR);
    (codex, assistant)
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn three_agents_are_read_priced_and_counted() {
    let mut env = Env::new("all");
    seed(&env.dir);
    let rep = env.scan();
    // Codex 1 个、Gemini 3 个（主会话、子代理、旧版 JSON）、OpenCode 3 个；notes.jsonl、logs.json、part 不算
    assert_eq!((rep.files, rep.files_read), (7, 7));
    assert_eq!(rep.stats.new_events, 6);
    assert_eq!(rep.stats.new_missing_price, 0);
    // Codex 每行 token_count 都报两种额度：3 行 × 2
    assert_eq!(rep.stats.quota, 6);

    // 费用（每百万 token）：gpt-5.1 输入 1.25 / 缓存 0.125 / 输出 10；gemini-2.5-pro 1.25 / 0.125 / 10；
    // gemini-2.5-flash 0.30 / 输出 2.50；claude-sonnet-4-5 3 / 缓存读 0.30 / 缓存写 3.75 / 输出 15
    let got = env.per_agent();
    let want = [
        (
            "codex",
            2,
            (600.0 * 1.25
                + 400.0 * 0.125
                + 500.0 * 10.0
                + 1000.0 * 1.25
                + 1000.0 * 0.125
                + 300.0 * 10.0)
                / 1e6,
        ),
        (
            "gemini",
            3,
            (405.0 * 1.25
                + 600.0 * 0.125
                + 250.0 * 10.0
                + 300.0 * 0.30
                + 40.0 * 2.5
                + 100.0 * 0.30
                + 10.0 * 2.5)
                / 1e6,
        ),
        (
            "opencode",
            1,
            (120.0 * 3.0 + 340.0 * 15.0 + 5000.0 * 0.30 + 800.0 * 3.75) / 1e6,
        ),
    ];
    assert_eq!(got.len(), 3, "{got:?}");
    for ((agent, n, cost), (wa, wn, wc)) in got.iter().zip(want) {
        assert_eq!((agent.as_str(), *n), (wa, wn));
        assert!(close(*cost, wc), "{agent} 费用 {cost} ≠ {wc}");
    }

    // Codex：第二次请求的 token 取 last_token_usage；缓存命中从输入里扣掉
    let (sid, sub, project, model, t) = env.event(&format!("codex:{CODEX_SID}:3800:2300"));
    assert_eq!(
        (sid.as_str(), sub, project.as_deref()),
        (CODEX_SID, None, Some("/work/demo"))
    );
    assert_eq!(
        (model.as_str(), t),
        ("gpt-5.1-codex", [1000, 300, 3, 1000, 0])
    );

    // Gemini：会话 ID 取会话信息行；哈希目录没有项目名；子代理归到父会话；旧版 JSON 读 .project_root
    let (sid, sub, project, model, t) = env.event(&format!("gemini:{GEMINI_SID}:m1"));
    assert_eq!((sid.as_str(), sub, project), (GEMINI_SID, None, None));
    assert_eq!(
        (model.as_str(), t),
        ("gemini-2.5-pro", [405, 250, 50, 600, 0])
    );
    let (sid, sub, _, _, _) = env.event(&format!("gemini:{GEMINI_SID}:s1"));
    assert_eq!(
        (sid.as_str(), sub.as_deref()),
        (GEMINI_SID, Some("child-9"))
    );
    let (sid, _, project, _, t) = env.event("gemini:old-1:m1");
    assert_eq!(
        (sid.as_str(), project.as_deref(), t),
        ("old-1", Some("/work/my-app"), [100, 10, 0, 0, 0])
    );

    // OpenCode：推理计入输出；缓存写按 5 分钟缓存计
    let (sid, _, project, model, t) = env.event("opencode:msg_002");
    assert_eq!(
        (sid.as_str(), project.as_deref()),
        ("ses_abc", Some("/work/demo"))
    );
    assert_eq!(
        (model.as_str(), t),
        ("claude-sonnet-4-5", [120, 340, 40, 5000, 800])
    );
    let titles = env.store.session_titles().unwrap();
    assert_eq!(titles.get("ses_abc").map(String::as_str), Some("修复登录"));

    // Codex 报告的额度：每种取最新一条，百分比换成 0–1
    let q = env.store.official_quotas(0).unwrap();
    type Row<'a> = (&'a str, &'a str, i64, f64, Option<i64>, Option<i64>);
    let got: Vec<Row> = q
        .iter()
        .map(|o| {
            (
                o.agent.as_str(),
                o.limit.as_str(),
                o.ts,
                o.used_pct,
                o.resets_at,
                o.window_min,
            )
        })
        .collect();
    let t3 = ms("2025-11-30T10:01:00Z");
    assert_eq!(
        got,
        vec![
            (
                "codex",
                "five_hour",
                t3,
                0.13,
                Some(1_764_505_800_000),
                Some(300)
            ),
            (
                "codex",
                "seven_day",
                t3,
                0.03,
                Some(t3 + 3_600_000),
                Some(10_080)
            ),
        ]
    );

    // 数据源页的统计
    let agents: Vec<AgentSource> = env
        .collector
        .adapters()
        .into_iter()
        .map(|(id, info, roots)| AgentSource::new(id, info, &roots))
        .collect();
    let s = env.store.sources(agents, "test").unwrap();
    let stat: Vec<(&str, bool, usize, i64, i64)> = s
        .agents
        .iter()
        .map(|a| (a.id, a.verified, a.roots.len(), a.files, a.events))
        .collect();
    assert_eq!(
        stat,
        vec![
            ("codex", false, 1, 1, 2),
            ("gemini", false, 1, 3, 3),
            ("opencode", false, 2, 3, 1),
        ]
    );
}

#[test]
fn appends_and_in_place_rewrites_are_picked_up() {
    let mut env = Env::new("rewrite");
    let (codex, assistant) = seed(&env.dir);
    env.scan();

    // 没有变化：一个文件都不读
    let rep = env.scan();
    assert_eq!((rep.files, rep.files_read), (7, 0));

    // Codex 追加一次请求：接着上次的位置读，累计值和上次不同才算新请求
    let mut text = fs::read_to_string(&codex).unwrap();
    text.push_str(&token_count(
        "2025-11-30T10:02:00.000Z",
        [3500, 1400, 900, 10],
        [500, 0, 100, 0],
        14.0,
    ));
    text.push('\n');
    fs::write(&codex, text).unwrap();
    let rep = env.scan();
    assert_eq!((rep.files_read, rep.resets, rep.lines), (1, 0, 1));
    assert_eq!((rep.stats.new_events, rep.stats.quota), (1, 2));
    let (_, _, _, model, t) = env.event(&format!("codex:{CODEX_SID}:4400:600"));
    assert_eq!((model.as_str(), t), ("gpt-5.1-codex", [500, 100, 0, 0, 0]));

    // OpenCode 原地改写助手消息，大小不变（300 → 900），只有修改时间变了
    let before = fs::metadata(&assistant).unwrap().len();
    let text = fs::read_to_string(&assistant)
        .unwrap()
        .replace(r#""output":300"#, r#""output":900"#);
    fs::write(&assistant, text).unwrap();
    assert_eq!(fs::metadata(&assistant).unwrap().len(), before);
    age(&assistant, HOUR / 2);
    let rep = env.scan();
    assert_eq!(
        (
            rep.files_read,
            rep.stats.new_events,
            rep.stats.updated_events
        ),
        (1, 0, 1)
    );
    let (_, _, _, _, t) = env.event("opencode:msg_002");
    assert_eq!(t, [120, 940, 40, 5000, 800]);

    // 刚写完（修改时间就在眼前）的整文件 JSON 下一轮再读一次，防止同一时刻又被改写
    let fresh = env
        .dir
        .join("opencode/storage/message/ses_abc/msg_003.json");
    write(
        &fresh,
        r#"{"id":"msg_003","sessionID":"ses_abc","role":"assistant","time":{"created":1764496900000},"modelID":"claude-sonnet-4-5","tokens":{"input":10,"output":20,"reasoning":0,"cache":{"read":0,"write":0}}}"#,
    );
    let rep = env.scan();
    assert_eq!((rep.files_read, rep.stats.new_events), (1, 1));
    let rep = env.scan();
    assert_eq!((rep.files_read, rep.stats.new_events), (1, 0));
    // 修改时间过去一阵之后照常：读一次记下修改时间，之后不再读
    age(&fresh, HOUR);
    let rep = env.scan();
    assert_eq!(rep.files_read, 1);
    let rep = env.scan();
    assert_eq!(rep.files_read, 0);
}

#[test]
fn version_2_databases_get_the_mtime_column() {
    // 版本 2 的读取进度没有修改时间：补列后保留进度，下一轮只看一眼、记下修改时间，不重读内容
    let mut env = Env::new("v2");
    let (codex, _) = seed(&env.dir);
    env.scan();
    let path = env.store.path().to_path_buf();
    let (dir, _tmp) = env.close();

    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "ALTER TABLE file_cursors DROP COLUMN mtime;
         UPDATE meta SET value = '2' WHERE key = 'schema_version';",
    )
    .unwrap();
    let cursors: i64 = conn
        .query_row("SELECT COUNT(*) FROM file_cursors", [], |r| r.get(0))
        .unwrap();
    drop(conn);
    assert_eq!(cursors, 7);

    let mut store = Store::open(&path).unwrap();
    let collector = collector(&dir);
    let pricing = Pricing::builtin();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let (n, zero): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), SUM(mtime = 0) FROM file_cursors",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((n, zero), (7, 7));
    let version: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(version, "4");

    // 每个文件都要看一眼（修改时间对不上），但 JSONL 从断点接着读，没有新内容
    let rep = collector.scan(&mut store, &pricing, None, false).unwrap();
    assert!(rep.errors.is_empty(), "{:?}", rep.errors);
    assert_eq!((rep.files_read, rep.resets), (7, 0));
    assert_eq!((rep.stats.new_events, rep.stats.updated_events), (0, 0));
    let codex_mtime: i64 = {
        let key = codex.to_string_lossy().into_owned();
        conn.query_row(
            "SELECT mtime FROM file_cursors WHERE path = ?1",
            [key],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert!(codex_mtime > 0, "修改时间应当记下来了");
    let rep = collector.scan(&mut store, &pricing, None, false).unwrap();
    assert_eq!(rep.files_read, 0);
}
