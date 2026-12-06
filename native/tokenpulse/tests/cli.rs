//! 命令行端到端测试：`tokenpulse tail --json` 收到新请求的延迟（M0 验收：< 1 秒），
//! 以及输出管道被提前关掉时的行为。

mod common;

use common::TempDir;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// 要测的命令行程序。HOME 和各 agent 的目录都指到临时目录 `dir`：
/// `--root` 只管 Claude Code，其他 agent 会按 HOME 去找，不隔离就会读到本机真实的日志。
fn tokenpulse(dir: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_tokenpulse"));
    cmd.env("HOME", dir)
        .env("XDG_DATA_HOME", dir.join("data"))
        .env("XDG_CONFIG_HOME", dir.join("config"))
        .env_remove("CLAUDE_CONFIG_DIR")
        .env_remove("CODEX_HOME")
        .env_remove("GEMINI_DIR")
        .env_remove("TOKENPULSE_DB");
    cmd
}

#[test]
fn tail_prints_new_requests_within_a_second() {
    let dir = TempDir::new("tail");
    let project = dir.join("projects").join("-p");
    std::fs::create_dir_all(&project).unwrap();
    let file = project.join("s1.jsonl");
    std::fs::write(&file, "").unwrap();

    let mut child = tokenpulse(&dir)
        .arg("--db")
        .arg(dir.join("usage.db"))
        .arg("--root")
        .arg(dir.join("projects"))
        .args(["tail", "--json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    // 说明文字在 stderr；看到"Ctrl-C"那行说明监听已经生效
    let stderr = child.stderr.take().unwrap();
    let (ready_tx, ready_rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if line.contains("Ctrl-C") {
                let _ = ready_tx.send(());
            }
        }
    });
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = tx.send((Instant::now(), line));
        }
    });
    let started = ready_rx.recv_timeout(Duration::from_secs(10));
    if started.is_err() {
        let _ = child.kill();
        panic!("tail 没有在 10 秒内启动");
    }

    let mut latencies = Vec::new();
    for i in 0..5 {
        let line = format!(
            r#"{{"type":"assistant","sessionId":"s1","requestId":"r{i}","timestamp":"2026-11-20T09:00:0{i}.000Z","message":{{"id":"m{i}","model":"claude-opus-5-5","usage":{{"input_tokens":1,"output_tokens":{i}}}}}}}"#
        );
        let t0 = Instant::now();
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap();
        writeln!(f, "{line}").unwrap();
        drop(f);
        let got = rx.recv_timeout(Duration::from_secs(3));
        let Ok((t1, out)) = got else {
            let _ = child.kill();
            panic!("第 {i} 条请求 3 秒内没有输出");
        };
        assert!(out.contains(&format!("\"key\":\"cc:m{i}:r{i}\"")), "{out}");
        latencies.push(t1 - t0);
        std::thread::sleep(Duration::from_millis(200));
    }
    let _ = child.kill();
    let _ = child.wait();

    let worst = latencies.iter().max().copied().unwrap();
    eprintln!("tail 延迟：{latencies:?}，最大 {worst:?}");
    assert!(worst < Duration::from_secs(1), "{worst:?}");
}

/// `tokenpulse scan | head -1` 这类用法：读端先关掉时应该像普通命令行工具一样退出，不能 panic。
#[test]
fn closed_stdout_pipe_exits_quietly() {
    let dir = TempDir::new("pipe");
    let fixtures =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-code/projects");

    let mut child = tokenpulse(&dir)
        .arg("--db")
        .arg(dir.join("usage.db"))
        .arg("--root")
        .arg(&fixtures)
        .arg("scan")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // 进程还在启动时就关掉读端，它第一次往 stdout 写就会碰到断开的管道
    drop(child.stdout.take());
    let out = child.wait_with_output().unwrap();

    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!stderr.contains("panicked"), "{stderr}");
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        const SIGPIPE: i32 = 13;
        assert!(
            out.status.success() || out.status.signal() == Some(SIGPIPE),
            "{:?} {stderr}",
            out.status
        );
    }
}

/// `tokenpulse export`：三种内容、两种格式、日期范围；CSV 带 BOM，公式样的文字被转义。
#[test]
fn export_writes_csv_and_json() {
    let dir = TempDir::new("export");
    let project = dir.join("projects").join("-p");
    std::fs::create_dir_all(&project).unwrap();
    // 时间取 UTC 中午：大多数时区里都还是同一天
    let line = |sid: &str, cwd: &str, i: u32, day: u32, model: &str| {
        format!(
            r#"{{"type":"assistant","sessionId":"{sid}","cwd":"{cwd}","requestId":"r{i}","timestamp":"2026-11-{day}T12:00:0{i}.000Z","message":{{"id":"m{i}","model":"{model}","usage":{{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":100}}}}}}"#
        )
    };
    let s1 = [
        line("s1", "/home/demo/app", 1, 20, "claude-opus-5-5"),
        line("s1", "/home/demo/app", 2, 20, "claude-opus-5-5"),
        line("s1", "/home/demo/app", 3, 21, "claude-opus-5-5"),
    ]
    .join("\n");
    let s2 = line("s2", "=cmd|calc", 4, 21, "made-up-model");
    std::fs::write(project.join("s1.jsonl"), s1 + "\n").unwrap();
    std::fs::write(project.join("s2.jsonl"), s2 + "\n").unwrap();

    let run = |args: &[&str]| {
        let out = tokenpulse(&dir)
            .arg("--db")
            .arg(dir.join("usage.db"))
            .arg("--root")
            .arg(dir.join("projects"))
            .arg("export")
            .args(args)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        assert!(out.status.success(), "{args:?}: {stderr}");
        (String::from_utf8(out.stdout).unwrap(), stderr)
    };

    // 每次请求，JSON：列按表头顺序，价格缺失是 null
    let (json, _) = run(&["--kind", "requests", "--format", "json"]);
    let rows: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
    assert_eq!(rows.len(), 4);
    assert!(json.trim_start().starts_with("[\n{\"time\":"), "{json}");
    assert_eq!(rows[0]["session_id"], "s1");
    assert_eq!(rows[0]["total_tokens"], 130);
    assert!(rows[0]["cost_usd"].as_f64().unwrap() > 0.0);
    assert_eq!(rows[3]["model"], "made-up-model");
    assert!(rows[3]["cost_usd"].is_null());
    assert_eq!(rows[3]["project"], "=cmd|calc");

    // 按天汇总写文件：BOM、CRLF，两天三组（第二天有两个模型）
    let file = dir.join("daily.csv");
    let (stdout, stderr) = run(&["--kind", "daily", "-o", file.to_str().unwrap()]);
    assert!(stdout.is_empty());
    assert!(stderr.contains("已导出 3 行"), "{stderr}");
    let csv = std::fs::read_to_string(&file).unwrap();
    let csv = csv.strip_prefix('\u{feff}').expect("写文件时带 BOM");
    let lines: Vec<&str> = csv.split("\r\n").filter(|l| !l.is_empty()).collect();
    assert_eq!(lines.len(), 4, "{csv}");
    assert!(lines[0].starts_with("date,agent,model,requests,sessions,input_tokens,"));
    assert!(lines[0].ends_with(",cost_usd,unpriced_requests"));
    assert!(lines[1].starts_with("2026-11-20,claude-code,claude-opus-5-5,2,1,20,40,"));
    assert!(
        lines[3].ends_with(",0,1"),
        "价格缺失的请求单独计数：{}",
        lines[3]
    );

    // 按会话，只要 21 号：两个会话；项目名像公式的加了 '
    let (csv, _) = run(&[
        "--kind",
        "sessions",
        "--from",
        "2026-11-21",
        "--to",
        "2026-11-21",
    ]);
    assert!(!csv.starts_with('\u{feff}'), "输出到管道时不带 BOM");
    let lines: Vec<&str> = csv.split("\r\n").filter(|l| !l.is_empty()).collect();
    assert_eq!(lines.len(), 3, "{csv}");
    assert!(
        lines[1].starts_with("s1,claude-code,/home/demo/app,"),
        "{}",
        lines[1]
    );
    assert!(
        lines[2].starts_with("s2,claude-code,'=cmd|calc,"),
        "{}",
        lines[2]
    );

    // 日期写错
    let out = tokenpulse(&dir)
        .arg("--db")
        .arg(dir.join("usage.db"))
        .args(["export", "--from", "11/21"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("YYYY-MM-DD"));
}

#[test]
fn manual_prices_reprice_stored_requests() {
    let dir = TempDir::new("prices");
    let project = dir.join("projects").join("-p");
    std::fs::create_dir_all(&project).unwrap();
    let line = |i: u32, model: &str| {
        format!(
            r#"{{"type":"assistant","sessionId":"s1","cwd":"/home/demo/app","requestId":"r{i}","timestamp":"2026-11-20T12:00:0{i}.000Z","message":{{"id":"m{i}","model":"{model}","usage":{{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":100}}}}}}"#
        )
    };
    let log = [line(1, "claude-opus-5-5"), line(2, "Made-Up-Model")].join("\n") + "\n";
    std::fs::write(project.join("s1.jsonl"), log).unwrap();

    let run = |args: &[&str]| {
        let out = tokenpulse(&dir)
            .arg("--db")
            .arg(dir.join("usage.db"))
            .arg("--root")
            .arg(dir.join("projects"))
            .args(args)
            .output()
            .unwrap();
        (
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).to_string(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        )
    };
    let costs = || {
        let (ok, json, err) = run(&["export", "--kind", "requests", "--format", "json"]);
        assert!(ok, "{err}");
        let rows: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        (rows[0]["cost_usd"].as_f64(), rows[1]["cost_usd"].as_f64())
    };
    let close = |a: Option<f64>, b: f64| a.is_some_and(|a| (a - b).abs() < 1e-12);

    // 先入库：不认识的模型价格缺失，排在最前面
    let (ok, out, err) = run(&["prices"]);
    assert!(ok, "{err}");
    let first = out.lines().nth(1).unwrap_or_default().trim_start();
    assert!(
        first.starts_with("made-up-model") && first.contains("缺失"),
        "{out}"
    );
    let (opus0, made0) = costs();
    assert!(opus0.is_some_and(|c| c > 0.0));
    assert_eq!(made0, None);

    // 设手动价格：两条都重算（别名、大小写按价格表的规则统一）；不写的缓存价按输入价算
    let (ok, out, err) = run(&[
        "prices",
        "--set",
        "made-up-model=1,2",
        "--set",
        "claude-opus-5-5=1,2,0.5",
    ]);
    assert!(ok, "{err}");
    assert!(
        out.contains("已保存 2 项手动价格，重新计算了 2 次请求的费用"),
        "{out}"
    );
    assert!(out.contains("+ 2 项手动价格"), "{out}");
    let (opus1, made1) = costs();
    assert!(close(made1, (10.0 + 40.0 + 100.0) / 1e6), "{made1:?}");
    assert!(close(opus1, (10.0 + 40.0 + 50.0) / 1e6), "{opus1:?}");

    // 删掉 opus 的手动价格：恢复内置价格
    let (ok, out, err) = run(&["prices", "--unset", "Claude-Opus-5-5"]);
    assert!(ok, "{err}");
    assert!(out.contains("重新计算了 1 次请求的费用"), "{out}");
    let (opus2, made2) = costs();
    assert_eq!(opus2, opus0);
    assert_eq!(made2, made1);

    // 换一个价格表：口径变了，自动按新表重算；换回来再算回去
    let mut table: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/pricing/models.json"))
            .unwrap(),
    )
    .unwrap();
    table["version"] = "test-table".into();
    table["models"]["claude-opus-5-5"]["output"] = 1000.0.into();
    let custom = dir.join("custom.json");
    std::fs::write(&custom, table.to_string()).unwrap();
    let (ok, json, err) = run(&[
        "--pricing",
        custom.to_str().unwrap(),
        "export",
        "--kind",
        "requests",
        "--format",
        "json",
    ]);
    assert!(ok, "{err}");
    assert!(err.contains("计价口径变了"), "{err}");
    let rows: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
    assert!(rows[0]["cost_usd"].as_f64().unwrap() > opus0.unwrap());
    let (_, _, err) = run(&["prices"]);
    assert!(err.contains("计价口径变了"), "{err}");
    assert_eq!(costs().0, opus0);

    // 写错的参数
    let (ok, _, err) = run(&["prices", "--set", "x=1"]);
    assert!(!ok && err.contains("手动价格要写成"), "{err}");
    let (ok, _, err) = run(&["prices", "--set", "x=1,-2"]);
    assert!(!ok && err.contains("单价要在"), "{err}");
}
