//! API 代理（M3）：客户端把 base URL 改成 `http://127.0.0.1:8787/<上游>`，请求原样转发给上游，
//! 响应边收边转给客户端，同时从响应里读出用量记下来。
//!
//! - 认得的响应：Anthropic Messages、OpenAI Chat Completions 和 Responses、Gemini generateContent，
//!   流式和非流式都行；OpenAI 兼容接口的常见扩展（DeepSeek 的缓存命中数、Moonshot 放在 choices 里的 usage）
//! - 不记录、不保存请求头（包括 API 密钥）、请求体和响应内容，只读响应里的用量、模型名和 ID
//! - 已经在读日志的 agent 走代理时不记：Codex、Gemini CLI、OpenCode 直接跳过；
//!   Claude Code 按请求 ID 去重，以日志为准（响应里没有请求 ID 时也跳过）
//! - 上游只能是 https，或者本机的 http；本机的上游不走系统代理
//! - 各家格式按公开文档实现，没有用真实账号核对过（未核对）

use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use anyhow::{Context as _, Result};
use bytes::Bytes;
use futures_util::Stream;
use http_body_util::{BodyExt, LengthLimitError, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode};
use serde_json::Value;

use super::{text, touch_seen, Body, BoxError, Ctx, Ingest};
use crate::adapters::{RawUsage, Record, Tokens};
use crate::store::settings::Upstream;
use crate::util::{fmt_date, now_ms};

/// 代理记下的用量算在这个 agent 名下
pub const AGENT: &str = "api";
/// 请求体上限
const MAX_REQUEST: usize = 64 << 20;
/// 非流式响应最多读这么多来找用量（再大的就不解析了，照样转发）
const MAX_JSON: usize = 32 << 20;
/// 流式响应一行的上限
const MAX_LINE: usize = 8 << 20;

/// 内置的上游。
pub struct Preset {
    pub id: &'static str,
    pub name: &'static str,
    pub base_url: &'static str,
    /// 流式请求自动加上 `stream_options.include_usage`
    pub include_usage: bool,
}

pub const PRESETS: &[Preset] = &[
    Preset {
        id: "anthropic",
        name: "Anthropic",
        base_url: "https://api.anthropic.com",
        include_usage: false,
    },
    Preset {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com",
        include_usage: true,
    },
    Preset {
        id: "gemini",
        name: "Google Gemini",
        base_url: "https://generativelanguage.googleapis.com",
        include_usage: true,
    },
    Preset {
        id: "deepseek",
        name: "DeepSeek",
        base_url: "https://api.deepseek.com",
        include_usage: true,
    },
    Preset {
        id: "moonshot",
        name: "Moonshot（Kimi）",
        base_url: "https://api.moonshot.cn",
        include_usage: false,
    },
    Preset {
        id: "zhipu",
        name: "智谱 BigModel",
        base_url: "https://open.bigmodel.cn/api/paas",
        include_usage: false,
    },
    Preset {
        id: "dashscope",
        name: "阿里云百炼",
        base_url: "https://dashscope.aliyuncs.com/compatible-mode",
        include_usage: true,
    },
    Preset {
        id: "openrouter",
        name: "OpenRouter",
        base_url: "https://openrouter.ai/api",
        include_usage: false,
    },
];

/// 按路径前缀找上游：自定义的优先。
pub fn resolve(id: &str, custom: &[Upstream]) -> Option<Upstream> {
    if let Some(u) = custom.iter().find(|u| u.id == id) {
        return Some(u.clone());
    }
    PRESETS.iter().find(|p| p.id == id).map(|p| Upstream {
        id: p.id.to_string(),
        base_url: p.base_url.to_string(),
        include_usage: p.include_usage,
    })
}

/// 转发用的 HTTP 客户端：远程上游走系统代理（`HTTPS_PROXY` 等环境变量），本机上游直连。
pub struct Clients {
    remote: reqwest::Client,
    local: reqwest::Client,
}

impl Clients {
    pub fn new() -> Result<Self> {
        let build = |direct: bool| {
            let mut b = reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(20))
                // 长时间的流式响应不设总超时，只防连接卡死
                .read_timeout(Duration::from_secs(600))
                .pool_idle_timeout(Duration::from_secs(90))
                .redirect(reqwest::redirect::Policy::none());
            if direct {
                b = b.no_proxy();
            }
            b.build().context("创建代理的 HTTP 客户端失败")
        };
        Ok(Self {
            remote: build(false)?,
            local: build(true)?,
        })
    }

    fn for_url(&self, url: &reqwest::Url) -> &reqwest::Client {
        if matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
            &self.local
        } else {
            &self.remote
        }
    }
}

/// 逐跳的头：不转发
fn hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// 客户端自报的名字（可选），转发前去掉
const CLIENT_HEADER: &str = "x-tokenpulse-client";

/// 发请求的是谁：已经在读日志的 agent 不记，Claude Code 按请求 ID 去重
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Who {
    Logged,
    ClaudeCode,
    Other,
}

fn who(ua: &str) -> Who {
    let l = ua.to_ascii_lowercase();
    if l.starts_with("claude-cli") || l.contains("claude-code") {
        Who::ClaudeCode
    } else if l.contains("codex")
        || l.contains("geminicli")
        || l.contains("gemini-cli")
        || l.contains("opencode")
    {
        Who::Logged
    } else {
        Who::Other
    }
}

/// 客户端名称（记成项目）：自报的名字，否则 User-Agent 的第一段去掉版本号。
fn client_name(headers: &HeaderMap) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .filter(|c| !c.is_control())
            .take(40)
            .collect::<String>()
            .trim()
            .to_string()
    };
    if let Some(n) = headers
        .get(CLIENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(clean)
        .filter(|n| !n.is_empty())
    {
        return n;
    }
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let first = ua.split_whitespace().next().unwrap_or("");
    let name = match first.rsplit_once('/') {
        Some((n, ver)) if ver.starts_with(|c: char| c.is_ascii_digit()) => n,
        _ => first,
    };
    match clean(name).as_str() {
        "" => "unknown".to_string(),
        "claude-cli" => "Claude Code".to_string(),
        n => n.to_string(),
    }
}

pub(crate) async fn handle(ctx: &Arc<Ctx>, req: Request<Incoming>) -> Response<Body> {
    let settings = (ctx.hooks.settings)();
    let path = req.uri().path();
    let (id, rest) = match path[1..].find('/') {
        Some(i) => (&path[1..=i], &path[i + 1..]),
        None => (&path[1..], ""),
    };
    let Some(up) = resolve(id, &settings.upstreams) else {
        let names: Vec<&str> = PRESETS.iter().map(|p| p.id).collect();
        return text(
            StatusCode::NOT_FOUND,
            &format!(
                "没有叫 {id} 的上游。内置的有 {}；别的可以在数据源页添加",
                names.join("、")
            ),
        );
    };
    let mut target = format!("{}{rest}", up.base_url);
    if let Some(q) = req.uri().query() {
        target.push('?');
        target.push_str(q);
    }
    let Ok(url) = reqwest::Url::parse(&target) else {
        return text(StatusCode::BAD_REQUEST, "转发地址不合法");
    };
    let inject = up.include_usage && rest.ends_with("/chat/completions");

    let (parts, body) = req.into_parts();
    let client = client_name(&parts.headers);
    let who = who(parts
        .headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or(""));
    let body = match Limited::new(body, MAX_REQUEST).collect().await {
        Ok(c) => c.to_bytes(),
        Err(e) if e.is::<LengthLimitError>() => {
            return text(StatusCode::PAYLOAD_TOO_LARGE, "请求体超过 64 MB")
        }
        Err(_) => return text(StatusCode::BAD_REQUEST, "请求体没读完整"),
    };
    let is_json = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("json"));
    let (body, req_model) = if inject && is_json {
        prepare_body(body)
    } else {
        (body, None)
    };

    let mut headers = HeaderMap::new();
    for (k, v) in &parts.headers {
        if hop_by_hop(k)
            || k == header::HOST
            || k == header::CONTENT_LENGTH
            || k == header::ACCEPT_ENCODING
            || k.as_str() == CLIENT_HEADER
        {
            continue;
        }
        headers.append(k.clone(), v.clone());
    }
    // 要读响应里的用量，不要压缩
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );

    let now = now_ms();
    {
        let mut st = ctx.status();
        st.proxied.requests += 1;
        st.proxied.last_at = Some(now);
    }
    let sent = ctx
        .clients
        .for_url(&url)
        .request(parts.method, url)
        .headers(headers)
        .body(body)
        .send()
        .await;
    let resp = match sent {
        Ok(r) => r,
        Err(e) => {
            let msg = format!("连不上上游 {}：{}", up.id, short_error(&e));
            let mut st = ctx.status();
            st.proxied.failed += 1;
            st.proxied.last_error = Some(msg.clone());
            return text(StatusCode::BAD_GATEWAY, &msg);
        }
    };
    let status = resp.status();
    let mut out = Response::builder().status(status);
    for (k, v) in resp.headers() {
        if !hop_by_hop(k) {
            out = out.header(k, v);
        }
    }
    let rh = resp.headers();
    let request_id = ["request-id", "x-request-id"]
        .iter()
        .find_map(|h| rh.get(*h))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200);
    let ctype = rh
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let encoded = rh
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| !v.eq_ignore_ascii_case("identity"));
    let sse = ctype.starts_with("text/event-stream");
    let parser = (status.is_success() && !encoded && (sse || ctype.contains("json")))
        .then(|| Parser::new(sse));
    let tap = Tap {
        inner: Box::pin(resp.bytes_stream()),
        parser,
        meta: Some(Meta {
            ctx: Arc::clone(ctx),
            upstream: up.id,
            client,
            who,
            request_id,
            req_model,
            status,
        }),
    };
    out.body(StreamBody::new(tap).boxed_unsync())
        .unwrap_or_else(|_| text(StatusCode::BAD_GATEWAY, "上游的响应头不合法"))
}

fn short_error(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(inner) = src {
        s = format!("{s}: {inner}");
        src = inner.source();
    }
    s.chars().take(300).collect()
}

/// OpenAI 兼容的流式请求加上 `stream_options.include_usage`，顺便取出请求里的模型名。
fn prepare_body(body: Bytes) -> (Bytes, Option<String>) {
    let Ok(mut v) = serde_json::from_slice::<Value>(&body) else {
        return (body, None);
    };
    let model = v.get("model").and_then(Value::as_str).map(str::to_string);
    if v.get("stream") != Some(&Value::Bool(true)) {
        return (body, model);
    }
    let Some(obj) = v.as_object_mut() else {
        return (body, model);
    };
    let opts = obj
        .entry("stream_options")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Some(opts) = opts.as_object_mut() else {
        return (body, model);
    };
    if opts.contains_key("include_usage") {
        return (body, model);
    }
    opts.insert("include_usage".into(), Value::Bool(true));
    match serde_json::to_vec(&v) {
        Ok(b) => (Bytes::from(b), model),
        Err(_) => (body, model),
    }
}

struct Meta {
    ctx: Arc<Ctx>,
    upstream: String,
    client: String,
    who: Who,
    request_id: Option<String>,
    req_model: Option<String>,
    status: StatusCode,
}

/// 把上游的响应原样转给客户端，同时喂给用量解析器；响应结束（或客户端断开）时记下用量。
struct Tap {
    inner: Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>,
    parser: Option<Parser>,
    meta: Option<Meta>,
}

impl Stream for Tap {
    type Item = Result<Frame<Bytes>, BoxError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = &mut *self;
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(b))) => {
                if let Some(p) = this.parser.as_mut() {
                    p.feed(&b);
                }
                Poll::Ready(Some(Ok(Frame::data(b))))
            }
            Poll::Ready(Some(Err(e))) => {
                this.finish();
                Poll::Ready(Some(Err(Box::new(e))))
            }
            Poll::Ready(None) => {
                this.finish();
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        self.finish();
    }
}

static SEQ: AtomicU64 = AtomicU64::new(0);

impl Tap {
    fn finish(&mut self) {
        let Some(m) = self.meta.take() else {
            return;
        };
        let acc = self.parser.take().map(Parser::finish).unwrap_or_default();
        let now = now_ms();
        let mut st = m.ctx.status();
        let p = &mut st.proxied;
        if !m.status.is_success() {
            p.failed += 1;
            p.last_error = Some(format!("上游 {} 返回 {}", m.upstream, m.status));
            return;
        }
        if !acc.seen || acc.tokens.total() == 0 {
            p.no_usage += 1;
            return;
        }
        let skip = match m.who {
            Who::Logged => true,
            Who::ClaudeCode => m.request_id.is_none(),
            Who::Other => false,
        };
        if skip {
            p.skipped += 1;
            return;
        }
        p.recorded += 1;
        touch_seen(&mut p.clients, &m.client, 1, now);
        drop(st);
        let key = match &acc.id {
            Some(id) => format!("api:{}:{id}", m.upstream),
            None => format!(
                "api:{}:{now}:{}",
                m.upstream,
                SEQ.fetch_add(1, Ordering::Relaxed)
            ),
        };
        let usage = RawUsage {
            agent: AGENT,
            dedupe_key: key,
            ts: now,
            session_id: format!("api:{}:{}:{}", m.upstream, m.client, fmt_date(now)),
            subagent_id: None,
            project: Some(m.client),
            model: acc
                .model
                .or(m.req_model)
                .unwrap_or_else(|| "unknown".to_string()),
            speed: acc.speed,
            service_tier: acc.service_tier,
            inference_geo: acc.inference_geo,
            tokens: acc.tokens,
            request_id: m.request_id,
        };
        let _ = m.ctx.ingest.send(Ingest {
            source: "proxy",
            records: vec![Record::Usage(usage)],
            done: None,
        });
    }
}

/// 从响应里读出的用量。
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Acc {
    pub seen: bool,
    pub model: Option<String>,
    /// 响应 ID（`msg_…`、`chatcmpl-…`、`resp_…`），做去重键
    pub id: Option<String>,
    pub tokens: Tokens,
    pub speed: Option<String>,
    pub service_tier: Option<String>,
    pub inference_geo: Option<String>,
}

/// 用量解析：流式响应逐行看 `data:`，非流式的整个读完再看。
pub struct Parser {
    sse: bool,
    buf: Vec<u8>,
    /// 当前这一行太长，跳到下一个换行
    skipping: bool,
    acc: Acc,
}

impl Parser {
    pub fn new(sse: bool) -> Self {
        Self {
            sse,
            buf: Vec::new(),
            skipping: false,
            acc: Acc::default(),
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) {
        if !self.sse {
            if self.buf.len() + chunk.len() <= MAX_JSON {
                self.buf.extend_from_slice(chunk);
            } else {
                self.skipping = true;
            }
            return;
        }
        let mut rest = chunk;
        while let Some(i) = memchr::memchr(b'\n', rest) {
            if self.skipping {
                self.skipping = false;
            } else {
                self.buf.extend_from_slice(&rest[..i]);
                let line = std::mem::take(&mut self.buf);
                self.line(&line);
            }
            rest = &rest[i + 1..];
        }
        if !self.skipping {
            if self.buf.len() + rest.len() > MAX_LINE {
                self.buf.clear();
                self.skipping = true;
            } else {
                self.buf.extend_from_slice(rest);
            }
        }
    }

    fn line(&mut self, line: &[u8]) {
        let Some(data) = line.strip_prefix(b"data:") else {
            return;
        };
        // 只有带用量的事件才值得解析（内容增量占绝大多数）
        if memchr::memmem::find(data, b"usage").is_none() {
            return;
        }
        if let Ok(v) = serde_json::from_slice::<Value>(data.trim_ascii()) {
            self.acc.absorb(&v);
        }
    }

    pub fn finish(mut self) -> Acc {
        if self.sse {
            if !self.skipping && !self.buf.is_empty() {
                let line = std::mem::take(&mut self.buf);
                self.line(&line);
            }
        } else if !self.skipping {
            if let Ok(v) = serde_json::from_slice::<Value>(&self.buf) {
                self.acc.absorb(&v);
            }
        }
        self.acc
    }
}

fn num(v: &Value, key: &str) -> Option<u64> {
    let x = v.get(key)?;
    x.as_u64()
        .or_else(|| x.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
}

fn ptr_num(v: &Value, p: &str) -> Option<u64> {
    v.pointer(p).and_then(Value::as_u64)
}

fn string(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl Acc {
    /// 看一个 JSON 对象（整个响应，或者流里的一个事件）。
    pub fn absorb(&mut self, v: &Value) {
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            // Anthropic 流式：开头的 message_start 带输入用量，结尾的 message_delta 带累计输出
            "message_start" => {
                if let Some(m) = v.get("message") {
                    self.anthropic(m);
                }
            }
            "message_delta" => {
                if let Some(u) = v.get("usage") {
                    self.anthropic_usage(u);
                }
            }
            "message" => self.anthropic(v),
            // OpenAI Responses 流式：response.completed 等事件里带完整的 response
            _ if kind.starts_with("response.") => {
                if let Some(r) = v.get("response") {
                    self.responses(r);
                }
            }
            _ => {
                if v.get("object").and_then(Value::as_str) == Some("response") {
                    self.responses(v);
                } else if let Some(u) = v.get("usageMetadata") {
                    self.gemini(v, u);
                } else {
                    self.chat(v);
                }
            }
        }
    }

    fn anthropic(&mut self, m: &Value) {
        if let Some(model) = string(m, "model") {
            self.model = Some(model);
        }
        if let Some(id) = string(m, "id") {
            self.id = Some(id);
        }
        if let Some(u) = m.get("usage") {
            self.anthropic_usage(u);
        }
    }

    /// Anthropic 的 usage：`input_tokens` 不含缓存读写，同 Claude Code 日志。
    /// message_delta 里的数是累计值，逐项取最大。
    fn anthropic_usage(&mut self, u: &Value) {
        if !u.is_object() {
            return;
        }
        let total_w = num(u, "cache_creation_input_tokens").unwrap_or(0);
        let w5 = ptr_num(u, "/cache_creation/ephemeral_5m_input_tokens").unwrap_or(0);
        let w1 = ptr_num(u, "/cache_creation/ephemeral_1h_input_tokens").unwrap_or(0);
        let t = Tokens {
            input: num(u, "input_tokens").unwrap_or(0),
            output: num(u, "output_tokens").unwrap_or(0),
            cache_read: num(u, "cache_read_input_tokens").unwrap_or(0),
            cache_write_5m: w5 + total_w.saturating_sub(w5 + w1),
            cache_write_1h: w1,
            web_search: ptr_num(u, "/server_tool_use/web_search_requests").unwrap_or(0),
            ..Tokens::default()
        };
        self.tokens.max_merge(&t);
        for (key, slot) in [
            ("speed", &mut self.speed),
            ("service_tier", &mut self.service_tier),
            ("inference_geo", &mut self.inference_geo),
        ] {
            if let Some(s) = string(u, key) {
                *slot = Some(s);
            }
        }
        self.seen = true;
    }

    /// OpenAI Chat Completions：`prompt_tokens` 含缓存命中，这里扣掉。
    /// 流式时只有最后一块带 usage（要 `include_usage`）；Moonshot 放在 `choices[].usage` 里。
    fn chat(&mut self, v: &Value) {
        if let Some(model) = string(v, "model") {
            self.model = Some(model);
        }
        if let Some(id) = string(v, "id") {
            self.id = Some(id);
        }
        let usage = v.get("usage").filter(|u| u.is_object()).or_else(|| {
            v.get("choices")?
                .as_array()?
                .iter()
                .find_map(|c| c.get("usage").filter(|u| u.is_object()))
        });
        let Some(u) = usage else {
            return;
        };
        let (Some(prompt), Some(out)) = (num(u, "prompt_tokens"), num(u, "completion_tokens"))
        else {
            return;
        };
        // 缓存命中：OpenAI 的 prompt_tokens_details，DeepSeek 的 prompt_cache_hit_tokens，Moonshot 的 cached_tokens
        let cached = ptr_num(u, "/prompt_tokens_details/cached_tokens")
            .or_else(|| num(u, "prompt_cache_hit_tokens"))
            .or_else(|| num(u, "cached_tokens"))
            .unwrap_or(0)
            .min(prompt);
        self.tokens = Tokens {
            input: prompt - cached,
            output: out,
            reasoning: ptr_num(u, "/completion_tokens_details/reasoning_tokens")
                .unwrap_or(0)
                .min(out),
            cache_read: cached,
            ..Tokens::default()
        };
        self.seen = true;
    }

    /// OpenAI Responses：`input_tokens` 含缓存命中，这里扣掉。
    fn responses(&mut self, r: &Value) {
        if let Some(model) = string(r, "model") {
            self.model = Some(model);
        }
        if let Some(id) = string(r, "id") {
            self.id = Some(id);
        }
        let Some(u) = r.get("usage").filter(|u| u.is_object()) else {
            return;
        };
        let input = num(u, "input_tokens").unwrap_or(0);
        let out = num(u, "output_tokens").unwrap_or(0);
        let cached = ptr_num(u, "/input_tokens_details/cached_tokens")
            .unwrap_or(0)
            .min(input);
        self.tokens = Tokens {
            input: input - cached,
            output: out,
            reasoning: ptr_num(u, "/output_tokens_details/reasoning_tokens")
                .unwrap_or(0)
                .min(out),
            cache_read: cached,
            ..Tokens::default()
        };
        self.seen = true;
    }

    /// Gemini：换算同 Gemini CLI 适配器（输入 = prompt − cached + 工具，输出 = candidates + thoughts）。
    fn gemini(&mut self, v: &Value, u: &Value) {
        if let Some(model) = string(v, "modelVersion") {
            self.model = Some(model);
        }
        if let Some(id) = string(v, "responseId") {
            self.id = Some(id);
        }
        let prompt = num(u, "promptTokenCount").unwrap_or(0);
        let cached = num(u, "cachedContentTokenCount").unwrap_or(0).min(prompt);
        let thoughts = num(u, "thoughtsTokenCount").unwrap_or(0);
        self.tokens = Tokens {
            input: prompt - cached + num(u, "toolUsePromptTokenCount").unwrap_or(0),
            output: num(u, "candidatesTokenCount").unwrap_or(0) + thoughts,
            reasoning: thoughts,
            cache_read: cached,
            ..Tokens::default()
        };
        self.seen = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::{free_port, http};
    use crate::server::{lock, Hooks, Options, Server};
    use crate::store::settings::Settings;
    use crate::store::Store;
    use std::io::{BufRead, BufReader, Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::Mutex;

    fn parse(sse: bool, chunks: &[&str]) -> Acc {
        let mut p = Parser::new(sse);
        for c in chunks {
            p.feed(c.as_bytes());
        }
        p.finish()
    }

    #[test]
    fn anthropic_stream_split_across_chunks() {
        let acc = parse(
            true,
            &[
                "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-sonnet-4-5\",",
                "\"usage\":{\"input_tokens\":12,\"cache_read_input_tokens\":3000,\"cache_creation_input_tokens\":500,\
                 \"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":500},\"output_tokens\":1}}}\n\n",
                "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hi\"}}\n\n",
                "event: message_delta\r\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":345}}\r\n\r\n",
            ],
        );
        assert!(acc.seen);
        assert_eq!(acc.id.as_deref(), Some("msg_1"));
        assert_eq!(acc.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(
            acc.tokens,
            Tokens {
                input: 12,
                output: 345,
                cache_read: 3000,
                cache_write_1h: 500,
                ..Tokens::default()
            }
        );
    }

    #[test]
    fn openai_shapes() {
        // Chat Completions 非流式（带缓存和推理）
        let acc = parse(
            false,
            &[
                r#"{"id":"chatcmpl-1","object":"chat.completion","model":"gpt-5","usage":{"prompt_tokens":1000,
                "completion_tokens":300,"prompt_tokens_details":{"cached_tokens":800},
                "completion_tokens_details":{"reasoning_tokens":200}}}"#,
            ],
        );
        assert_eq!(
            (
                acc.tokens.input,
                acc.tokens.cache_read,
                acc.tokens.output,
                acc.tokens.reasoning
            ),
            (200, 800, 300, 200)
        );
        // 流式：最后一块带 usage；DeepSeek 的缓存命中字段
        let acc = parse(
            true,
            &[
                "data: {\"id\":\"c2\",\"model\":\"deepseek-chat\",\"choices\":[{\"delta\":{\"content\":\"x\"}}],\"usage\":null}\n\n",
                "data: {\"id\":\"c2\",\"model\":\"deepseek-chat\",\"choices\":[],\"usage\":{\"prompt_tokens\":50,\
                 \"completion_tokens\":7,\"prompt_cache_hit_tokens\":40,\"prompt_cache_miss_tokens\":10}}\n\n",
                "data: [DONE]\n\n",
            ],
        );
        assert_eq!((acc.tokens.input, acc.tokens.cache_read), (10, 40));
        assert_eq!(acc.model.as_deref(), Some("deepseek-chat"));
        // Moonshot：usage 在 choices 里
        let acc = parse(
            true,
            &["data: {\"id\":\"c3\",\"model\":\"kimi-k2\",\"choices\":[{\"finish_reason\":\"stop\",\
               \"usage\":{\"prompt_tokens\":9,\"completion_tokens\":4,\"total_tokens\":13}}]}\n"],
        );
        assert_eq!((acc.tokens.input, acc.tokens.output), (9, 4));
        // Responses 流式
        let acc = parse(
            true,
            &["event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\
               \"object\":\"response\",\"model\":\"gpt-5-codex\",\"usage\":{\"input_tokens\":100,\
               \"input_tokens_details\":{\"cached_tokens\":60},\"output_tokens\":20,\
               \"output_tokens_details\":{\"reasoning_tokens\":5}}}}\n\n"],
        );
        assert_eq!(acc.id.as_deref(), Some("resp_1"));
        assert_eq!(
            (
                acc.tokens.input,
                acc.tokens.cache_read,
                acc.tokens.output,
                acc.tokens.reasoning
            ),
            (40, 60, 20, 5)
        );
        // Gemini
        let acc = parse(
            false,
            &[
                r#"{"candidates":[],"usageMetadata":{"promptTokenCount":900,"cachedContentTokenCount":300,
                "candidatesTokenCount":40,"thoughtsTokenCount":60},"modelVersion":"gemini-2.5-pro","responseId":"g1"}"#,
            ],
        );
        assert_eq!(
            (acc.tokens.input, acc.tokens.cache_read, acc.tokens.output),
            (600, 300, 100)
        );
        // 没有用量
        assert!(!parse(false, &["{\"error\":{\"message\":\"bad\"}}"]).seen);
        assert!(!parse(true, &["data: {\"choices\":[]}\n"]).seen);
    }

    #[test]
    fn include_usage_is_added_only_to_streams() {
        let (b, m) = prepare_body(Bytes::from_static(
            br#"{"model":"gpt-5","stream":true,"messages":[]}"#,
        ));
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["stream_options"]["include_usage"], true);
        assert_eq!(m.as_deref(), Some("gpt-5"));
        let raw = Bytes::from_static(br#"{"model":"gpt-5","stream":false}"#);
        assert_eq!(prepare_body(raw.clone()).0, raw);
        let raw =
            Bytes::from_static(br#"{"stream":true,"stream_options":{"include_usage":false}}"#);
        assert_eq!(prepare_body(raw.clone()).0, raw);
    }

    #[test]
    fn client_names_and_agents() {
        let h = |ua: &str| {
            let mut m = HeaderMap::new();
            m.insert(header::USER_AGENT, HeaderValue::from_str(ua).unwrap());
            m
        };
        assert_eq!(
            client_name(&h("claude-cli/2.1.3 (external, cli)")),
            "Claude Code"
        );
        assert_eq!(client_name(&h("OpenAI/Python 1.99.0")), "OpenAI/Python");
        assert_eq!(client_name(&h("curl/8.5.0")), "curl");
        let mut named = h("curl/8.5.0");
        named.insert(CLIENT_HEADER, HeaderValue::from_static("my-bot"));
        assert_eq!(client_name(&named), "my-bot");
        assert_eq!(who("codex_cli_rs/0.50.0 (Ubuntu)"), Who::Logged);
        assert_eq!(who("GeminiCLI/0.9.0 (linux; x64)"), Who::Logged);
        assert_eq!(who("claude-cli/2.1.3"), Who::ClaudeCode);
        assert_eq!(who("OpenAI/Python 1.99.0"), Who::Other);
    }

    /// 假上游的一个响应：Content-Type、响应体、额外的响应头
    type Canned = (&'static str, String, Vec<(&'static str, String)>);

    /// 假的上游：读一个请求，把请求头和请求体记下来，回一个固定的响应。
    fn fake_upstream(responses: Vec<Canned>) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for (ctype, body, extra) in responses {
                let (mut s, _) = listener.accept().unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut head = String::new();
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    r.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                    head.push_str(&line);
                }
                let mut req_body = vec![0u8; len];
                r.read_exact(&mut req_body).unwrap();
                head.push_str(&String::from_utf8_lossy(&req_body));
                lock(&log).push(head);
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in extra {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str("\r\n");
                resp.push_str(&body);
                s.write_all(resp.as_bytes()).unwrap();
            }
        });
        (port, seen)
    }

    #[test]
    fn proxy_end_to_end() {
        let sse = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_p1\",\
                   \"model\":\"claude-sonnet-4-5\",\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n\
                   event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":90}}\n\n"
            .to_string();
        let chat = r#"{"id":"chatcmpl-p2","model":"gpt-5","usage":{"prompt_tokens":5,"completion_tokens":6}}"#
            .to_string();
        let (up_port, seen) = fake_upstream(vec![
            (
                "text/event-stream",
                sse.clone(),
                vec![("request-id", "req_p1".into())],
            ),
            ("application/json", chat.clone(), vec![]),
            ("application/json", chat.clone(), vec![]),
        ]);
        let dir = std::env::temp_dir().join(format!("tp-proxy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("t.db");
        let _ = std::fs::remove_file(&db);
        let pricing = Arc::new(crate::pipeline::pricing::Pricing::builtin());
        let upstreams = vec![
            Upstream {
                id: "fake".into(),
                base_url: format!("http://127.0.0.1:{up_port}"),
                include_usage: false,
            },
            Upstream {
                id: "fakeoai".into(),
                base_url: format!("http://127.0.0.1:{up_port}/compat"),
                include_usage: true,
            },
        ];
        let hooks = Hooks {
            pricing: Box::new(move || Arc::clone(&pricing)),
            settings: Box::new(move || Settings {
                upstreams: upstreams.clone(),
                ..Settings::default()
            }),
            on_change: Box::new(|_| {}),
        };
        let port = free_port();
        let server = Server::start(
            &db,
            Options {
                otlp: None,
                http: port,
                api: false,
                proxy: true,
            },
            hooks,
        )
        .unwrap();

        // Anthropic 流式：响应原样转发，用量记下
        let body = r#"{"model":"claude-sonnet-4-5","stream":true}"#;
        let raw = format!(
            "POST /fake/v1/messages HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: my-script/1.0\r\n\
             x-api-key: sk-test-not-real\r\nX-TokenPulse-Client: nightly-job\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let (code, resp) = http(port, raw.as_bytes());
        assert_eq!(code, 200);
        assert_eq!(String::from_utf8_lossy(&resp), sse);
        // OpenAI 兼容：路径拼到上游的 base 后面，流式请求加了 include_usage
        let body = r#"{"model":"gpt-5","stream":true}"#;
        let raw = format!(
            "POST /fakeoai/v1/chat/completions?x=1 HTTP/1.1\r\nHost: localhost:{port}\r\nUser-Agent: OpenAI/Python 1.0\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        assert_eq!(http(port, raw.as_bytes()).0, 200);
        // Codex 走代理：不记
        let raw = format!(
            "POST /fake/v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: codex_cli_rs/0.50.0\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n"
        );
        assert_eq!(http(port, raw.as_bytes()).0, 200);
        // 没有这个上游
        let raw = format!(
            "GET /nope/v1/models HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        assert_eq!(http(port, raw.as_bytes()).0, 404);

        let reqs = lock(&seen).clone();
        assert_eq!(reqs.len(), 3);
        let first = reqs[0].to_ascii_lowercase();
        assert!(first.starts_with("post /v1/messages http/1.1"));
        // 密钥照常转给上游；自报名字的头去掉；不要压缩
        assert!(first.contains("x-api-key: sk-test-not-real"));
        assert!(!first.contains("x-tokenpulse-client"));
        assert!(first.contains("accept-encoding: identity"));
        assert!(reqs[1].starts_with("POST /compat/v1/chat/completions?x=1 HTTP/1.1"));
        assert!(reqs[1].contains("\"include_usage\":true"));

        // 写线程攒批：等一会儿再查
        let mut st = server.status();
        for _ in 0..50 {
            if st.proxied.recorded == 2 && st.proxied.skipped == 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            st = server.status();
        }
        assert_eq!(
            (st.proxied.requests, st.proxied.recorded, st.proxied.skipped),
            (3, 2, 1)
        );
        assert_eq!(st.proxied.clients[1].name, "nightly-job");
        drop(server);

        let store = Store::open(&db).unwrap();
        let ev = store.events_since(None, 10).unwrap();
        assert_eq!(ev.len(), 2);
        let a = ev.iter().find(|e| e.key == "api:fake:msg_p1").unwrap();
        assert_eq!(a.agent, "api");
        assert_eq!(a.project.as_deref(), Some("nightly-job"));
        assert_eq!((a.tokens.input, a.tokens.output), (10, 90));
        assert!(a.cost.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
