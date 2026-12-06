//! M3 集成测试：日志、OTLP、代理三个来源按请求 ID 去重（以日志为准），旧数据库补请求 ID。
//! 数据都是现场合成的。

mod common;

use common::TempDir;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

use chrono::{DateTime, SecondsFormat};

use tokenpulse::adapters::claude_code::ClaudeCode;
use tokenpulse::adapters::{AgentAdapter, RawUsage, Record, Tokens};
use tokenpulse::collector::Collector;
use tokenpulse::pipeline::pricing::Pricing;
use tokenpulse::store::Store;
use tokenpulse::util::now_ms;

const SID: &str = "7a1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

fn tmpdir(name: &str) -> TempDir {
    TempDir::new(&format!("m3-{name}"))
}

fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Claude Code 日志里的一次请求
fn log_line(n: u32, ts: i64, output: u64) -> String {
    format!(
        r#"{{"type":"assistant","sessionId":"{SID}","requestId":"req_{n}","timestamp":"{}","cwd":"/w/demo","message":{{"id":"msg_{n}","model":"claude-sonnet-4-5","usage":{{"input_tokens":10,"output_tokens":{output}}}}}}}"#,
        iso(ts)
    )
}

/// OTLP / 代理报告的同一次请求（token 数和日志略有出入也没关系，以日志为准）
fn external(key: &str, n: u32, ts: i64, output: u64) -> Record {
    Record::Usage(RawUsage {
        agent: "claude-code",
        dedupe_key: key.to_string(),
        ts,
        session_id: SID.to_string(),
        subagent_id: None,
        project: None,
        model: "claude-sonnet-4-5".into(),
        speed: None,
        service_tier: None,
        inference_geo: None,
        tokens: Tokens {
            input: 10,
            output,
            ..Tokens::default()
        },
        request_id: Some(format!("req_{n}")),
    })
}

struct Env {
    file: PathBuf,
    store: Store,
    collector: Collector,
    pricing: Pricing,
    /// 放在最后：先关掉数据库，再删目录
    _dir: TempDir,
}

impl Env {
    fn new(name: &str) -> Self {
        let dir = tmpdir(name);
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
            _dir: dir,
        }
    }

    fn append(&mut self, line: &str) -> tokenpulse::store::ApplyStats {
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&self.file)
            .unwrap();
        writeln!(f, "{line}").unwrap();
        self.collector
            .scan(&mut self.store, &self.pricing, None, false)
            .unwrap()
            .stats
    }

    fn requests(&self) -> i64 {
        self.store.totals(None).unwrap().requests
    }

    fn keys(&self) -> Vec<String> {
        let mut k: Vec<String> = self
            .store
            .events_since(None, 100)
            .unwrap()
            .into_iter()
            .map(|e| e.key)
            .collect();
        k.sort();
        k
    }
}

#[test]
fn the_log_wins_whichever_arrives_first() {
    let mut env = Env::new("dedupe");
    let t = now_ms() - 3_600_000;

    // OTLP 先到，日志后到：补的那条换成日志的
    let st = env
        .store
        .apply_external(
            "otel",
            &[external("cc-otel:req_1", 1, t, 80)],
            &env.pricing,
            false,
        )
        .unwrap();
    assert_eq!(st.new_events, 1);
    assert_eq!(env.requests(), 1);
    let st = env.append(&log_line(1, t, 100));
    assert_eq!((st.new_events, st.superseded), (1, 1));
    assert_eq!(env.requests(), 1);
    assert_eq!(env.keys(), ["cc:msg_1:req_1"]);
    assert_eq!(env.store.totals(None).unwrap().tokens.output, 100);

    // 日志先到，OTLP 后到：不再记
    env.append(&log_line(2, t + 1000, 50));
    let st = env
        .store
        .apply_external(
            "otel",
            &[external("cc-otel:req_2", 2, t + 1000, 50)],
            &env.pricing,
            false,
        )
        .unwrap();
    assert_eq!((st.new_events, st.merged), (0, 1));
    assert_eq!(env.requests(), 2);

    // 代理和 OTLP 都报了同一个请求：先到的算，后到的合并；日志来了再换成日志的
    let st = env
        .store
        .apply_external(
            "proxy",
            &[external("api:anthropic:msg_3", 3, t + 2000, 30)],
            &env.pricing,
            false,
        )
        .unwrap();
    assert_eq!(st.new_events, 1);
    let st = env
        .store
        .apply_external(
            "otel",
            &[external("cc-otel:req_3", 3, t + 2000, 30)],
            &env.pricing,
            false,
        )
        .unwrap();
    assert_eq!(st.merged, 1);
    assert_eq!(env.requests(), 3);
    let st = env.append(&log_line(3, t + 2000, 30));
    assert_eq!(st.superseded, 1);
    assert_eq!(
        env.keys(),
        ["cc:msg_1:req_1", "cc:msg_2:req_2", "cc:msg_3:req_3"]
    );

    // 日志里没有的请求（比如上下文压缩）：OTLP 补上的留着；重发不重复计数
    let extra = external("cc-otel:req_9", 9, t + 3000, 20);
    env.store
        .apply_external("otel", std::slice::from_ref(&extra), &env.pricing, false)
        .unwrap();
    let st = env
        .store
        .apply_external("otel", &[extra], &env.pricing, false)
        .unwrap();
    assert_eq!((st.new_events, st.merged, st.duplicate_lines), (0, 0, 1));
    assert_eq!(env.requests(), 4);
}

#[test]
fn version_3_databases_get_request_ids_from_their_keys() {
    let dir = tmpdir("migrate");
    let db = dir.join("usage.db");
    drop(Store::open(&db).unwrap());
    // 退回版本 3：去掉请求 ID 列，放几条旧数据
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch(
        "DROP INDEX idx_events_request;
         ALTER TABLE usage_events DROP COLUMN request_id;
         UPDATE meta SET value = '3' WHERE key = 'schema_version';
         INSERT INTO usage_events (dedupe_key, ts, agent, source, session_id, model, cost_source)
         VALUES ('cc:msg_a:req_a', 1, 'claude-code', 'log', 's', 'm', 'missing'),
                ('cc:msg_b:', 2, 'claude-code', 'log', 's', 'm', 'missing'),
                ('cx:s:5', 3, 'codex', 'log', 's', 'm', 'missing');",
    )
    .unwrap();
    drop(conn);
    drop(Store::open(&db).unwrap());
    let conn = rusqlite::Connection::open(&db).unwrap();
    let mut stmt = conn
        .prepare("SELECT dedupe_key, request_id FROM usage_events ORDER BY ts")
        .unwrap();
    let rows: Vec<(String, Option<String>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        [
            ("cc:msg_a:req_a".to_string(), Some("req_a".to_string())),
            ("cc:msg_b:".to_string(), None),
            ("cx:s:5".to_string(), None),
        ]
    );
    let version: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(version, "4");
}
