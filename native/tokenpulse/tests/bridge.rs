//! 桥接模式（`tokenpulse bridge`）的端到端测试：AgentCollab 怎么用它，这里就怎么测。
//! 标准输出上只能有协议（一行一个 JSON），关掉标准输入后要自己收尾退出。

mod common;

use common::TempDir;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

struct Bridge {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    seq: u64,
    /// 收到了但还没被 `wait` 认领的输出（事件和应答的先后不固定）
    seen: Vec<Value>,
}

impl Bridge {
    /// 拉起桥接进程。HOME 和各 agent 的目录都指到临时目录，只读 tests/fixtures 里的示例日志
    fn start(dir: &Path) -> Bridge {
        let fixtures =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-code/projects");
        let mut child = Command::new(env!("CARGO_BIN_EXE_tokenpulse"))
            .env("HOME", dir)
            .env("XDG_DATA_HOME", dir.join("data"))
            .env("XDG_CONFIG_HOME", dir.join("config"))
            .env_remove("CLAUDE_CONFIG_DIR")
            .env_remove("CODEX_HOME")
            .env_remove("GEMINI_DIR")
            .env_remove("TOKENPULSE_DB")
            .arg("bridge")
            .arg("--db")
            .arg(dir.join("usage.db"))
            .arg("--root")
            .arg(&fixtures)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let v: Value = serde_json::from_str(&line)
                    .unwrap_or_else(|e| panic!("标准输出上不是 JSON（{e}）：{line}"));
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        let stdin = child.stdin.take();
        Bridge {
            child,
            stdin,
            rx,
            seq: 0,
            seen: Vec::new(),
        }
    }

    /// 等一条满足条件的输出（先看已经收到的）
    fn wait(&mut self, what: &str, mut f: impl FnMut(&Value) -> bool) -> Value {
        if let Some(i) = self.seen.iter().position(&mut f) {
            return self.seen.remove(i);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let v = self
                .rx
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("等不到{what}，收到过：{:?}", self.seen));
            if f(&v) {
                return v;
            }
            self.seen.push(v);
        }
    }

    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String> {
        self.seq += 1;
        let id = self.seq;
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{}", json!({ "id": id, "cmd": cmd, "args": args })).unwrap();
        stdin.flush().unwrap();
        let v = self.wait(&format!(" {cmd} 的应答"), |v| v["id"] == id);
        match v.get("err") {
            Some(e) => Err(e.as_str().unwrap().to_string()),
            None => Ok(v["ok"].clone()),
        }
    }
}

#[test]
fn bridge_answers_ui_commands_and_exits_when_stdin_closes() {
    let dir = TempDir::new("bridge");
    let mut b = Bridge::start(&dir);

    // 第一条输出是采集状态；导入完成后推一条空的 usage，表示"数据整体变了"
    let first = b.wait("第一条输出", |_| true);
    assert_eq!(first["event"], "tp://status", "{first}");
    b.wait("导入完成", |v| {
        v["event"] == "tp://status" && v["payload"]["phase"] == "ready"
    });
    b.wait("全量刷新", |v| {
        v["event"] == "tp://usage" && v["payload"] == json!([])
    });

    let ov = b.call("overview", json!({})).unwrap();
    assert!(ov["firstTs"].is_i64(), "示例日志应该已经入库：{ov}");
    let sessions = b.call("sessions", json!({ "since": null })).unwrap();
    let id = sessions[0]["sessionId"].as_str().unwrap().to_string();
    let detail = b.call("session_detail", json!({ "sessionId": id })).unwrap();
    assert_eq!(detail["sessionId"], json!(id));

    // 改设置：返回实际保存的值，托盘内容跟着换货币
    let mut s = b.call("get_settings", json!({})).unwrap();
    s["currency"] = json!("CNY");
    let saved = b.call("save_settings", json!({ "settings": s })).unwrap();
    assert_eq!(saved["currency"], "CNY");
    b.wait("换成人民币的托盘内容", |v| {
        v["event"] == "host://tray"
            && v["payload"]["today"]
                .as_str()
                .is_some_and(|t| t.contains('¥'))
    });

    // 暂停采集：状态和托盘都能看到
    let st = b.call("set_paused", json!({ "paused": true })).unwrap();
    assert_eq!(st["paused"], true);
    b.wait("暂停后的托盘内容", |v| {
        v["event"] == "host://tray" && v["payload"]["paused"] == true
    });

    // 出错的请求有明确的原因，不影响后面的请求
    assert!(b.call("nope", json!({})).unwrap_err().contains("未知的命令"));
    assert!(b
        .call("session_detail", json!({}))
        .unwrap_err()
        .contains("sessionId"));
    assert!(b.call("analytics", json!({ "since": null })).is_ok());

    // 宿主转来的 Claude Code 额度读数（它的日志里没有每周额度）：记下后 official_quotas 里能看到
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let week = json!({ "agent": "claude-code", "limit": "seven_day", "usedPct": 34.0,
        "resetsAt": now + 86_400_000, "windowMin": 10_080, "ts": now });
    b.call("record_quota", week.clone()).unwrap();
    b.call("record_quota", week).unwrap(); // 重复的读数忽略
    let q = b.call("official_quotas", json!({})).unwrap();
    let rows: Vec<&Value> = q
        .as_array()
        .unwrap()
        .iter()
        .filter(|o| o["agent"] == "claude-code" && o["limit"] == "seven_day")
        .collect();
    assert_eq!(rows.len(), 1);
    assert!((rows[0]["usedPct"].as_f64().unwrap() - 0.34).abs() < 1e-9);
    assert_eq!(rows[0]["windowMin"], 10_080);
    // 只收 Claude Code 的、认识的额度、0–100 的比例
    let bad = |agent: &str, limit: &str, pct: f64| {
        json!({ "agent": agent, "limit": limit, "usedPct": pct, "ts": now })
    };
    assert!(b.call("record_quota", bad("codex", "seven_day", 1.0)).is_err());
    assert!(b.call("record_quota", bad("claude-code", "overage", 1.0)).is_err());
    assert!(b.call("record_quota", bad("claude-code", "seven_day", 120.0)).is_err());

    // 导出到宿主选好的路径
    let name = b
        .call("export_name", json!({ "kind": "daily", "format": "csv" }))
        .unwrap();
    assert!(name.as_str().unwrap().ends_with(".csv"), "{name}");
    let out = dir.join("export.csv");
    let done = b
        .call(
            "export_to",
            json!({ "kind": "daily", "format": "csv", "since": null, "path": out }),
        )
        .unwrap();
    assert!(done["rows"].as_u64().unwrap() > 0, "{done}");
    assert!(out.is_file());

    // 关掉标准输入：自己收尾退出
    drop(b.stdin.take());
    let start = Instant::now();
    loop {
        if let Some(st) = b.child.try_wait().unwrap() {
            assert!(st.success(), "退出状态：{st}");
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "关掉标准输入后没有退出"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
