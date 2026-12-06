//! OTLP/HTTP 接收（M3）：把 agent 的 OpenTelemetry 遥测里的用量变成 [`Record::Usage`]。
//!
//! 支持 protobuf（`application/x-protobuf`）和 JSON（`application/json`），以及 gzip 压缩。
//! protobuf 只解码用得到的几个字段，手写解码，不引入 protobuf 库。
//!
//! **只取用量字段**：解码时只留下白名单里的属性（模型、token 数、会话 ID、请求 ID 等），
//! 用户邮箱、账号 ID、提示词之类的属性直接丢掉，原始数据不落盘、不打日志。
//!
//! 认哪些数据：
//! - **Claude Code**（`service.name` 是 `claude-code` / `claude-code-desktop`）：`api_request` 事件，
//!   每次 API 请求一条，带 `request_id`。日志里有的请求以日志为准（入库时按请求 ID 去重），
//!   日志里没有的（上下文压缩、后台的小模型调用等）由这里补上
//! - **Gemini CLI、Codex**：日志已经在读，遥测只计数、不入库，避免重复
//! - **其他服务**：按 OpenTelemetry GenAI 语义约定（`gen_ai.usage.input_tokens` 等）的 span 或事件，
//!   以及 Gemini CLI 风格的 `*.api_response` 事件（Qwen Code 等分支），记在"OpenTelemetry"名下，
//!   项目名是服务名

use std::io::Read as _;

use anyhow::{anyhow, bail, Result};
use flate2::read::GzDecoder;
use serde::Deserialize;

use crate::adapters::{RawUsage, Record, Tokens};
use crate::util::{fnv1a, parse_ts_ms};

/// 请求体上限（压缩后）
pub const MAX_BODY: usize = 16 << 20;
/// 解压后的上限
pub const MAX_INFLATED: usize = 64 << 20;

/// OTLP 里记在"OpenTelemetry"名下的用量
pub const AGENT: &str = "otel";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Logs,
    Traces,
    Metrics,
}

/// 属性值（只留标量，数组和嵌套结构都丢掉）。
#[derive(Debug, Clone, PartialEq)]
pub enum Val {
    Str(String),
    Int(i64),
    Double(f64),
    Bool(bool),
}

impl Val {
    fn as_str(&self) -> Option<&str> {
        match self {
            Val::Str(s) => Some(s),
            _ => None,
        }
    }

    /// 非负整数；字符串形式的数字也认（有的 SDK 把数字写成字符串）。
    fn as_u64(&self) -> Option<u64> {
        let x = match self {
            Val::Int(i) => return u64::try_from(*i).ok(),
            Val::Double(d) => *d,
            Val::Str(s) => s.trim().parse::<f64>().ok()?,
            Val::Bool(_) => return None,
        };
        (x.is_finite() && x >= 0.0).then(|| x.round() as u64)
    }
}

/// 一条日志记录或一个 span，只留下需要的东西。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Item {
    /// 资源属性 `service.name`
    pub service: Option<String>,
    /// 日志记录的 `event_name` 或 span 名
    pub name: Option<String>,
    pub attrs: Vec<(String, Val)>,
    /// Unix 毫秒：日志记录的时间（没有就用观测时间），span 的结束时间
    pub time_ms: Option<i64>,
    /// span 的 trace ID + span ID（十六进制）
    pub span_key: Option<String>,
}

impl Item {
    fn get(&self, key: &str) -> Option<&Val> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    fn str(&self, key: &str) -> Option<&str> {
        self.get(key)
            .and_then(Val::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn num(&self, key: &str) -> u64 {
        self.get(key).and_then(Val::as_u64).unwrap_or(0)
    }

    fn has(&self, key: &str) -> bool {
        self.get(key).and_then(Val::as_u64).is_some()
    }

    /// 事件名：`event.name` 属性，没有就用日志记录的 `event_name`，去掉 `claude_code.` 之类的前缀
    fn event(&self) -> Option<&str> {
        let raw = self.str("event.name").or(self.name.as_deref())?;
        Some(raw.rsplit('.').next().unwrap_or(raw))
    }
}

/// 解码时留下的属性：用量相关的标量。其余的（邮箱、账号、提示词、工具参数……）一概不要。
fn keep(key: &str) -> bool {
    matches!(
        key,
        "service.name"
            | "event.name"
            | "event.timestamp"
            | "event.sequence"
            | "session.id"
            | "model"
            | "request_id"
            | "speed"
            | "query_source"
            | "prompt_id"
            | "input_tokens"
            | "output_tokens"
            | "cache_read_tokens"
            | "cache_creation_tokens"
            | "cache_creation_5m_tokens"
            | "cache_creation_1h_tokens"
            | "input_token_count"
            | "output_token_count"
            | "cached_content_token_count"
            | "thoughts_token_count"
            | "tool_token_count"
            | "gen_ai.request.model"
            | "gen_ai.response.model"
            | "gen_ai.response.id"
            | "gen_ai.operation.name"
            | "gen_ai.conversation.id"
            | "gen_ai.provider.name"
            | "gen_ai.system"
    ) || key.starts_with("gen_ai.usage.")
}

/// 解码一个请求体。`json` 为假时是 protobuf；`gzip` 为真时先解压。
pub fn decode(signal: Signal, json: bool, gzip: bool, body: &[u8]) -> Result<Vec<Item>> {
    if signal == Signal::Metrics {
        // 指标不用：只确认是合法的请求体
        return Ok(Vec::new());
    }
    let inflated;
    let body = if gzip {
        let mut out = Vec::new();
        GzDecoder::new(body)
            .take(MAX_INFLATED as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|e| anyhow!("gzip 解压失败：{e}"))?;
        if out.len() > MAX_INFLATED {
            bail!("解压后超过 {} MB", MAX_INFLATED >> 20);
        }
        inflated = out;
        &inflated[..]
    } else {
        body
    };
    match (signal, json) {
        (Signal::Logs, true) => json_logs(body),
        (Signal::Traces, true) => json_traces(body),
        (Signal::Logs, false) => pb_logs(body),
        (Signal::Traces, false) => pb_traces(body),
        (Signal::Metrics, _) => Ok(Vec::new()),
    }
}

/// 认出来的用量和计数。
#[derive(Debug, Default)]
pub struct Extracted {
    pub records: Vec<Record>,
    /// 变成用量记录的条数
    pub used: u64,
    /// 已知 agent 的数据，因为日志已经在读而没有用的条数
    pub skipped: u64,
    /// 出现过的服务名（界面上显示"收到了谁的数据"）
    pub services: Vec<String>,
}

/// 从解码结果里认出用量。
pub fn extract(items: &[Item]) -> Extracted {
    let mut ex = Extracted::default();
    for it in items {
        let service = it.service.as_deref().unwrap_or("unknown_service");
        if !ex.services.iter().any(|s| s == service) {
            ex.services.push(service.to_string());
        }
        let svc = service.to_ascii_lowercase();
        let usage = if svc.starts_with("claude-code") {
            // span（beta 追踪）里也可能有 gen_ai 用量，只认 api_request 事件，免得重复
            if it.span_key.is_none() && it.event() == Some("api_request") {
                claude_request(it)
            } else {
                None
            }
        } else if svc.starts_with("gemini") || svc.contains("codex") {
            if looks_like_usage(it) {
                ex.skipped += 1;
            }
            None
        } else {
            gemini_style(it, service).or_else(|| gen_ai(it, service))
        };
        if let Some(u) = usage {
            ex.used += 1;
            ex.records.push(Record::Usage(u));
        }
    }
    ex
}

fn looks_like_usage(it: &Item) -> bool {
    it.has("input_token_count") || it.has("input_tokens") || it.has("gen_ai.usage.input_tokens")
}

/// 毫秒时间：`event.timestamp`（ISO 8601），否则日志记录自己的时间。
fn time_of(it: &Item) -> Option<i64> {
    it.str("event.timestamp")
        .and_then(parse_ts_ms)
        .or(it.time_ms)
        .filter(|t| *t > 0)
}

/// Claude Code 的 `api_request` 事件。`input_tokens` 不含缓存读写，和日志口径一致。
fn claude_request(it: &Item) -> Option<RawUsage> {
    let session = it.str("session.id")?.to_string();
    let model = it.str("model")?.to_string();
    let ts = time_of(it)?;
    let request_id = it.str("request_id").map(str::to_string);
    let (w5m, w1h) = (
        it.num("cache_creation_5m_tokens"),
        it.num("cache_creation_1h_tokens"),
    );
    // 老版本只有合计；新版本合计和分档都有，分档为 0 时也退回合计（按 5 分钟档计价）
    let (w5m, w1h) = if w5m + w1h == 0 {
        (it.num("cache_creation_tokens"), 0)
    } else {
        (w5m, w1h)
    };
    let tokens = Tokens {
        input: it.num("input_tokens"),
        output: it.num("output_tokens"),
        cache_read: it.num("cache_read_tokens"),
        cache_write_5m: w5m,
        cache_write_1h: w1h,
        ..Tokens::default()
    };
    if tokens.total() == 0 {
        return None;
    }
    let dedupe_key = match &request_id {
        Some(r) => format!("cc-otel:{r}"),
        None => format!(
            "cc-otel:{session}:{ts}:{}",
            it.get("event.sequence")
                .and_then(Val::as_u64)
                .map_or_else(|| format!("{:x}", token_hash(&tokens)), |s| s.to_string())
        ),
    };
    Some(RawUsage {
        agent: crate::adapters::claude_code::ID,
        dedupe_key,
        ts,
        session_id: session,
        subagent_id: None,
        project: None,
        model,
        speed: (it.str("speed") == Some("fast")).then(|| "fast".to_string()),
        service_tier: None,
        inference_geo: None,
        tokens,
        request_id,
    })
}

/// Gemini CLI 风格的 `*.api_response` 事件（Qwen Code 等分支沿用了这套属性）。
/// 换算同 Gemini 适配器：输入 = input − cached + tool，输出 = output + thoughts。
fn gemini_style(it: &Item, service: &str) -> Option<RawUsage> {
    if it.span_key.is_some() || it.event() != Some("api_response") || !it.has("input_token_count") {
        return None;
    }
    let input = it.num("input_token_count");
    let cached = it.num("cached_content_token_count").min(input);
    let thoughts = it.num("thoughts_token_count");
    let tokens = Tokens {
        input: input - cached + it.num("tool_token_count"),
        output: it.num("output_token_count") + thoughts,
        reasoning: thoughts,
        cache_read: cached,
        ..Tokens::default()
    };
    let model = it.str("model").unwrap_or("unknown").to_string();
    external(it, service, model, tokens, None)
}

/// OpenTelemetry GenAI 语义约定：`gen_ai.usage.input_tokens` 含缓存读写，这里扣掉，和其他来源口径一致。
fn gen_ai(it: &Item, service: &str) -> Option<RawUsage> {
    let has_new = it.has("gen_ai.usage.input_tokens") || it.has("gen_ai.usage.output_tokens");
    let has_old = it.has("gen_ai.usage.prompt_tokens") || it.has("gen_ai.usage.completion_tokens");
    if !has_new && !has_old {
        return None;
    }
    // 外层的"调用 agent"、工具调用之类的 span 会汇总子调用的用量，只认模型调用本身
    if let Some(op) = it.str("gen_ai.operation.name") {
        if !matches!(op, "chat" | "text_completion" | "generate_content") {
            return None;
        }
    }
    let (total_in, out) = if has_new {
        (
            it.num("gen_ai.usage.input_tokens"),
            it.num("gen_ai.usage.output_tokens"),
        )
    } else {
        (
            it.num("gen_ai.usage.prompt_tokens"),
            it.num("gen_ai.usage.completion_tokens"),
        )
    };
    let cache_read = it.num("gen_ai.usage.cache_read.input_tokens");
    let cache_write = it.num("gen_ai.usage.cache_creation.input_tokens");
    let tokens = Tokens {
        input: total_in.saturating_sub(cache_read + cache_write),
        output: out,
        reasoning: it.num("gen_ai.usage.reasoning.output_tokens").min(out),
        cache_read,
        cache_write_5m: cache_write,
        ..Tokens::default()
    };
    let model = it
        .str("gen_ai.response.model")
        .or(it.str("gen_ai.request.model"))
        .unwrap_or("unknown")
        .to_string();
    let id = it.str("gen_ai.response.id").map(str::to_string);
    external(it, service, model, tokens, id)
}

/// 记在"OpenTelemetry"名下的一次请求：项目是服务名；会话按对话 ID，没有就按服务和日期。
fn external(
    it: &Item,
    service: &str,
    model: String,
    tokens: Tokens,
    response_id: Option<String>,
) -> Option<RawUsage> {
    if tokens.total() == 0 {
        return None;
    }
    let ts = time_of(it)?;
    let session = it
        .str("gen_ai.conversation.id")
        .or(it.str("session.id"))
        .map(|s| format!("otel:{service}:{s}"))
        .unwrap_or_else(|| {
            let day = chrono::DateTime::from_timestamp_millis(ts)
                .map(|d| {
                    d.with_timezone(&chrono::Local)
                        .format("%Y-%m-%d")
                        .to_string()
                })
                .unwrap_or_default();
            format!("otel:{service}:{day}")
        });
    // 导出端重试时同一批数据会再来一次，键要稳定
    let key = match (&it.span_key, &response_id) {
        (Some(span), _) => format!("otel:{span}"),
        (None, Some(id)) => format!("otel:{service}:{id}"),
        (None, None) => format!(
            "otel:{service}:{session}:{ts}:{:x}",
            token_hash(&tokens) ^ fnv1a(model.as_bytes())
        ),
    };
    Some(RawUsage {
        agent: AGENT,
        dedupe_key: key,
        ts,
        session_id: session,
        subagent_id: None,
        project: Some(service.to_string()),
        model,
        speed: None,
        service_tier: None,
        inference_geo: None,
        tokens,
        request_id: None,
    })
}

fn token_hash(t: &Tokens) -> u64 {
    let s = format!(
        "{}/{}/{}/{}/{}",
        t.input, t.output, t.cache_read, t.cache_write_5m, t.cache_write_1h
    );
    fnv1a(s.as_bytes())
}

fn nanos_to_ms(n: u64) -> Option<i64> {
    (n > 0).then(|| i64::try_from(n / 1_000_000).unwrap_or(i64::MAX))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

// ───────────────────────── JSON ─────────────────────────

/// int64 / fixed64 在 OTLP JSON 里是字符串，也可能是数字
#[derive(Deserialize)]
#[serde(untagged)]
enum JNum {
    S(String),
    N(serde_json::Number),
}

impl JNum {
    fn u64(&self) -> Option<u64> {
        match self {
            JNum::S(s) => s.trim().parse().ok(),
            JNum::N(n) => n.as_u64(),
        }
    }

    fn i64(&self) -> Option<i64> {
        match self {
            JNum::S(s) => s.trim().parse().ok(),
            JNum::N(n) => n.as_i64(),
        }
    }

    fn f64(&self) -> Option<f64> {
        match self {
            JNum::S(s) => s.trim().parse().ok(),
            JNum::N(n) => n.as_f64(),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JAny {
    string_value: Option<String>,
    bool_value: Option<bool>,
    int_value: Option<JNum>,
    double_value: Option<JNum>,
}

impl JAny {
    fn val(self) -> Option<Val> {
        if let Some(s) = self.string_value {
            return Some(Val::Str(s));
        }
        if let Some(b) = self.bool_value {
            return Some(Val::Bool(b));
        }
        if let Some(i) = self.int_value.as_ref().and_then(JNum::i64) {
            return Some(Val::Int(i));
        }
        self.double_value
            .as_ref()
            .and_then(JNum::f64)
            .map(Val::Double)
    }
}

#[derive(Deserialize)]
struct JKv {
    key: String,
    #[serde(default)]
    value: Option<JAny>,
}

fn json_attrs(kvs: Vec<JKv>, out: &mut Vec<(String, Val)>) {
    for kv in kvs {
        if !keep(&kv.key) {
            continue;
        }
        if let Some(v) = kv.value.and_then(JAny::val) {
            out.push((kv.key, v));
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct JResource {
    attributes: Vec<JKv>,
}

fn json_service(r: Option<JResource>) -> Option<String> {
    let mut attrs = Vec::new();
    json_attrs(r?.attributes, &mut attrs);
    attrs.into_iter().find_map(|(k, v)| match v {
        Val::Str(s) if k == "service.name" => Some(s),
        _ => None,
    })
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JLogs {
    resource_logs: Vec<JResourceLogs>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JResourceLogs {
    resource: Option<JResource>,
    scope_logs: Vec<JScopeLogs>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JScopeLogs {
    log_records: Vec<JLogRecord>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JLogRecord {
    time_unix_nano: Option<JNum>,
    observed_time_unix_nano: Option<JNum>,
    attributes: Vec<JKv>,
    event_name: Option<String>,
}

fn json_logs(body: &[u8]) -> Result<Vec<Item>> {
    let req: JLogs = serde_json::from_slice(body).map_err(|e| anyhow!("JSON 格式不对：{e}"))?;
    let mut out = Vec::new();
    for rl in req.resource_logs {
        let service = json_service(rl.resource);
        for sl in rl.scope_logs {
            for lr in sl.log_records {
                let mut it = Item {
                    service: service.clone(),
                    name: lr.event_name.filter(|s| !s.is_empty()),
                    time_ms: lr
                        .time_unix_nano
                        .as_ref()
                        .and_then(JNum::u64)
                        .and_then(nanos_to_ms)
                        .or_else(|| {
                            lr.observed_time_unix_nano
                                .as_ref()
                                .and_then(JNum::u64)
                                .and_then(nanos_to_ms)
                        }),
                    ..Item::default()
                };
                json_attrs(lr.attributes, &mut it.attrs);
                out.push(it);
            }
        }
    }
    Ok(out)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JTraces {
    resource_spans: Vec<JResourceSpans>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JResourceSpans {
    resource: Option<JResource>,
    scope_spans: Vec<JScopeSpans>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JScopeSpans {
    spans: Vec<JSpan>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct JSpan {
    trace_id: String,
    span_id: String,
    name: Option<String>,
    end_time_unix_nano: Option<JNum>,
    attributes: Vec<JKv>,
}

fn json_traces(body: &[u8]) -> Result<Vec<Item>> {
    let req: JTraces = serde_json::from_slice(body).map_err(|e| anyhow!("JSON 格式不对：{e}"))?;
    let mut out = Vec::new();
    for rs in req.resource_spans {
        let service = json_service(rs.resource);
        for ss in rs.scope_spans {
            for sp in ss.spans {
                let mut it = Item {
                    service: service.clone(),
                    name: sp.name,
                    time_ms: sp
                        .end_time_unix_nano
                        .as_ref()
                        .and_then(JNum::u64)
                        .and_then(nanos_to_ms),
                    span_key: Some(format!(
                        "{}{}",
                        sp.trace_id.to_ascii_lowercase(),
                        sp.span_id.to_ascii_lowercase()
                    )),
                    ..Item::default()
                };
                json_attrs(sp.attributes, &mut it.attrs);
                out.push(it);
            }
        }
    }
    Ok(out)
}

// ───────────────────────── protobuf ─────────────────────────

/// protobuf 线格式里的一个字段值。
enum Wire<'a> {
    Varint(u64),
    Fixed64(u64),
    Bytes(&'a [u8]),
    Fixed32,
}

/// 逐个读出消息里的字段（不认识的字段由调用方跳过）。
struct Pb<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Pb<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn byte(&mut self) -> Result<u8> {
        let b = *self
            .buf
            .get(self.pos)
            .ok_or_else(|| anyhow!("protobuf 数据被截断"))?;
        self.pos += 1;
        Ok(b)
    }

    fn varint(&mut self) -> Result<u64> {
        let mut x = 0u64;
        for shift in (0..64).step_by(7) {
            let b = self.byte()?;
            x |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Ok(x);
            }
        }
        bail!("protobuf 变长整数过长")
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|e| *e <= self.buf.len())
            .ok_or_else(|| anyhow!("protobuf 数据被截断"))?;
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn next(&mut self) -> Result<Option<(u64, Wire<'a>)>> {
        if self.pos >= self.buf.len() {
            return Ok(None);
        }
        let key = self.varint()?;
        let wire = match key & 7 {
            0 => Wire::Varint(self.varint()?),
            1 => {
                let b = self.take(8)?;
                let mut a = [0u8; 8];
                a.copy_from_slice(b);
                Wire::Fixed64(u64::from_le_bytes(a))
            }
            2 => {
                let n = usize::try_from(self.varint()?)?;
                Wire::Bytes(self.take(n)?)
            }
            5 => {
                self.take(4)?;
                Wire::Fixed32
            }
            t => bail!("protobuf 线类型 {t} 不支持"),
        };
        Ok(Some((key >> 3, wire)))
    }
}

/// AnyValue：只要标量
fn pb_any(buf: &[u8]) -> Result<Option<Val>> {
    let mut p = Pb::new(buf);
    let mut v = None;
    while let Some((field, w)) = p.next()? {
        v = match (field, w) {
            (1, Wire::Bytes(b)) => std::str::from_utf8(b).ok().map(|s| Val::Str(s.to_string())),
            (2, Wire::Varint(x)) => Some(Val::Bool(x != 0)),
            (3, Wire::Varint(x)) => Some(Val::Int(x as i64)),
            (4, Wire::Fixed64(x)) => Some(Val::Double(f64::from_bits(x))),
            _ => v,
        };
    }
    Ok(v)
}

/// KeyValue：不在白名单里的键直接跳过，值都不解码
fn pb_kv(buf: &[u8], out: &mut Vec<(String, Val)>) -> Result<()> {
    let mut p = Pb::new(buf);
    let mut key: Option<&str> = None;
    let mut value: Option<&[u8]> = None;
    while let Some((field, w)) = p.next()? {
        match (field, w) {
            (1, Wire::Bytes(b)) => key = std::str::from_utf8(b).ok(),
            (2, Wire::Bytes(b)) => value = Some(b),
            _ => {}
        }
    }
    if let (Some(k), Some(v)) = (key, value) {
        if keep(k) {
            if let Some(v) = pb_any(v)? {
                out.push((k.to_string(), v));
            }
        }
    }
    Ok(())
}

/// Resource：只要 `service.name`
fn pb_service(buf: &[u8]) -> Result<Option<String>> {
    let mut p = Pb::new(buf);
    let mut attrs = Vec::new();
    while let Some((field, w)) = p.next()? {
        if let (1, Wire::Bytes(b)) = (field, w) {
            pb_kv(b, &mut attrs)?;
        }
    }
    Ok(attrs.into_iter().find_map(|(k, v)| match v {
        Val::Str(s) if k == "service.name" => Some(s),
        _ => None,
    }))
}

/// ExportLogsServiceRequest → ResourceLogs(1) → ScopeLogs(2) → LogRecord(2)
fn pb_logs(buf: &[u8]) -> Result<Vec<Item>> {
    let mut out = Vec::new();
    let mut req = Pb::new(buf);
    while let Some((field, w)) = req.next()? {
        let (1, Wire::Bytes(rl)) = (field, w) else {
            continue;
        };
        let mut service = None;
        let mut scopes = Vec::new();
        let mut p = Pb::new(rl);
        while let Some((f, w)) = p.next()? {
            match (f, w) {
                (1, Wire::Bytes(b)) => service = pb_service(b)?,
                (2, Wire::Bytes(b)) => scopes.push(b),
                _ => {}
            }
        }
        for sl in scopes {
            let mut p = Pb::new(sl);
            while let Some((f, w)) = p.next()? {
                if let (2, Wire::Bytes(b)) = (f, w) {
                    out.push(pb_log_record(b, service.clone())?);
                }
            }
        }
    }
    Ok(out)
}

fn pb_log_record(buf: &[u8], service: Option<String>) -> Result<Item> {
    let mut it = Item {
        service,
        ..Item::default()
    };
    let (mut time, mut observed) = (None, None);
    let mut p = Pb::new(buf);
    while let Some((f, w)) = p.next()? {
        match (f, w) {
            (1, Wire::Fixed64(t)) => time = nanos_to_ms(t),
            (6, Wire::Bytes(b)) => pb_kv(b, &mut it.attrs)?,
            (11, Wire::Fixed64(t)) => observed = nanos_to_ms(t),
            (12, Wire::Bytes(b)) => {
                it.name = std::str::from_utf8(b)
                    .ok()
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            _ => {}
        }
    }
    it.time_ms = time.or(observed);
    Ok(it)
}

/// ExportTraceServiceRequest → ResourceSpans(1) → ScopeSpans(2) → Span(2)
fn pb_traces(buf: &[u8]) -> Result<Vec<Item>> {
    let mut out = Vec::new();
    let mut req = Pb::new(buf);
    while let Some((field, w)) = req.next()? {
        let (1, Wire::Bytes(rs)) = (field, w) else {
            continue;
        };
        let mut service = None;
        let mut scopes = Vec::new();
        let mut p = Pb::new(rs);
        while let Some((f, w)) = p.next()? {
            match (f, w) {
                (1, Wire::Bytes(b)) => service = pb_service(b)?,
                (2, Wire::Bytes(b)) => scopes.push(b),
                _ => {}
            }
        }
        for ss in scopes {
            let mut p = Pb::new(ss);
            while let Some((f, w)) = p.next()? {
                if let (2, Wire::Bytes(b)) = (f, w) {
                    out.push(pb_span(b, service.clone())?);
                }
            }
        }
    }
    Ok(out)
}

fn pb_span(buf: &[u8], service: Option<String>) -> Result<Item> {
    let mut it = Item {
        service,
        ..Item::default()
    };
    let (mut trace, mut span) = (&[][..], &[][..]);
    let mut p = Pb::new(buf);
    while let Some((f, w)) = p.next()? {
        match (f, w) {
            (1, Wire::Bytes(b)) => trace = b,
            (2, Wire::Bytes(b)) => span = b,
            (5, Wire::Bytes(b)) => it.name = std::str::from_utf8(b).ok().map(str::to_string),
            (8, Wire::Fixed64(t)) => it.time_ms = nanos_to_ms(t),
            (9, Wire::Bytes(b)) => pb_kv(b, &mut it.attrs)?,
            _ => {}
        }
    }
    it.span_key = Some(format!("{}{}", hex(trace), hex(span)));
    Ok(it)
}

/// 失败时的响应体：google.rpc.Status，填 code（字段 1）和 message（字段 2）
pub fn pb_status(code: i32, message: &str) -> Vec<u8> {
    fn varint(out: &mut Vec<u8>, mut n: u64) {
        loop {
            let b = (n & 0x7f) as u8;
            n >>= 7;
            if n == 0 {
                out.push(b);
                return;
            }
            out.push(b | 0x80);
        }
    }
    let mut out = vec![0x08];
    varint(&mut out, code as u64);
    out.push(0x12);
    varint(&mut out, message.len() as u64);
    out.extend_from_slice(message.as_bytes());
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// 测试用的 protobuf 编码器
    #[derive(Default)]
    pub struct Enc(pub Vec<u8>);

    impl Enc {
        fn varint(&mut self, mut n: u64) {
            loop {
                let b = (n & 0x7f) as u8;
                n >>= 7;
                if n == 0 {
                    self.0.push(b);
                    return;
                }
                self.0.push(b | 0x80);
            }
        }
        pub fn bytes(mut self, field: u64, b: &[u8]) -> Self {
            self.varint(field << 3 | 2);
            self.varint(b.len() as u64);
            self.0.extend_from_slice(b);
            self
        }
        pub fn msg(self, field: u64, m: Enc) -> Self {
            self.bytes(field, &m.0)
        }
        pub fn fixed64(mut self, field: u64, x: u64) -> Self {
            self.varint(field << 3 | 1);
            self.0.extend_from_slice(&x.to_le_bytes());
            self
        }
        pub fn uint(mut self, field: u64, x: u64) -> Self {
            self.varint(field << 3);
            self.varint(x);
            self
        }
    }

    pub fn kv_str(k: &str, v: &str) -> Enc {
        Enc::default()
            .bytes(1, k.as_bytes())
            .msg(2, Enc::default().bytes(1, v.as_bytes()))
    }

    pub fn kv_int(k: &str, v: i64) -> Enc {
        Enc::default()
            .bytes(1, k.as_bytes())
            .msg(2, Enc::default().uint(3, v as u64))
    }

    /// 一条 Claude Code 的 api_request 事件（protobuf）
    pub fn claude_logs_pb(service: &str, request_id: &str, session: &str, input: i64) -> Vec<u8> {
        let record = Enc::default()
            .fixed64(1, 1_764_500_000_000_000_000)
            .msg(6, kv_str("event.name", "api_request"))
            .msg(6, kv_str("event.timestamp", "2025-11-30T10:53:20.000Z"))
            .msg(6, kv_str("session.id", session))
            .msg(6, kv_str("user.email", "someone@example.com"))
            .msg(6, kv_str("model", "claude-sonnet-4-5"))
            .msg(6, kv_str("request_id", request_id))
            .msg(6, kv_int("input_tokens", input))
            .msg(6, kv_int("output_tokens", 200))
            .msg(6, kv_str("cache_read_tokens", "3000"))
            .msg(6, kv_int("cache_creation_tokens", 400))
            .msg(6, kv_str("speed", "normal"))
            .bytes(12, b"claude_code.api_request");
        let resource = Enc::default().msg(1, kv_str("service.name", service));
        let rl = Enc::default()
            .msg(1, resource)
            .msg(2, Enc::default().msg(2, record));
        Enc::default().msg(1, rl).0
    }

    #[test]
    fn protobuf_logs_keep_only_usage_fields() {
        let body = claude_logs_pb("claude-code", "req_1", "sess-1", 100);
        let items = decode(Signal::Logs, false, false, &body).unwrap();
        assert_eq!(items.len(), 1);
        let it = &items[0];
        assert_eq!(it.service.as_deref(), Some("claude-code"));
        assert_eq!(it.name.as_deref(), Some("claude_code.api_request"));
        assert_eq!(it.time_ms, Some(1_764_500_000_000));
        // 邮箱之类的属性解码时就丢掉了
        assert!(it.get("user.email").is_none());
        assert_eq!(it.num("cache_read_tokens"), 3000);

        let ex = extract(&items);
        assert_eq!((ex.used, ex.skipped), (1, 0));
        let Record::Usage(u) = &ex.records[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(u.agent, "claude-code");
        assert_eq!(u.dedupe_key, "cc-otel:req_1");
        assert_eq!(u.request_id.as_deref(), Some("req_1"));
        assert_eq!(u.session_id, "sess-1");
        // event.timestamp 优先于日志记录自己的时间
        assert_eq!(u.ts, 1_764_500_000_000);
        assert_eq!(u.speed, None);
        assert_eq!(
            u.tokens,
            Tokens {
                input: 100,
                output: 200,
                cache_read: 3000,
                cache_write_5m: 400,
                ..Tokens::default()
            }
        );
    }

    #[test]
    fn gzip_and_json_logs() {
        let json = r#"{"resourceLogs":[{"resource":{"attributes":[
            {"key":"service.name","value":{"stringValue":"claude-code-desktop"}},
            {"key":"user.email","value":{"stringValue":"someone@example.com"}}]},
          "scopeLogs":[{"scope":{"name":"com.anthropic.claude_code.events"},"logRecords":[
            {"timeUnixNano":"1764500000000000000","body":{"stringValue":"claude_code.api_request"},
             "attributes":[
              {"key":"event.name","value":{"stringValue":"api_request"}},
              {"key":"session.id","value":{"stringValue":"s2"}},
              {"key":"model","value":{"stringValue":"claude-opus-4-6"}},
              {"key":"request_id","value":{"stringValue":"req_2"}},
              {"key":"input_tokens","value":{"intValue":"10"}},
              {"key":"output_tokens","value":{"intValue":20}},
              {"key":"cache_read_tokens","value":{"doubleValue":30}},
              {"key":"cache_creation_5m_tokens","value":{"intValue":"5"}},
              {"key":"cache_creation_1h_tokens","value":{"intValue":"6"}},
              {"key":"cache_creation_tokens","value":{"intValue":"11"}},
              {"key":"speed","value":{"stringValue":"fast"}},
              {"key":"prompt","value":{"stringValue":"secret prompt"}}]},
            {"timeUnixNano":"1764500000000000000","attributes":[
              {"key":"event.name","value":{"stringValue":"user_prompt"}},
              {"key":"session.id","value":{"stringValue":"s2"}}]}]}]}]}"#;
        let mut gz = Vec::new();
        {
            use std::io::Write as _;
            let mut enc = flate2::write::GzEncoder::new(&mut gz, flate2::Compression::fast());
            enc.write_all(json.as_bytes()).unwrap();
        }
        let items = decode(Signal::Logs, true, true, &gz).unwrap();
        assert_eq!(items.len(), 2);
        assert!(items[0].get("prompt").is_none());
        let ex = extract(&items);
        assert_eq!(ex.used, 1);
        assert_eq!(ex.services, vec!["claude-code-desktop".to_string()]);
        let Record::Usage(u) = &ex.records[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(u.speed.as_deref(), Some("fast"));
        assert_eq!(
            (u.tokens.input, u.tokens.output, u.tokens.cache_read),
            (10, 20, 30)
        );
        // 有分档时按分档，不再用合计
        assert_eq!((u.tokens.cache_write_5m, u.tokens.cache_write_1h), (5, 6));

        assert!(decode(Signal::Logs, true, false, b"{not json").is_err());
        assert!(decode(Signal::Logs, false, false, &[0x0a, 0x05, 0x01]).is_err());
        // 空请求合法
        assert!(decode(Signal::Logs, true, false, b"{}").unwrap().is_empty());
    }

    #[test]
    fn other_agents_and_gen_ai_spans() {
        let span = |svc: &str, op: &str, input: i64| {
            let s = Enc::default()
                .bytes(1, &[0xab; 16])
                .bytes(2, &[0xcd; 8])
                .bytes(5, b"chat gpt-5")
                .fixed64(8, 1_764_500_001_000_000_000)
                .msg(9, kv_str("gen_ai.operation.name", op))
                .msg(9, kv_str("gen_ai.response.model", "gpt-5"))
                .msg(9, kv_int("gen_ai.usage.input_tokens", input))
                .msg(9, kv_int("gen_ai.usage.output_tokens", 50))
                .msg(9, kv_int("gen_ai.usage.cache_read.input_tokens", 400))
                .msg(9, kv_str("gen_ai.input.messages", "hello"));
            let rs = Enc::default()
                .msg(1, Enc::default().msg(1, kv_str("service.name", svc)))
                .msg(2, Enc::default().msg(2, s));
            Enc::default().msg(1, rs).0
        };
        let items = decode(Signal::Traces, false, false, &span("my-bot", "chat", 1000)).unwrap();
        let ex = extract(&items);
        assert_eq!(ex.used, 1);
        let Record::Usage(u) = &ex.records[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(u.agent, AGENT);
        assert_eq!(u.project.as_deref(), Some("my-bot"));
        assert_eq!(u.model, "gpt-5");
        assert_eq!((u.tokens.input, u.tokens.cache_read), (600, 400));
        assert!(u.dedupe_key.starts_with("otel:abab"));
        assert!(u.session_id.starts_with("otel:my-bot:"));

        // 外层的 invoke_agent span 汇总了子调用，不算
        let items = decode(
            Signal::Traces,
            false,
            false,
            &span("my-bot", "invoke_agent", 1000),
        )
        .unwrap();
        assert_eq!(extract(&items).used, 0);
        // Claude Code 的 span 不算（以 api_request 事件为准）
        let items = decode(
            Signal::Traces,
            false,
            false,
            &span("claude-code", "chat", 1000),
        )
        .unwrap();
        assert_eq!(extract(&items).used, 0);

        // Gemini CLI 的日志已经在读：遥测只计数
        let gem = r#"{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"gemini-cli"}}]},
          "scopeLogs":[{"logRecords":[{"timeUnixNano":"1764500000000000000","attributes":[
            {"key":"event.name","value":{"stringValue":"gemini_cli.api_response"}},
            {"key":"session.id","value":{"stringValue":"g1"}},
            {"key":"model","value":{"stringValue":"gemini-2.5-pro"}},
            {"key":"input_token_count","value":{"intValue":"900"}},
            {"key":"cached_content_token_count","value":{"intValue":"300"}},
            {"key":"output_token_count","value":{"intValue":"40"}},
            {"key":"thoughts_token_count","value":{"intValue":"60"}},
            {"key":"tool_token_count","value":{"intValue":"5"}}]}]}]}]}"#;
        let items = decode(Signal::Logs, true, false, gem.as_bytes()).unwrap();
        let ex = extract(&items);
        assert_eq!((ex.used, ex.skipped), (0, 1));
        // 同样格式的分支（不读它的日志）：照常记
        let qwen = gem
            .replace("gemini-cli", "qwen-code")
            .replace("gemini_cli.", "qwen-code.");
        let items = decode(Signal::Logs, true, false, qwen.as_bytes()).unwrap();
        let ex = extract(&items);
        assert_eq!(ex.used, 1);
        let Record::Usage(u) = &ex.records[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(
            (
                u.tokens.input,
                u.tokens.cache_read,
                u.tokens.output,
                u.tokens.reasoning
            ),
            (605, 300, 100, 60)
        );
        assert_eq!(u.session_id, "otel:qwen-code:g1");
    }

    #[test]
    fn status_body_is_valid_protobuf() {
        let b = pb_status(3, "坏数据");
        let mut p = Pb::new(&b);
        let Some((1, Wire::Varint(3))) = p.next().unwrap() else {
            panic!("应当是字段 1")
        };
        let Some((2, Wire::Bytes(m))) = p.next().unwrap() else {
            panic!("应当是字段 2")
        };
        assert_eq!(std::str::from_utf8(m).unwrap(), "坏数据");
    }
}
