//! 本地服务（M3）：OTLP 接收、本地 API、API 代理。
//!
//! - 两个端口：OTLP（默认 4318，OpenTelemetry 的标准端口，路径 `/v1/logs` 等）；
//!   HTTP（默认 8787：本地 API `/api/v1/…`，其余路径是代理 `/<上游>/…`）
//! - 只监听 127.0.0.1，并且拒绝网页发来的请求：带 `Origin` 头、`Sec-Fetch-Site` 不是 `none` 的一律拒绝；
//!   `Host` 必须是 127.0.0.1 / localhost / \[::1\]（防 DNS 重绑定）
//! - 自己的 tokio 运行时（2 个工作线程），界面和命令行（`tokenpulse serve`）共用
//! - 收到的用量交给一个写线程，攒 100 毫秒一起入库；OTLP 的请求等入库成功再回 200，
//!   失败回 503，导出端会稍后重试（去重键稳定，重试不会重复计数）
//! - 不保存、不打印收到的原始数据：OTLP 只取白名单里的用量字段，代理不记请求头、请求体和密钥

use std::convert::Infallible;
use std::net::TcpListener as StdListener;
use std::path::Path;
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper::header::{self, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use tokio::sync::{oneshot, watch};

use crate::adapters::Record;
use crate::pipeline::pricing::Pricing;
use crate::store::settings::Settings;
use crate::store::{ApplyStats, Store};
use crate::util::now_ms;

pub mod api;
pub mod otlp;
pub mod proxy;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// 响应体：一次给完的，或者代理边收边转的流
pub type Body = UnsyncBoxBody<Bytes, BoxError>;

/// 写线程攒批的时长
const BATCH_WINDOW: Duration = Duration::from_millis(100);
/// "发来过数据的服务 / 客户端"最多记这么多个
const MAX_SEEN: usize = 12;

/// 开哪些服务、用哪些端口。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    /// OTLP 接收的端口；`None` 表示不开
    pub otlp: Option<u16>,
    /// 本地 API 和代理共用的端口
    pub http: u16,
    pub api: bool,
    pub proxy: bool,
}

impl Options {
    pub fn from_settings(s: &Settings) -> Self {
        Self {
            otlp: s.otlp_enabled.then_some(s.otlp_port),
            http: s.http_port,
            api: s.api_enabled,
            proxy: s.proxy_enabled,
        }
    }

    /// 至少开了一项
    pub fn any(&self) -> bool {
        self.otlp.is_some() || self.api || self.proxy
    }
}

/// 服务和外面的联系。
pub struct Hooks {
    /// 当前的价格表
    pub pricing: Box<dyn Fn() -> Arc<Pricing> + Send + Sync>,
    /// 当前设置（代理的自定义上游等）
    pub settings: Box<dyn Fn() -> Settings + Send + Sync>,
    /// 写入了新数据之后调用（在写线程里）
    pub on_change: Box<dyn Fn(&ApplyStats) + Send + Sync>,
}

/// 服务状态，数据源页上显示。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub otlp: Port,
    pub http: Port,
    pub api: bool,
    pub proxy: bool,
    pub otel: OtelStats,
    pub proxied: ProxyStats,
    /// 最近一次写入数据库失败的原因（之后写成功了会清掉）
    pub write_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    pub enabled: bool,
    pub port: u16,
    /// 正在监听
    pub listening: bool,
    /// 监听失败的原因（端口被占用等）
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtelStats {
    /// 收到的上报请求数
    pub requests: u64,
    /// 格式不对、被拒的请求数
    pub rejected: u64,
    /// 解出来的日志记录和 span 数
    pub items: u64,
    /// 认成用量的条数
    pub used: u64,
    /// 其中日志里已经有的（以日志为准，没有再记）
    pub merged: u64,
    /// 已经在读日志的 agent（Gemini CLI、Codex）发来的用量，没有用
    pub skipped: u64,
    pub last_at: Option<i64>,
    /// 发来过数据的服务（`service.name`），最近的在前
    pub services: Vec<Seen>,
    /// 最近一次被拒的原因
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStats {
    /// 转发的请求数
    pub requests: u64,
    /// 记下用量的请求数
    pub recorded: u64,
    /// 其中日志里已经有的（Claude Code 走代理时，以日志为准）
    pub merged: u64,
    /// 响应里没找到用量的请求数（不认识的格式、压缩过的响应）
    pub no_usage: u64,
    /// 已经在读日志的 agent（Codex、Gemini CLI 等）走代理的请求，没有记（免得重复）
    pub skipped: u64,
    /// 连不上上游、上游返回错误的请求数
    pub failed: u64,
    pub last_at: Option<i64>,
    /// 用过代理的客户端（按 User-Agent 认），最近的在前
    pub clients: Vec<Seen>,
    /// 最近一次失败的原因
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seen {
    pub name: String,
    pub last_at: i64,
    /// 记下的用量条数
    pub used: u64,
}

/// 记一次"谁发来了数据"，最近的排前面。
pub(crate) fn touch_seen(list: &mut Vec<Seen>, name: &str, used: u64, now: i64) {
    let mut item = match list.iter().position(|s| s.name == name) {
        Some(i) => list.remove(i),
        None => Seen {
            name: name.to_string(),
            last_at: now,
            used: 0,
        },
    };
    item.last_at = now;
    item.used += used;
    list.insert(0, item);
    list.truncate(MAX_SEEN);
}

/// 交给写线程的一批记录。
pub(crate) struct Ingest {
    /// `otel` / `proxy`
    pub source: &'static str,
    pub records: Vec<Record>,
    /// 写完后通知（OTLP 等入库成功再回 200）
    pub done: Option<oneshot::Sender<Result<(), String>>>,
}

/// 各请求处理共用的东西。
pub(crate) struct Ctx {
    pub opts: Options,
    pub hooks: Arc<Hooks>,
    pub status: Arc<Mutex<Status>>,
    /// 查询用的连接（本地 API）
    pub reader: Mutex<Store>,
    pub ingest: mpsc::Sender<Ingest>,
    /// 代理转发用的客户端
    pub clients: proxy::Clients,
}

impl Ctx {
    pub fn status(&self) -> MutexGuard<'_, Status> {
        lock(&self.status)
    }
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 运行中的服务。丢掉（drop）即停止。
pub struct Server {
    opts: Options,
    ctx: Arc<Ctx>,
    shutdown: watch::Sender<bool>,
    rt: Option<tokio::runtime::Runtime>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Otlp,
    Http,
}

impl Server {
    /// 按 `opts` 开始监听。端口被占用之类的问题不算失败，记在状态里（界面上显示）。
    ///
    /// 不要在异步上下文里调用或丢掉 `Server`（tokio 不允许在运行时里销毁另一个运行时），
    /// 界面里放在单独的线程做。
    pub fn start(db: &Path, opts: Options, hooks: Hooks) -> Result<Server> {
        let reader = Store::open(db)?;
        let writer_store = Store::open(db)?;
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("tp-server")
            .enable_io()
            .enable_time()
            .build()
            .context("启动本地服务失败")?;
        let clients = proxy::Clients::new()?;
        let hooks = Arc::new(hooks);
        let status = Arc::new(Mutex::new(Status {
            otlp: Port {
                enabled: opts.otlp.is_some(),
                port: opts.otlp.unwrap_or_default(),
                ..Port::default()
            },
            http: Port {
                enabled: opts.api || opts.proxy,
                port: opts.http,
                ..Port::default()
            },
            api: opts.api,
            proxy: opts.proxy,
            ..Status::default()
        }));
        let (tx, rx) = mpsc::channel();
        {
            let hooks = Arc::clone(&hooks);
            let status = Arc::clone(&status);
            std::thread::Builder::new()
                .name("tp-writer".into())
                .spawn(move || writer(rx, writer_store, &hooks, &status))
                .context("启动写入线程失败")?;
        }
        let ctx = Arc::new(Ctx {
            opts: opts.clone(),
            hooks,
            status,
            reader: Mutex::new(reader),
            ingest: tx,
            clients,
        });
        let (shutdown, _) = watch::channel(false);
        let mut ports = Vec::new();
        if let Some(port) = opts.otlp {
            ports.push((Kind::Otlp, port));
        }
        if opts.api || opts.proxy {
            ports.push((Kind::Http, opts.http));
        }
        for (kind, port) in ports {
            let res = bind(&rt, port);
            {
                let mut st = ctx.status();
                let p = match kind {
                    Kind::Otlp => &mut st.otlp,
                    Kind::Http => &mut st.http,
                };
                p.listening = res.is_ok();
                p.error = res.as_ref().err().cloned();
            }
            if let Ok(listener) = res {
                rt.spawn(accept_loop(
                    listener,
                    kind,
                    port,
                    Arc::clone(&ctx),
                    shutdown.subscribe(),
                ));
            }
        }
        Ok(Server {
            opts,
            ctx,
            shutdown,
            rt: Some(rt),
        })
    }

    pub fn options(&self) -> &Options {
        &self.opts
    }

    pub fn status(&self) -> Status {
        self.ctx.status().clone()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        if let Some(rt) = self.rt.take() {
            // 连接任务连同它们持有的写入通道一起丢掉；写线程把收到的写完后自己退出
            rt.shutdown_timeout(Duration::from_secs(1));
        }
    }
}

fn bind(rt: &tokio::runtime::Runtime, port: u16) -> Result<tokio::net::TcpListener, String> {
    let std = StdListener::bind(("127.0.0.1", port)).map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => format!("端口 {port} 已被别的程序占用，换一个端口试试"),
        std::io::ErrorKind::PermissionDenied => format!("没有权限监听端口 {port}"),
        _ => format!("监听端口 {port} 失败：{e}"),
    })?;
    std.set_nonblocking(true)
        .map_err(|e| format!("监听端口 {port} 失败：{e}"))?;
    let _guard = rt.enter();
    tokio::net::TcpListener::from_std(std).map_err(|e| format!("监听端口 {port} 失败：{e}"))
}

async fn accept_loop(
    listener: tokio::net::TcpListener,
    kind: Kind,
    port: u16,
    ctx: Arc<Ctx>,
    mut stop: watch::Receiver<bool>,
) {
    loop {
        let stream = tokio::select! {
            r = listener.accept() => match r {
                Ok((s, _)) => s,
                Err(_) => {
                    // 文件句柄用完之类，稍等再试
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            },
            _ = stop.changed() => return,
        };
        let ctx = Arc::clone(&ctx);
        let mut stop = stop.clone();
        tokio::spawn(async move {
            let svc = service_fn(move |req| {
                let ctx = Arc::clone(&ctx);
                async move { Ok::<_, Infallible>(route(ctx, kind, port, req).await) }
            });
            let conn = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(30))
                .serve_connection(TokioIo::new(stream), svc);
            tokio::pin!(conn);
            tokio::select! {
                _ = conn.as_mut() => {}
                _ = stop.changed() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = tokio::time::timeout(Duration::from_secs(1), conn).await;
                }
            }
        });
    }
}

/// 网页发来的请求、Host 不对的请求一律拒绝：返回拒绝的响应，放行时为空。
fn guard(req: &Request<Incoming>, port: u16) -> Option<Response<Body>> {
    let h = req.headers();
    let from_page =
        h.contains_key(header::ORIGIN) || h.get("sec-fetch-site").is_some_and(|v| v != "none");
    if from_page {
        return Some(text(
            StatusCode::FORBIDDEN,
            "TokenPulse 的本地服务不接受网页发来的请求",
        ));
    }
    let host = h
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !host_ok(host, port) {
        return Some(text(
            StatusCode::FORBIDDEN,
            "Host 不对：只接受 127.0.0.1、localhost",
        ));
    }
    None
}

/// `Host` 头是本机地址（端口可省略，给了就要对）。
fn host_ok(host: &str, port: u16) -> bool {
    let host = host.trim().to_ascii_lowercase();
    let (name, p) = match host.strip_prefix('[') {
        Some(rest) => match rest.split_once(']') {
            Some((ip, tail)) => (
                format!("[{ip}]"),
                tail.strip_prefix(':').map(str::to_string),
            ),
            None => return false,
        },
        None => match host.rsplit_once(':') {
            Some((n, p)) => (n.to_string(), Some(p.to_string())),
            None => (host.clone(), None),
        },
    };
    matches!(name.as_str(), "127.0.0.1" | "localhost" | "[::1]")
        && p.is_none_or(|p| p == port.to_string())
}

async fn route(ctx: Arc<Ctx>, kind: Kind, port: u16, req: Request<Incoming>) -> Response<Body> {
    if let Some(resp) = guard(&req, port) {
        return resp;
    }
    match kind {
        Kind::Otlp => otlp_endpoint(&ctx, req).await,
        Kind::Http => {
            let path = req.uri().path();
            if path == "/api" || path.starts_with("/api/") {
                if ctx.opts.api {
                    api::handle(&ctx, req).await
                } else {
                    text(
                        StatusCode::NOT_FOUND,
                        "本地 API 没有开启：在 AgentCollab「用量」的数据源与设置页打开",
                    )
                }
            } else if path == "/" {
                text(StatusCode::OK, &index(&ctx.opts))
            } else if ctx.opts.proxy {
                proxy::handle(&ctx, req).await
            } else {
                text(
                    StatusCode::NOT_FOUND,
                    "API 代理没有开启：在 AgentCollab「用量」的数据源与设置页打开",
                )
            }
        }
    }
}

fn index(opts: &Options) -> String {
    let mut s = format!("TokenPulse {} 本地服务\n", env!("CARGO_PKG_VERSION"));
    if opts.api {
        s.push_str("本地 API：/api/v1/health、/api/v1/summary、/api/v1/quota、/api/v1/live、/api/v1/events\n");
    }
    if opts.proxy {
        s.push_str("API 代理：把客户端的 base URL 设成 http://127.0.0.1:端口/<上游>，例如 /anthropic、/openai\n");
    }
    s
}

/// OTLP/HTTP：`POST /v1/logs`、`/v1/traces`、`/v1/metrics`，protobuf 或 JSON，可以 gzip。
async fn otlp_endpoint(ctx: &Arc<Ctx>, req: Request<Incoming>) -> Response<Body> {
    let path = req.uri().path();
    let signal = match (req.method(), path) {
        (&Method::POST, "/v1/logs") => otlp::Signal::Logs,
        (&Method::POST, "/v1/traces") => otlp::Signal::Traces,
        (&Method::POST, "/v1/metrics") => otlp::Signal::Metrics,
        (&Method::GET, "/") => {
            return text(
                StatusCode::OK,
                "TokenPulse 的 OTLP/HTTP 接收端：POST /v1/logs、/v1/traces、/v1/metrics",
            )
        }
        (_, "/v1/logs" | "/v1/traces" | "/v1/metrics") => {
            return text(StatusCode::METHOD_NOT_ALLOWED, "只接受 POST")
        }
        _ => {
            return text(
                StatusCode::NOT_FOUND,
                "OTLP 的路径是 /v1/logs、/v1/traces、/v1/metrics",
            )
        }
    };
    let ctype = header_main(&req, header::CONTENT_TYPE);
    let json = match ctype.as_str() {
        "application/json" => true,
        "application/x-protobuf" | "application/protobuf" => false,
        _ => {
            return otlp_reject(
                ctx,
                false,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Content-Type 要是 application/x-protobuf 或 application/json（不支持 gRPC）",
            )
        }
    };
    let gzip = match header_main(&req, header::CONTENT_ENCODING).as_str() {
        "" | "identity" => false,
        "gzip" => true,
        _ => {
            return otlp_reject(
                ctx,
                json,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "只支持 gzip 压缩",
            )
        }
    };
    let body = match Limited::new(req.into_body(), otlp::MAX_BODY)
        .collect()
        .await
    {
        Ok(c) => c.to_bytes(),
        Err(e) if e.is::<LengthLimitError>() => {
            return otlp_reject(ctx, json, StatusCode::PAYLOAD_TOO_LARGE, "请求体超过 16 MB")
        }
        Err(_) => return otlp_reject(ctx, json, StatusCode::BAD_REQUEST, "请求体没读完整"),
    };
    let now = now_ms();
    ctx.status().otel.requests += 1;
    let decoded = tokio::task::spawn_blocking(move || {
        otlp::decode(signal, json, gzip, &body).map(|items| (items.len(), otlp::extract(&items)))
    })
    .await;
    let (n, ex) = match decoded {
        Ok(Ok(x)) => x,
        Ok(Err(e)) => {
            return otlp_reject(ctx, json, StatusCode::BAD_REQUEST, &format!("{e:#}"));
        }
        Err(_) => return otlp_reject(ctx, json, StatusCode::INTERNAL_SERVER_ERROR, "解码时出错"),
    };
    {
        let mut st = ctx.status();
        let o = &mut st.otel;
        o.items += n as u64;
        o.used += ex.used;
        o.skipped += ex.skipped;
        o.last_at = Some(now);
        for s in &ex.services {
            // 只认得出用量的那个服务才加计数（一次请求通常只有一个服务）
            let used = if ex.services.len() == 1 { ex.used } else { 0 };
            touch_seen(&mut o.services, s, used, now);
        }
    }
    if !ex.records.is_empty() {
        let (done, wait) = oneshot::channel();
        let sent = ctx.ingest.send(Ingest {
            source: "otel",
            records: ex.records,
            done: Some(done),
        });
        let res = match sent {
            Ok(()) => wait.await.unwrap_or_else(|_| Err("写入线程已停止".into())),
            Err(_) => Err("写入线程已停止".into()),
        };
        if let Err(e) = res {
            // 503：导出端会稍后重试
            let mut resp = otlp_status(json, StatusCode::SERVICE_UNAVAILABLE, &e);
            resp.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
            return resp;
        }
    }
    // 成功：Export*ServiceResponse，没有字段（protobuf 是空的，JSON 是 {}）
    let (body, ct) = if json {
        (Bytes::from_static(b"{}"), "application/json")
    } else {
        (Bytes::new(), "application/x-protobuf")
    };
    let mut resp = Response::new(full(body));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
    resp
}

fn otlp_reject(ctx: &Ctx, json: bool, status: StatusCode, msg: &str) -> Response<Body> {
    {
        let mut st = ctx.status();
        st.otel.rejected += 1;
        st.otel.last_error = Some(msg.chars().take(300).collect());
        st.otel.last_at = Some(now_ms());
    }
    otlp_status(json, status, msg)
}

/// 失败响应：google.rpc.Status，编码同请求
fn otlp_status(json: bool, status: StatusCode, msg: &str) -> Response<Body> {
    // gRPC 状态码：INVALID_ARGUMENT 3、RESOURCE_EXHAUSTED 8、UNAVAILABLE 14、INTERNAL 13
    let code = match status {
        StatusCode::SERVICE_UNAVAILABLE => 14,
        StatusCode::PAYLOAD_TOO_LARGE => 8,
        StatusCode::INTERNAL_SERVER_ERROR => 13,
        _ => 3,
    };
    let (body, ct) = if json {
        (
            Bytes::from(serde_json::json!({ "code": code, "message": msg }).to_string()),
            "application/json",
        )
    } else {
        (
            Bytes::from(otlp::pb_status(code, msg)),
            "application/x-protobuf",
        )
    };
    let mut resp = Response::new(full(body));
    *resp.status_mut() = status;
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
    resp
}

/// 头的主值，小写、去掉 `;` 后面的参数。
fn header_main<B>(req: &Request<B>, name: header::HeaderName) -> String {
    req.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

pub(crate) fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(crate) fn text(status: StatusCode, msg: &str) -> Response<Body> {
    let mut resp = Response::new(full(format!("{msg}\n")));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp
}

pub(crate) fn json<T: Serialize>(status: StatusCode, v: &T) -> Response<Body> {
    match serde_json::to_vec(v) {
        Ok(b) => {
            let mut resp = Response::new(full(b));
            *resp.status_mut() = status;
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        Err(e) => text(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("序列化失败：{e}"),
        ),
    }
}

/// 写线程：攒 100 毫秒，按来源分组入库。数据库忙（采集线程首次导入时会长时间占着写锁）就等一会儿重试。
fn writer(rx: mpsc::Receiver<Ingest>, mut store: Store, hooks: &Hooks, status: &Mutex<Status>) {
    while let Ok(first) = rx.recv() {
        let mut items = vec![first];
        let until = Instant::now() + BATCH_WINDOW;
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(x) => items.push(x),
                Err(_) => break,
            }
        }
        let pricing = (hooks.pricing)();
        for source in ["otel", "proxy"] {
            let mut records = Vec::new();
            let mut dones = Vec::new();
            items.retain_mut(|it| {
                if it.source != source {
                    return true;
                }
                records.append(&mut it.records);
                dones.extend(it.done.take());
                false
            });
            if records.is_empty() && dones.is_empty() {
                continue;
            }
            let mut res = store.apply_external(source, &records, &pricing, true);
            for _ in 0..5 {
                if res.is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_secs(2));
                res = store.apply_external(source, &records, &pricing, true);
            }
            match res {
                Ok(st) => {
                    {
                        let mut s = lock(status);
                        s.write_error = None;
                        match source {
                            "otel" => s.otel.merged += st.merged as u64,
                            _ => s.proxied.merged += st.merged as u64,
                        }
                    }
                    if st.new_events + st.updated_events > 0 {
                        (hooks.on_change)(&st);
                    }
                    for d in dones {
                        let _ = d.send(Ok(()));
                    }
                }
                Err(e) => {
                    let msg = format!("写入数据库失败：{e:#}");
                    lock(status).write_error = Some(msg.clone());
                    for d in dones {
                        let _ = d.send(Err(msg.clone()));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpStream;

    #[test]
    fn host_header_must_be_local() {
        assert!(host_ok("127.0.0.1:4318", 4318));
        assert!(host_ok("localhost:4318", 4318));
        assert!(host_ok("LOCALHOST", 4318));
        assert!(host_ok("[::1]:4318", 4318));
        assert!(!host_ok("127.0.0.1:9999", 4318));
        assert!(!host_ok("evil.example:4318", 4318));
        assert!(!host_ok("127.0.0.1.nip.io:4318", 4318));
        assert!(!host_ok("", 4318));
        assert!(!host_ok("[::1", 4318));
    }

    /// 发一个 HTTP/1.1 请求，返回（状态码, 响应体）。
    pub(crate) fn http(port: u16, raw: &[u8]) -> (u16, Vec<u8>) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(raw).unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let head_end = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("响应头不完整");
        let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
        let code = head
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
            .unwrap_or(0);
        let mut body = buf[head_end + 4..].to_vec();
        if head
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
        {
            body = dechunk(&body);
        }
        (code, body)
    }

    fn dechunk(mut b: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let Some(i) = b.windows(2).position(|w| w == b"\r\n") else {
                return out;
            };
            let n = usize::from_str_radix(std::str::from_utf8(&b[..i]).unwrap().trim(), 16)
                .unwrap_or(0);
            if n == 0 {
                return out;
            }
            out.extend_from_slice(&b[i + 2..i + 2 + n]);
            b = &b[i + 2 + n + 2..];
        }
    }

    pub(crate) fn free_port() -> u16 {
        StdListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    pub(crate) fn test_hooks() -> (Hooks, Arc<Mutex<usize>>) {
        let changes = Arc::new(Mutex::new(0usize));
        let c = Arc::clone(&changes);
        let pricing = Arc::new(Pricing::builtin());
        (
            Hooks {
                pricing: Box::new(move || Arc::clone(&pricing)),
                settings: Box::new(Settings::default),
                on_change: Box::new(move |st| *lock(&c) += st.new_events),
            },
            changes,
        )
    }

    fn post(port: u16, path: &str, ctype: &str, extra: &str, body: &[u8]) -> Vec<u8> {
        let mut raw = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: {ctype}\r\n{extra}\
             Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        raw.extend_from_slice(body);
        raw
    }

    #[test]
    fn otlp_end_to_end_and_log_wins() {
        let dir = std::env::temp_dir().join(format!("tp-server-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let _ = std::fs::remove_file(&db);
        let (otlp_port, http_port) = (free_port(), free_port());
        let (hooks, changes) = test_hooks();
        let server = Server::start(
            &db,
            Options {
                otlp: Some(otlp_port),
                http: http_port,
                api: true,
                proxy: false,
            },
            hooks,
        )
        .unwrap();
        let st = server.status();
        assert!(st.otlp.listening && st.http.listening, "{st:?}");

        // 同一个端口再开一个：报"被占用"，不算失败
        let (hooks2, _) = test_hooks();
        let second = Server::start(
            &db,
            Options {
                otlp: Some(otlp_port),
                http: free_port(),
                api: false,
                proxy: false,
            },
            hooks2,
        )
        .unwrap();
        let st2 = second.status();
        assert!(!st2.otlp.listening);
        assert!(st2.otlp.error.unwrap().contains("占用"));
        drop(second);

        // protobuf：入库
        let body = otlp::tests::claude_logs_pb("claude-code", "req_a", "s1", 100);
        let (code, resp) = http(
            otlp_port,
            &post(otlp_port, "/v1/logs", "application/x-protobuf", "", &body),
        );
        assert_eq!(code, 200);
        assert!(resp.is_empty());
        // 重发（导出端重试）：不重复计数
        let (code, _) = http(
            otlp_port,
            &post(otlp_port, "/v1/logs", "application/x-protobuf", "", &body),
        );
        assert_eq!(code, 200);
        assert_eq!(*lock(&changes), 1);

        // 网页发来的请求、Host 不对的请求：拒绝
        let (code, _) = http(
            otlp_port,
            &post(
                otlp_port,
                "/v1/logs",
                "application/x-protobuf",
                "Origin: https://evil.example\r\n",
                &body,
            ),
        );
        assert_eq!(code, 403);
        let raw = format!(
            "GET /api/v1/health HTTP/1.1\r\nHost: evil.example:{http_port}\r\nConnection: close\r\n\r\n"
        );
        assert_eq!(http(http_port, raw.as_bytes()).0, 403);

        // 坏数据：400，带原因；不认识的类型：415
        let (code, resp) = http(
            otlp_port,
            &post(otlp_port, "/v1/logs", "application/json", "", b"{oops"),
        );
        assert_eq!(code, 400);
        assert!(String::from_utf8_lossy(&resp).contains("\"code\":3"));
        let (code, _) = http(
            otlp_port,
            &post(otlp_port, "/v1/logs", "text/plain", "", b"hi"),
        );
        assert_eq!(code, 415);
        // 指标：收下不用
        let (code, resp) = http(
            otlp_port,
            &post(otlp_port, "/v1/metrics", "application/json", "", b"{}"),
        );
        assert_eq!((code, resp.as_slice()), (200, &b"{}"[..]));

        let st = server.status();
        assert_eq!(st.otel.used, 2);
        assert_eq!(st.otel.rejected, 2);
        assert_eq!(st.otel.services[0].name, "claude-code");

        // 本地 API
        let raw = format!(
            "GET /api/v1/summary HTTP/1.1\r\nHost: localhost:{http_port}\r\nConnection: close\r\n\r\n"
        );
        let (code, resp) = http(http_port, raw.as_bytes());
        assert_eq!(code, 200);
        let v: serde_json::Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
        assert!(v["today"]["requests"].is_i64());
        let raw = format!(
            "GET /api/v1/events?limit=5&since=0 HTTP/1.1\r\nHost: 127.0.0.1:{http_port}\r\nConnection: close\r\n\r\n"
        );
        let (code, resp) = http(http_port, raw.as_bytes());
        assert_eq!(code, 200);
        let v: serde_json::Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 1);
        assert_eq!(v[0]["key"], "cc-otel:req_a");
        // 代理没开
        let raw = format!(
            "POST /anthropic/v1/messages HTTP/1.1\r\nHost: 127.0.0.1:{http_port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        assert_eq!(http(http_port, raw.as_bytes()).0, 404);
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
