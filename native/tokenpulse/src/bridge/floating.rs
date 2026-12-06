//! 悬浮窗进程的启停和通信（悬浮窗本身见 `crate::float`）。
//!
//! - 按设置拉起 `tokenpulse float` 子进程；刷新托盘时把同一份数据排好版推给它
//! - 它报告的拖动位置、展开、不透明度存进设置；"打开用量监控"请宿主打开主窗口；"隐藏"关掉开关
//! - 它意外退出（比如没有图形环境）时记下原因显示在设置页，不自动重启，免得反复闪退

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};

use super::{emit, lock, refresh_tray, send_tray, update_settings, update_status, Shared, HOST_OPEN};
use crate::float::{Event, View};
use crate::store::settings::Settings;

/// 关掉标准输入后等它自己退出的时间，过了就杀掉
const STOP_GRACE: Duration = Duration::from_secs(2);

/// 正在运行的悬浮窗进程。丢掉它就会关上悬浮窗的标准输入，悬浮窗随即退出。
pub(super) struct FloatProc {
    /// 第几个悬浮窗进程：旧进程迟到的消息和退出通知不要算到新进程头上
    gen: u64,
    /// 交给写线程的内容。只排一条：悬浮窗卡住时丢掉新内容，不拖住采集线程
    tx: SyncSender<String>,
    child: Arc<Mutex<Child>>,
}

impl FloatProc {
    pub(super) fn send(&self, view: &View) {
        if let Ok(line) = serde_json::to_string(view) {
            let _ = self.tx.try_send(line);
        }
    }
}

impl Drop for FloatProc {
    fn drop(&mut self) {
        // `tx` 随后被丢掉 → 写线程结束 → 悬浮窗的标准输入关闭 → 它自己退出；没退的话过一会儿杀掉
        let child = Arc::clone(&self.child);
        let _ = std::thread::Builder::new()
            .name("float-stop".into())
            .spawn(move || {
                std::thread::sleep(STOP_GRACE);
                let mut c = lock(&child);
                if matches!(c.try_wait(), Ok(None)) {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            });
    }
}

/// 按设置启动或关掉悬浮窗；状态变了就更新设置页和托盘菜单。
pub(super) fn apply(sh: &Arc<Shared>) {
    let s = lock(&sh.settings).clone();
    let (started, running, error) = {
        let mut slot = lock(&sh.float);
        match (s.float_enabled, slot.is_some()) {
            (true, false) => match spawn(sh, &s) {
                Ok(p) => {
                    *slot = Some(p);
                    (true, true, None)
                }
                Err(e) => (false, false, Some(format!("{e:#}"))),
            },
            (false, true) => {
                slot.take();
                (false, false, None)
            }
            // 没变化。关着的时候顺便清掉上次意外退出的提示
            (on, running) => {
                drop(slot);
                let stale = !on && lock(&sh.status).float_error.is_some();
                if stale {
                    update_status(sh, |st| st.float_error = None);
                }
                sync_tray(sh, on && running);
                return;
            }
        }
    };
    update_status(sh, |st| {
        st.float_running = running;
        st.float_error = error;
    });
    sync_tray(sh, running);
    if started {
        // 马上给它一份数据，不用等下一次扫描
        refresh_tray(sh, &mut None, true);
    }
}

/// 托盘菜单、快捷键：开关悬浮窗。按看得见的状态来：意外退出后开关还开着，这时点一下是重新打开。
pub(super) fn toggle(sh: &Arc<Shared>) {
    let showing = lock(&sh.float).is_some();
    save(sh, |s| s.float_enabled = !showing);
    apply(sh);
}

/// 打开悬浮窗（带 `--toggle-float` 启动时）。
pub(super) fn enable(sh: &Arc<Shared>) {
    if !lock(&sh.settings).float_enabled {
        save(sh, |s| s.float_enabled = true);
    }
    apply(sh);
}

fn sync_tray(sh: &Shared, on: bool) {
    if lock(&sh.tray).float != on {
        send_tray(sh, |t| t.float = on);
    }
}

fn save(sh: &Shared, f: impl FnOnce(&mut Settings)) {
    if let Err(e) = update_settings(sh, f) {
        eprintln!("保存悬浮窗设置失败：{e:#}");
    }
}

fn spawn(sh: &Arc<Shared>, s: &Settings) -> Result<FloatProc> {
    let exe = std::env::current_exe().context("找不到程序自己的路径")?;
    let mut cmd = Command::new(exe);
    cmd.arg("float")
        .arg(format!("--opacity={:.2}", s.float_opacity));
    if let Some(a) = s.float_pos {
        // 用 = 连着写：坐标可能是负数（主屏左边的屏幕）
        cmd.arg(format!("--x={}", a.x)).arg(format!("--y={}", a.y));
        if a.right {
            cmd.arg("--right");
        }
    }
    if s.float_expanded {
        cmd.arg("--expanded");
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("启动悬浮窗失败")?;
    let stdin = child.stdin.take().context("拿不到悬浮窗的标准输入")?;
    let stdout = child.stdout.take().context("拿不到悬浮窗的标准输出")?;
    let stderr = child.stderr.take().context("拿不到悬浮窗的错误输出")?;
    let gen = sh.float_gen.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = sync_channel::<String>(1);
    let child = Arc::new(Mutex::new(child));
    let last_err = Arc::new(Mutex::new(String::new()));

    std::thread::Builder::new()
        .name("float-write".into())
        .spawn(move || write_loop(stdin, &rx))?;
    let e = Arc::clone(&last_err);
    std::thread::Builder::new()
        .name("float-stderr".into())
        .spawn(move || drain_stderr(stderr, &e))?;
    let (weak, c) = (Arc::downgrade(sh), Arc::clone(&child));
    std::thread::Builder::new()
        .name("float-read".into())
        .spawn(move || read_loop(&weak, stdout, gen, &c, &last_err))?;
    Ok(FloatProc { gen, tx, child })
}

fn write_loop(mut stdin: ChildStdin, rx: &Receiver<String>) {
    while let Ok(line) = rx.recv() {
        if writeln!(stdin, "{line}")
            .and_then(|()| stdin.flush())
            .is_err()
        {
            break;
        }
    }
}

/// 悬浮窗的错误输出转到自己的错误输出，记下最后一行（意外退出时显示）。
fn drain_stderr(err: ChildStderr, last: &Mutex<String>) {
    let mut r = BufReader::new(err);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.by_ref().take(64 * 1024).read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf).trim().to_string();
                if !line.is_empty() {
                    eprintln!("[悬浮窗] {line}");
                    *lock(last) = line.chars().take(300).collect();
                }
            }
        }
    }
}

fn read_loop(
    weak: &Weak<Shared>,
    out: ChildStdout,
    gen: u64,
    child: &Mutex<Child>,
    last_err: &Mutex<String>,
) {
    for line in BufReader::new(out).lines() {
        let Ok(line) = line else { break };
        let Ok(ev) = serde_json::from_str::<Event>(&line) else {
            continue;
        };
        let Some(sh) = weak.upgrade() else { return };
        if is_current(&sh, gen) {
            handle(&sh, ev);
        }
    }
    // 标准输出关了：悬浮窗在退出。等它退完（收尸），拿到退出状态
    let deadline = Instant::now() + STOP_GRACE;
    let status = loop {
        match lock(child).try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let mut c = lock(child);
                let _ = c.kill();
                break c.wait().ok();
            }
        }
    };
    if let Some(sh) = weak.upgrade() {
        exited(&sh, gen, status, &lock(last_err));
    }
}

fn is_current(sh: &Shared, gen: u64) -> bool {
    lock(&sh.float).as_ref().is_some_and(|p| p.gen == gen)
}

fn handle(sh: &Arc<Shared>, ev: Event) {
    match ev {
        Event::Moved(a) => save(sh, |s| s.float_pos = Some(a)),
        Event::Expanded { on } => save(sh, |s| s.float_expanded = on),
        Event::Opacity { value } => save(sh, |s| s.float_opacity = value),
        Event::Open => emit(HOST_OPEN, ()),
        Event::Hide => {
            save(sh, |s| s.float_enabled = false);
            apply(sh);
        }
    }
}

/// 悬浮窗进程结束了。是我们关掉的（设置里关了、换了新进程）就什么都不做；
/// 否则是意外退出：记下原因，界面上显示，不自动重启。
fn exited(sh: &Shared, gen: u64, status: Option<std::process::ExitStatus>, last_err: &str) {
    {
        let mut slot = lock(&sh.float);
        if !slot.as_ref().is_some_and(|p| p.gen == gen) {
            return;
        }
        slot.take();
    }
    let why = match status {
        Some(st) if !last_err.is_empty() => format!("悬浮窗退出了（{st}）：{last_err}"),
        Some(st) => format!("悬浮窗退出了（{st}）"),
        None => "悬浮窗退出了".to_string(),
    };
    eprintln!("{why}");
    update_status(sh, |st| {
        st.float_running = false;
        st.float_error = Some(why);
    });
    sync_tray(sh, false);
}
