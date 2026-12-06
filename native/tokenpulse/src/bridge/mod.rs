//! 桥接模式（`tokenpulse bridge`）：嵌入 AgentCollab 时，由 AgentCollab 的 Electron 主进程把本程序
//! 作为子进程拉起，双方在标准输入输出上一行一个 JSON 通信。它代替了原来 Tauri 桌面外壳里的 `app` 模块：
//! 采集、提醒、本地服务、悬浮窗照旧在这里跑，窗口、托盘、系统通知、开机自启、保存对话框交给宿主。
//!
//! - 请求（标准输入）：`{"id":1,"cmd":"overview","args":{...}}`。命令名和参数与原来界面调用的 Tauri 命令一致
//!   （参数用驼峰命名），另有几条只给宿主用的命令（`export_name`、`export_to`、`float_toggle`、`float_enable`、`tray`）
//! - 应答（标准输出）：`{"id":1,"ok":<结果>}` 或 `{"id":1,"err":"原因"}`。每个请求在单独的线程里处理，
//!   应答不保证按请求的顺序到达
//! - 事件（标准输出）：`{"event":"tp://usage","payload":...}`。`tp://` 开头的原样转给界面；`host://` 开头的给宿主：
//!   `host://notify` 弹系统通知，`host://tray` 刷新托盘菜单，`host://open` 打开主窗口
//! - 标准输入关闭（宿主退出或崩溃）时停止采集、本地服务和悬浮窗，然后退出，不会留下孤儿进程
//!
//! 采集线程独占写连接；查询走另一个连接（WAL 下读写互不阻塞）。标准输出只用来写协议，日志一律写到标准错误。

use std::io::{BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::adapters;
use crate::alerts;
use crate::collector::{Collector, Progress, ScanReport, TailControl};
use crate::export::{self, Format, Kind};
use crate::pipeline::pricing::{normalize_model, PriceOverride, Pricing};
use crate::quota;
use crate::server::{self, Server};
use crate::store::settings::{Budget, Settings};
use crate::store::sources::{AgentSource, ModelPriceRow};
use crate::store::views::EventDto;
use crate::store::Store;
use crate::summary;
use crate::util::{fmt_hm, fmt_money_short, fmt_tokens, local_day_start_ms, now_ms};

mod floating;

pub struct Options {
    pub db: PathBuf,
    /// 用户指定的日志目录；空表示自动发现
    pub roots: Vec<PathBuf>,
    pub pricing: Pricing,
}

/// 实时页显示最近这么久有活动的会话
const LIVE_WINDOW_MS: i64 = 3 * 3_600_000;
const LIVE_LIMIT: usize = 24;
/// 一次推送最多带的请求明细数
const PUSH_LIMIT: usize = 200;
/// 托盘上"今日用量"的最短刷新间隔
const TRAY_REFRESH: Duration = Duration::from_secs(1);
/// 额度和预算最多这么久检查一次
const ALERT_INTERVAL: Duration = Duration::from_secs(5);
/// 手动价格最多几项（和设置里的上限一致）
const MAX_OVERRIDES: usize = 200;
/// 退出时最多等采集线程这么久（首次全量导入中途不会停下，等不到就直接退出，WAL 保证数据库完好）
const STOP_GRACE: Duration = Duration::from_secs(2);

pub const EVENT_STATUS: &str = "tp://status";
pub const EVENT_USAGE: &str = "tp://usage";
pub const EVENT_ALERT: &str = "tp://alert";
/// 本地服务启动、停止或重启了
pub const EVENT_SERVER: &str = "tp://server";
/// 设置在后端被改了（悬浮窗、手动价格），界面重新读取
pub const EVENT_SETTINGS: &str = "tp://settings";
/// 请宿主弹系统通知：[`Notice`]
pub const HOST_NOTIFY: &str = "host://notify";
/// 请宿主刷新托盘菜单：[`TrayInfo`]
pub const HOST_TRAY: &str = "host://tray";
/// 请宿主打开主窗口并切到用量监控（悬浮窗菜单里的"打开用量监控"）
pub const HOST_OPEN: &str = "host://open";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// 正在打开数据库、发现日志目录
    Starting,
    /// 正在导入（首次启动是全量，之后只读上次关闭后新写的内容）
    Importing,
    /// 导入完成，正在实时监听
    Ready,
    /// 采集线程出错停止了，`error` 里是原因
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub phase: Phase,
    pub progress: Option<Progress>,
    pub paused: bool,
    pub error: Option<String>,
    /// 最近一次扫描里读取失败的文件数（不影响其他文件）
    pub read_errors: usize,
    pub db_path: String,
    pub roots: Vec<String>,
    pub pricing_version: String,
    /// 本次启动时的导入结果
    pub imported: Option<ImportSummary>,
    pub version: &'static str,
    /// 悬浮窗进程在运行
    pub float_running: bool,
    /// 悬浮窗启动失败或意外退出的原因
    pub float_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub files: usize,
    pub files_read: usize,
    pub bytes: u64,
    pub new_events: usize,
    pub updated_events: usize,
    pub elapsed_ms: u64,
}

impl From<&ScanReport> for ImportSummary {
    fn from(r: &ScanReport) -> Self {
        Self {
            files: r.files,
            files_read: r.files_read,
            bytes: r.bytes,
            new_events: r.stats.new_events,
            updated_events: r.stats.updated_events,
            elapsed_ms: u64::try_from(r.elapsed.as_millis()).unwrap_or(u64::MAX),
        }
    }
}

/// 系统通知的内容。
#[derive(Debug, Clone, Serialize)]
pub struct Notice {
    pub title: String,
    pub body: String,
    /// `info` / `warning` / `critical`
    pub level: String,
}

/// 托盘菜单里会变的几项。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayInfo {
    /// 今日用量一行，例如 `今日 $1.20 · 35.2K token · 12 次请求`
    pub today: String,
    /// Claude 5 小时窗口一行
    pub quota: String,
    pub paused: bool,
    /// 悬浮窗开着
    pub float: bool,
}

struct Shared {
    /// 当前的计价（价格表 + 手动价格）；改了手动价格时整个换掉
    pricing: RwLock<Arc<Pricing>>,
    /// 启动时的价格表（内置的或 `--pricing` 指定的），换手动价格时以它为底
    base_pricing: Pricing,
    db: PathBuf,
    /// 查询用的连接（写入只在采集线程里）
    reader: Mutex<Store>,
    status: Mutex<AppStatus>,
    ctl: TailControl,
    /// 设置（界面上改了立即生效）
    settings: Mutex<Settings>,
    /// 最近一次检查提醒时算出的额度状态（托盘用）
    quota: Mutex<Option<quota::Status>>,
    /// 各 agent 的说明和找到的数据目录（采集线程启动后填上）
    sources: Mutex<Vec<AgentSource>>,
    /// 本地服务；全关时为空
    server: Mutex<Option<Server>>,
    /// 本地服务启动失败的原因（端口被占用不算，那个在状态里）
    server_error: Mutex<Option<String>>,
    /// 本地服务写入新数据后刷新托盘的节流
    tray_last: Mutex<Option<Instant>>,
    /// 最近一次发给宿主的托盘内容
    tray: Mutex<TrayInfo>,
    /// 悬浮窗进程；关着时为空
    float: Mutex<Option<floating::FloatProc>>,
    /// 悬浮窗进程的编号，每启动一个加一
    float_gen: AtomicU64,
}

impl Shared {
    fn pricing(&self) -> Arc<Pricing> {
        Arc::clone(&self.pricing.read().unwrap_or_else(|e| e.into_inner()))
    }
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    cmd: String,
    #[serde(default)]
    args: Value,
}

/// 运行桥接模式，直到标准输入关闭。
pub fn run(opts: Options) -> Result<()> {
    let reader = Store::open(&opts.db)?;
    let settings = reader.settings()?;
    let pricing = opts
        .pricing
        .clone()
        .with_overrides(&settings.price_overrides);
    let sh = Arc::new(Shared {
        status: Mutex::new(AppStatus {
            phase: Phase::Starting,
            progress: None,
            paused: false,
            error: None,
            read_errors: 0,
            db_path: opts.db.display().to_string(),
            roots: Vec::new(),
            pricing_version: pricing.label(),
            imported: None,
            version: env!("CARGO_PKG_VERSION"),
            float_running: false,
            float_error: None,
        }),
        pricing: RwLock::new(Arc::new(pricing)),
        base_pricing: opts.pricing,
        db: opts.db.clone(),
        reader: Mutex::new(reader),
        ctl: TailControl::default(),
        settings: Mutex::new(settings),
        quota: Mutex::new(None),
        sources: Mutex::new(Vec::new()),
        server: Mutex::new(None),
        server_error: Mutex::new(None),
        tray_last: Mutex::new(None),
        tray: Mutex::new(TrayInfo {
            today: "今日：统计中…".to_string(),
            quota: "Claude 5 小时窗口：统计中…".to_string(),
            ..TrayInfo::default()
        }),
        float: Mutex::new(None),
        float_gen: AtomicU64::new(0),
    });

    // 第一条输出：宿主据此知道已经启动
    emit(EVENT_STATUS, lock(&sh.status).clone());
    let collector = spawn_collector(Arc::clone(&sh), opts.db, opts.roots);
    apply_server(&sh);
    floating::apply(&sh);

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let req = match serde_json::from_str::<Request>(line) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("无法解析的请求（{e}）：{}", line.chars().take(200).collect::<String>());
                continue;
            }
        };
        let id = req.id;
        let worker = Arc::clone(&sh);
        // 每个请求一个线程：慢查询（分析页）不挡住别的请求
        let spawned = std::thread::Builder::new()
            .name("request".into())
            .spawn(move || {
                let res = catch_unwind(AssertUnwindSafe(|| dispatch(&worker, &req.cmd, &req.args)))
                    .unwrap_or_else(|_| Err(format!("处理 {} 时出错了（内部错误）", req.cmd)));
                reply(req.id, res);
            });
        if let Err(e) = spawned {
            reply(id, Err(format!("处理请求失败：{e}")));
        }
    }
    shutdown(&sh, collector);
    Ok(())
}

/// 宿主关掉了标准输入：停采集、关悬浮窗和本地服务。
fn shutdown(sh: &Shared, collector: Option<JoinHandle<()>>) {
    sh.ctl.stop.store(true, Ordering::Relaxed);
    // 丢掉就会关上悬浮窗的标准输入，它随即退出
    lock(&sh.float).take();
    drop(lock(&sh.server).take());
    if let Some(h) = collector {
        let deadline = Instant::now() + STOP_GRACE;
        while !h.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

// ── 输出 ──

/// 写一行到标准输出。整行在锁里写完并刷新，多个线程同时写也不会交错。
fn send<T: Serialize>(msg: &T) {
    let Ok(mut line) = serde_json::to_vec(msg) else {
        return;
    };
    line.push(b'\n');
    let mut out = std::io::stdout().lock();
    // 宿主已经退出时写不进去：忽略，读标准输入的主线程会读到结束然后退出
    let _ = out.write_all(&line).and_then(|()| out.flush());
}

fn emit<T: Serialize>(event: &str, payload: T) {
    #[derive(Serialize)]
    struct Event<'a, T> {
        event: &'a str,
        payload: T,
    }
    send(&Event { event, payload });
}

fn reply(id: u64, res: Result<Value, String>) {
    #[derive(Serialize)]
    struct Answer {
        id: u64,
        ok: Value,
    }
    #[derive(Serialize)]
    struct Failure {
        id: u64,
        err: String,
    }
    match res {
        Ok(ok) => send(&Answer { id, ok }),
        Err(err) => send(&Failure { id, err }),
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // 持锁的线程 panic 了也继续用：里面只是查询连接和状态快照
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ── 命令 ──

/// 请求的参数（JSON 对象，键名驼峰）。
struct Args<'a>(&'a Value);

impl Args<'_> {
    /// 可选参数：没给或者是 null 时为空
    fn opt<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, String> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|e| format!("参数 {key} 不对：{e}")),
        }
    }

    fn req<T: DeserializeOwned>(&self, key: &str) -> Result<T, String> {
        self.opt(key)?.ok_or_else(|| format!("缺少参数 {key}"))
    }
}

fn json<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| format!("结果无法序列化：{e}"))
}

/// 用查询连接执行 `f`。
fn query<T, F>(sh: &Shared, f: F) -> Result<Value, String>
where
    T: Serialize,
    F: FnOnce(&Store, &Shared) -> Result<T>,
{
    let res = {
        let store = lock(&sh.reader);
        f(&store, sh)
    };
    res.map_err(|e| format!("{e:#}")).and_then(json)
}

fn dispatch(sh: &Arc<Shared>, cmd: &str, args: &Value) -> Result<Value, String> {
    let a = Args(args);
    match cmd {
        "overview" => query(sh, |s, sh| {
            s.overview(&sh.pricing(), now_ms(), local_day_start_ms(0))
        }),
        "live" => query(sh, |s, _| {
            s.live(now_ms(), local_day_start_ms(0), LIVE_WINDOW_MS, LIVE_LIMIT)
        }),
        // `since`：只看这之后有请求的会话、只汇总这之后的用量；不给表示全部
        "sessions" => {
            let since: Option<i64> = a.opt("since")?;
            query(sh, move |s, _| s.session_list(since))
        }
        "session_detail" => {
            let id: String = a.req("sessionId")?;
            query(sh, move |s, _| s.session_detail(&id))
        }
        "status" => json(lock(&sh.status).clone()),
        "set_paused" => {
            let paused: bool = a.req("paused")?;
            apply_paused(sh, paused);
            json(lock(&sh.status).clone())
        }
        "quota_status" => query(sh, |s, sh| {
            let opts = quota::Options::from(&*lock(&sh.settings));
            quota::load(s, now_ms(), &opts)
        }),
        // agent 自己报告的额度（Codex 等），每个限额取最新一条。只看最近 8 天：最长的周窗口也已经重置过了
        "official_quotas" => query(sh, |s, _| s.official_quotas(now_ms() - 8 * 86_400_000)),
        // 只给宿主用（界面调不到，见 AgentCollab 的 MONITOR_UI_COMMANDS）：记下一条官方额度读数
        "record_quota" => {
            let agent: String = a.req("agent")?;
            let limit: String = a.req("limit")?;
            let used_pct: f64 = a.req("usedPct")?;
            let ts: i64 = a.opt("ts")?.unwrap_or_else(now_ms);
            let resets_at: Option<i64> = a.opt("resetsAt")?;
            let window_min: Option<i64> = a.opt("windowMin")?;
            if agent != crate::adapters::claude_code::ID {
                return Err(format!("不收这个 agent 的额度读数：{agent}"));
            }
            if !matches!(limit.as_str(), "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet") {
                return Err(format!("不认识的额度：{limit}"));
            }
            if !used_pct.is_finite() || !(0.0..=100.0).contains(&used_pct) {
                return Err("usedPct 要在 0–100 之间".to_string());
            }
            let r = query(sh, move |s, _| {
                s.record_official_quota(&agent, &limit, ts, used_pct, resets_at, window_min)
            })?;
            // 每周额度到 80%、用完、重置时提醒；界面上的额度跟着刷新
            check_alerts(sh);
            emit(EVENT_USAGE, Vec::<EventDto>::new());
            Ok(r)
        }
        // 最近的提醒，新的在前
        "alert_log" => {
            let limit = a.opt::<usize>("limit")?.unwrap_or(100).min(1000);
            query(sh, move |s, _| s.alerts(limit))
        }
        "budgets" => query(sh, |s, _| s.budget_views(now_ms())),
        // 新建或修改一条预算，返回全部预算
        "save_budget" => {
            let budget: Budget = a.req("budget")?;
            query(sh, move |s, _| {
                let now = now_ms();
                s.save_budget(&budget, now)?;
                s.budget_views(now)
            })
        }
        "delete_budget" => {
            let id: i64 = a.req("id")?;
            query(sh, move |s, _| {
                s.delete_budget(id)?;
                s.budget_views(now_ms())
            })
        }
        "budget_options" => query(sh, |s, _| s.budget_options()),
        "get_settings" => json(lock(&sh.settings).clone()),
        "save_settings" => save_settings(sh, a.req("settings")?).and_then(json),
        // 分析页：`since` 到现在（空表示全部）按天、星期 × 小时、agent / 模型 / 项目的汇总
        "analytics" => {
            let since: Option<i64> = a.opt("since")?;
            query(sh, move |s, sh| s.analytics(&sh.pricing(), since, now_ms()))
        }
        // 数据源与设置页：各 agent 的数据目录和入库情况、数据库信息
        "sources" => query(sh, |s, sh| {
            let agents = lock(&sh.sources).clone();
            s.sources(agents, &sh.pricing().label())
        }),
        "model_prices" => query(sh, model_prices),
        "save_price_override" => {
            let price: PriceOverride = a.req("price")?;
            let previous: Option<String> = a.opt("previous")?;
            save_price_override(sh, price, previous)
        }
        "delete_price_override" => {
            let key = normalize_model(&a.req::<String>("model")?);
            change_prices(sh, move |list| list.retain(|p| p.model != key))?;
            query(sh, model_prices)
        }
        "local_service" => json(local_service(sh)),

        // ── 只给宿主用的命令 ──
        // 导出的建议文件名，例如 `tokenpulse-daily-2026-12-01.csv`
        "export_name" => {
            let kind: Kind = a.req("kind")?;
            let format: Format = a.req("format")?;
            json(export::file_name(kind, format, now_ms()))
        }
        // 导出到宿主选好的路径（保存对话框由宿主弹）
        "export_to" => {
            let kind: Kind = a.req("kind")?;
            let format: Format = a.req("format")?;
            let since: Option<i64> = a.opt("since")?;
            let path = PathBuf::from(a.req::<String>("path")?);
            export_to(sh, kind, format, since, &path)
                .map_err(|e| format!("{e:#}"))
                .and_then(json)
        }
        // 托盘菜单、快捷键：开关悬浮窗
        "float_toggle" => {
            floating::toggle(sh);
            json(lock(&sh.status).clone())
        }
        // 带 `--toggle-float` 启动时：打开悬浮窗
        "float_enable" => {
            floating::enable(sh);
            json(lock(&sh.status).clone())
        }
        // 宿主刚建好托盘：要一份当前的内容
        "tray" => json(lock(&sh.tray).clone()),
        _ => Err(format!("未知的命令：{cmd}")),
    }
}

/// 改状态并推给界面。
fn update_status(sh: &Shared, f: impl FnOnce(&mut AppStatus)) {
    let snapshot = {
        let mut s = lock(&sh.status);
        f(&mut s);
        s.clone()
    };
    emit(EVENT_STATUS, snapshot);
}

fn apply_paused(sh: &Shared, paused: bool) {
    sh.ctl.paused.store(paused, Ordering::Relaxed);
    update_status(sh, |s| s.paused = paused);
    send_tray(sh, |t| t.paused = paused);
}

/// 保存设置（会先修正不合理的值），返回实际保存的设置。
fn save_settings(sh: &Arc<Shared>, mut settings: Settings) -> Result<Settings, String> {
    {
        // 悬浮窗的位置、展开、不透明度由悬浮窗报告，界面手里的可能是旧的；
        // 手动价格只走专门的命令（改了要重新计价）
        let cur = lock(&sh.settings);
        settings.float_pos = cur.float_pos;
        settings.float_expanded = cur.float_expanded;
        settings.float_opacity = cur.float_opacity;
        settings.price_overrides = cur.price_overrides.clone();
    }
    let saved = lock(&sh.reader)
        .save_settings(&settings)
        .map_err(|e| format!("{e:#}"))?;
    *lock(&sh.settings) = saved.clone();
    refresh_tray(sh, &mut None, true);
    apply_server(sh);
    floating::apply(sh);
    Ok(saved)
}

/// 后端改设置（悬浮窗、手动价格）：存库，更新内存里的设置，通知界面重新读取。
fn update_settings(sh: &Shared, f: impl FnOnce(&mut Settings)) -> Result<Settings> {
    let mut s = lock(&sh.settings).clone();
    f(&mut s);
    let saved = lock(&sh.reader).save_settings(&s)?;
    *lock(&sh.settings) = saved.clone();
    emit(EVENT_SETTINGS, &saved);
    Ok(saved)
}

// ── 采集 ──

fn spawn_collector(sh: Arc<Shared>, db: PathBuf, roots: Vec<PathBuf>) -> Option<JoinHandle<()>> {
    let spawned = std::thread::Builder::new()
        .name("collector".into())
        .spawn(move || {
            if let Err(e) = collect(&sh, &db, roots) {
                update_status(&sh, |s| {
                    s.phase = Phase::Error;
                    s.progress = None;
                    s.error = Some(format!("{e:#}"));
                });
            }
        });
    match spawned {
        Ok(h) => Some(h),
        Err(e) => {
            eprintln!("错误：启动采集线程失败：{e}");
            None
        }
    }
}

/// 采集线程：增量导入，然后持续监听，直到退出。
fn collect(sh: &Shared, db: &Path, roots: Vec<PathBuf>) -> Result<()> {
    let mut store = Store::open(db)?;
    // 计价口径变了（升级后价格表换了版本、上次退出前改了手动价格）先重新计价
    store.ensure_priced(&sh.pricing())?;
    let collector = Collector::new(adapters::all(roots));
    let found = publish_sources(sh, &collector);
    update_status(sh, |s| {
        s.roots = found;
        s.phase = Phase::Importing;
    });

    // 进度最多每 100 毫秒推一次，最后一个文件总是推
    let last_push = Mutex::new(None::<Instant>);
    let on_progress = |p: Progress| {
        {
            let mut last = lock(&last_push);
            if p.files_done < p.files_total
                && last.is_some_and(|t| t.elapsed() < Duration::from_millis(100))
            {
                return;
            }
            *last = Some(Instant::now());
        }
        update_status(sh, |s| s.progress = Some(p));
    };
    let rep =
        collector.scan_with_progress(&mut store, &sh.pricing(), None, false, Some(&on_progress))?;
    update_status(sh, |s| {
        s.phase = Phase::Ready;
        s.progress = None;
        s.read_errors = rep.errors.len();
        s.imported = Some(ImportSummary::from(&rep));
    });
    // 空列表表示"数据整体变了"，界面全部重新查询
    emit(EVENT_USAGE, Vec::<EventDto>::new());
    check_alerts(sh);
    let mut last_alert = Instant::now();
    let mut last_tray: Option<Instant> = None;
    refresh_tray(sh, &mut last_tray, true);

    collector.tail(
        &mut store,
        || sh.pricing(),
        &sh.ctl,
        || {},
        |res| match res {
            Ok(rep) if rep.repriced.is_some() => {
                // 重新计价改了很多旧数据：让界面全部重新查询，额度和预算马上重算
                update_status(sh, |s| s.pricing_version = sh.pricing().label());
                emit(EVENT_USAGE, Vec::<EventDto>::new());
                last_alert = Instant::now();
                check_alerts(sh);
                refresh_tray(sh, &mut last_tray, true);
            }
            Ok(rep) => {
                if !rep.new_roots.is_empty() {
                    // 运行中新装的 agent：数据源页和状态里的目录列表跟着更新
                    let found = publish_sources(sh, &collector);
                    update_status(sh, |s| s.roots = found);
                }
                let changed = &rep.stats.changed;
                if !changed.is_empty() {
                    // 新的在前，和界面的事件流顺序一致
                    let rows: Vec<EventDto> = changed
                        .iter()
                        .rev()
                        .take(PUSH_LIMIT)
                        .map(EventDto::from)
                        .collect();
                    emit(EVENT_USAGE, rows);
                }
                let errors = rep.errors.len();
                let before = lock(&sh.status).read_errors;
                if errors != before {
                    update_status(sh, |s| s.read_errors = errors);
                }
                // 没有新请求时也会每 10 秒走到这里一次：顺便处理跨过零点、额度窗口重置
                let checked = last_alert.elapsed() >= ALERT_INTERVAL;
                if checked {
                    last_alert = Instant::now();
                    check_alerts(sh);
                }
                refresh_tray(sh, &mut last_tray, checked);
            }
            Err(e) => {
                eprintln!("扫描失败：{e:#}");
            }
        },
    )
}

/// 把各 agent 的说明和找到的目录放进共享状态（数据源页用），返回目录列表（状态里用）。
fn publish_sources(sh: &Shared, collector: &Collector) -> Vec<String> {
    *lock(&sh.sources) = collector
        .adapters()
        .into_iter()
        .map(|(id, info, roots)| AgentSource::new(id, info, &roots))
        .collect();
    collector
        .roots()
        .iter()
        .map(|r| r.path.display().to_string())
        .collect()
}

/// 检查额度和预算：新提醒推给界面，按设置请宿主弹系统通知。
fn check_alerts(sh: &Shared) {
    let settings = lock(&sh.settings).clone();
    let res = alerts::check(&lock(&sh.reader), now_ms(), &settings);
    let (st, fired) = match res {
        Ok(r) => r,
        Err(e) => {
            eprintln!("检查提醒失败：{e:#}");
            return;
        }
    };
    *lock(&sh.quota) = Some(st);
    for f in fired {
        if f.notify {
            emit(
                HOST_NOTIFY,
                Notice {
                    title: f.alert.title.clone(),
                    body: f.alert.body.clone(),
                    level: f.alert.level.clone(),
                },
            );
        }
        emit(EVENT_ALERT, &f.alert);
    }
}

// ── 托盘 ──

/// 托盘菜单里的今日用量和 Claude 5 小时窗口；悬浮窗开着时把同一份数据推给它。
fn refresh_tray(sh: &Shared, last: &mut Option<Instant>, force: bool) {
    if !force && last.is_some_and(|t| t.elapsed() < TRAY_REFRESH) {
        return;
    }
    *last = Some(Instant::now());
    let settings = lock(&sh.settings).clone();
    let sum = {
        let store = lock(&sh.reader);
        let quota = lock(&sh.quota);
        summary::build(&store, &settings, now_ms(), quota.as_ref())
    };
    let sum = match sum {
        Ok(s) => s,
        Err(e) => {
            eprintln!("统计今日用量失败：{e:#}");
            return;
        }
    };
    if let Some(f) = lock(&sh.float).as_ref() {
        f.send(&crate::float::view(&sum, &settings));
    }
    let cost = fmt_money_short(sum.today.cost, &settings.currency, settings.cny_rate);
    let today = format!(
        "今日 {cost} · {} token · {} 次请求",
        fmt_tokens(sum.today.tokens),
        sum.today.requests
    );
    let quota = quota_text(lock(&sh.quota).as_ref(), &settings);
    send_tray(sh, |t| {
        t.today = today;
        t.quota = quota;
    });
}

/// 改托盘内容并发给宿主。
fn send_tray(sh: &Shared, f: impl FnOnce(&mut TrayInfo)) {
    let snapshot = {
        let mut t = lock(&sh.tray);
        f(&mut t);
        t.clone()
    };
    emit(HOST_TRAY, snapshot);
}

/// 托盘菜单里的额度一行。
fn quota_text(st: Option<&quota::Status>, s: &Settings) -> String {
    let Some(st) = st else {
        return "Claude 5 小时窗口：统计中…".to_string();
    };
    match (st.state, &st.window) {
        ("limited", Some(w)) => format!("Claude 额度已用完 · {} 重置", fmt_hm(w.end)),
        ("active", Some(w)) => {
            let reset = format!("{} 重置", fmt_hm(w.end));
            match st.used_pct {
                Some(_) if st.over_cap => format!("Claude 5 小时：超过估计上限 · {reset}"),
                Some(p) => {
                    let eta = st
                        .eta
                        .map(|t| format!(" · 预计 {} 用完", fmt_hm(t)))
                        .unwrap_or_default();
                    format!("Claude 5 小时：已用 {:.0}%{eta} · {reset}", p * 100.0)
                }
                None => format!(
                    "Claude 5 小时：已用 {} · {reset}",
                    fmt_money_short(w.used, &s.currency, s.cny_rate)
                ),
            }
        }
        _ if st.history.is_empty() => "Claude 5 小时窗口：暂无记录".to_string(),
        _ => "Claude 5 小时窗口：空闲".to_string(),
    }
}

// ── 本地服务 ──

/// 按当前设置启动、重启或停止本地服务；设置没变就什么都不做。
fn apply_server(sh: &Arc<Shared>) {
    let weak = Arc::downgrade(sh);
    let spawned = std::thread::Builder::new()
        .name("server-switch".into())
        .spawn(move || {
            let Some(sh) = weak.upgrade() else { return };
            let want = server::Options::from_settings(&lock(&sh.settings));
            // 持锁做完停和启：连着改两次设置时按顺序来，旧的先放开端口
            let mut slot = lock(&sh.server);
            let running = slot.as_ref().map(|s| s.options().clone());
            if running.as_ref() == Some(&want) || (running.is_none() && !want.any()) {
                return;
            }
            drop(slot.take());
            *lock(&sh.server_error) = None;
            if want.any() {
                match Server::start(&sh.db, want, server_hooks(&sh)) {
                    Ok(s) => *slot = Some(s),
                    Err(e) => *lock(&sh.server_error) = Some(format!("{e:#}")),
                }
            }
            drop(slot);
            emit(EVENT_SERVER, ());
        });
    if let Err(e) = spawned {
        eprintln!("错误：启动本地服务失败：{e}");
    }
}

/// 服务和桥接进程的联系。只拿弱引用：服务存在共享状态里，互相强引用会转圈。
fn server_hooks(sh: &Arc<Shared>) -> server::Hooks {
    let (a, b, c): (Weak<Shared>, Weak<Shared>, Weak<Shared>) =
        (Arc::downgrade(sh), Arc::downgrade(sh), Arc::downgrade(sh));
    let fallback = sh.base_pricing.clone();
    server::Hooks {
        pricing: Box::new(move || match a.upgrade() {
            Some(sh) => sh.pricing(),
            None => Arc::new(fallback.clone()),
        }),
        settings: Box::new(move || match b.upgrade() {
            Some(sh) => lock(&sh.settings).clone(),
            None => Settings::default(),
        }),
        on_change: Box::new(move |st| {
            let rows: Vec<EventDto> = st
                .changed
                .iter()
                .rev()
                .take(PUSH_LIMIT)
                .map(EventDto::from)
                .collect();
            if !rows.is_empty() {
                emit(EVENT_USAGE, rows);
            }
            let Some(sh) = c.upgrade() else { return };
            let mut last = *lock(&sh.tray_last);
            refresh_tray(&sh, &mut last, false);
            *lock(&sh.tray_last) = last;
        }),
    }
}

/// 数据源页的"本地服务"：运行状态和内置的代理上游。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalService {
    /// 全关时为空
    status: Option<server::Status>,
    /// 启动失败的原因
    error: Option<String>,
    presets: Vec<PresetDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresetDto {
    id: &'static str,
    name: &'static str,
    base_url: &'static str,
    include_usage: bool,
}

fn local_service(sh: &Shared) -> LocalService {
    LocalService {
        status: lock(&sh.server).as_ref().map(Server::status),
        error: lock(&sh.server_error).clone(),
        presets: server::proxy::PRESETS
            .iter()
            .map(|p| PresetDto {
                id: p.id,
                name: p.name,
                base_url: p.base_url,
                include_usage: p.include_usage,
            })
            .collect(),
    }
}

// ── 模型价格 ──

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelPrices {
    /// 计价口径的说明：价格表版本，有手动价格时注明几项
    label: String,
    table_version: String,
    /// 价格表的出处（官方价格页）
    source: String,
    rows: Vec<ModelPriceRow>,
    /// 刚改过手动价格，采集线程还没把已入库的请求按新价格重算完
    repricing: bool,
}

fn model_prices(s: &Store, sh: &Shared) -> Result<ModelPrices> {
    let p = sh.pricing();
    Ok(ModelPrices {
        label: p.label(),
        table_version: p.table_version().to_string(),
        source: p.source().to_string(),
        rows: s.model_prices(&p)?,
        repricing: sh.ctl.repricing(),
    })
}

/// 新建或修改一项手动价格。`previous` 是修改前的模型名：改了名字时删掉旧的那项。
fn save_price_override(
    sh: &Shared,
    price: PriceOverride,
    previous: Option<String>,
) -> Result<Value, String> {
    let price = price.checked()?;
    let previous = previous.map(|m| normalize_model(&m));
    {
        let cur = lock(&sh.settings);
        let replacing = cur
            .price_overrides
            .iter()
            .any(|p| p.model == price.model || Some(&p.model) == previous.as_ref());
        if !replacing && cur.price_overrides.len() >= MAX_OVERRIDES {
            return Err(format!("手动价格最多 {MAX_OVERRIDES} 项"));
        }
    }
    change_prices(sh, move |list| {
        list.retain(|p| p.model != price.model && Some(&p.model) != previous.as_ref());
        list.push(price);
    })?;
    query(sh, model_prices)
}

/// 改手动价格：存设置（会通知界面重新读设置）、换计价、请采集线程重算已入库的请求。
/// 重算和日志写入在同一个线程里做，不会和正在进行的扫描互相覆盖。
fn change_prices(sh: &Shared, f: impl FnOnce(&mut Vec<PriceOverride>)) -> Result<(), String> {
    let saved =
        update_settings(sh, |s| f(&mut s.price_overrides)).map_err(|e| format!("{e:#}"))?;
    let pricing = sh
        .base_pricing
        .clone()
        .with_overrides(&saved.price_overrides);
    let label = pricing.label();
    *sh.pricing.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(pricing);
    sh.ctl.request_reprice();
    update_status(sh, |s| s.pricing_version = label);
    Ok(())
}

// ── 导出 ──

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportDone {
    path: String,
    rows: u64,
    bytes: u64,
}

/// 导出 `since`（Unix 毫秒，空表示全部）之后的用量到 `path`。
/// 用单独的数据库连接：大库导出时不占着界面查询用的连接。
fn export_to(
    sh: &Shared,
    kind: Kind,
    format: Format,
    since: Option<i64>,
    path: &Path,
) -> Result<ExportDone> {
    let s = lock(&sh.settings).clone();
    let store = Store::open(&sh.db)?;
    let opts = export::Options {
        kind,
        format,
        since,
        until: None,
        cny_rate: (s.currency == "CNY").then_some(s.cny_rate),
        bom: true,
    };
    let (rows, bytes) = export::to_file(&store, &opts, path)?;
    Ok(ExportDone {
        path: path.display().to_string(),
        rows,
        bytes,
    })
}
