//! Codex CLI 适配器：读取 `$CODEX_HOME/sessions`（默认 `~/.codex/sessions`）下的
//! `YYYY/MM/DD/rollout-<时间>-<会话 ID>.jsonl`，以及归档目录 `archived_sessions`。
//!
//! 格式按 Codex 公开源码（codex-rs 的 protocol / rollout）实现，**还没有用真实日志核对过**。
//! 每行是 `{timestamp, type, payload}`，只解析三种行，其余（对话内容、工具调用）预过滤掉不解析：
//! - `session_meta`：`payload.id` 是会话 ID，`payload.cwd` 是工作目录
//! - `turn_context`：每轮开始时写，`payload.model` 是这一轮的模型，`payload.cwd` 是工作目录
//! - `event_msg` 且 `payload.type = token_count`：
//!   - `payload.info.total_token_usage` 是会话累计用量，`last_token_usage` 是这一次请求的用量；
//!     `info` 可能为 null（只报额度）
//!   - `payload.rate_limits.primary / secondary`：`{used_percent, window_minutes, resets_at}`，
//!     `resets_at` 是 Unix 秒；旧版本是 `resets_in_seconds`（相对这一行的时间）
//!
//! token 换算（OpenAI 的 input_tokens 含缓存命中，output_tokens 含推理）：
//! 输入 = input_tokens − cached_input_tokens，缓存读 = cached_input_tokens，
//! 输出 = output_tokens，推理 = reasoning_output_tokens（只展示）。
//!
//! 去重：只报额度时 Codex 会把同样的累计用量再写一遍，累计值没变就跳过；
//! 去重键是 `codex:<会话>:<累计 total>:<本次 total>`，会话日志被复制（fork）时也不会重复计数。
//! 额度每报一次记一条额度记录（`status = reported`，百分比原样存 0–100）。

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use memchr::memmem::Finder;
use serde::Deserialize;

use super::{
    env_path, home_dir, AdapterInfo, AgentAdapter, FileCtx, QuotaEvent, RawUsage, Record, Tokens,
};
use crate::util::parse_ts_ms;

pub const ID: &str = "codex";

static TOKEN_COUNT: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"token_count\""));
static TURN_CONTEXT: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"turn_context\""));
static SESSION_META: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"session_meta\""));

pub struct Codex {
    roots: Vec<PathBuf>,
}

impl Codex {
    /// `roots` 为空时自动发现。
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self { roots }
    }
}

fn default_roots() -> Vec<PathBuf> {
    let mut homes = Vec::new();
    if let Some(dir) = env_path("CODEX_HOME") {
        homes.push(dir);
    }
    if let Some(home) = home_dir() {
        homes.push(home.join(".codex"));
    }
    homes
        .into_iter()
        .flat_map(|h| [h.join("sessions"), h.join("archived_sessions")])
        .collect()
}

impl AgentAdapter for Codex {
    fn id(&self) -> &'static str {
        ID
    }

    fn info(&self) -> AdapterInfo {
        AdapterInfo {
            name: "Codex",
            verified: false,
            candidates: if self.roots.is_empty() {
                default_roots()
            } else {
                self.roots.clone()
            },
            note: "",
        }
    }

    fn classify(&self, root: &Path, path: &Path) -> Option<FileCtx> {
        if path.extension()? != "jsonl" {
            return None;
        }
        path.strip_prefix(root).ok()?;
        let stem = path.file_stem()?.to_str()?;
        let rest = stem.strip_prefix("rollout-")?;
        Some(FileCtx {
            session_id: Some(session_from_name(rest).to_string()),
            ..FileCtx::default()
        })
    }

    fn parse_line(&self, line: &[u8], _offset: u64, ctx: &mut FileCtx, out: &mut Vec<Record>) {
        if TOKEN_COUNT.find(line).is_some() {
            parse_token_count(line, ctx, out);
        } else if TURN_CONTEXT.find(line).is_some() {
            if let Ok(l) = serde_json::from_slice::<TurnLine>(line) {
                if l.kind.as_deref() == Some("turn_context") {
                    if let Some(m) = l.payload.model.filter(|m| !m.is_empty()) {
                        ctx.model = Some(m);
                    }
                    if let Some(c) = l.payload.cwd.filter(|c| !c.is_empty()) {
                        ctx.project = Some(c);
                    }
                }
            }
        } else if SESSION_META.find(line).is_some() {
            if let Ok(l) = serde_json::from_slice::<MetaLine>(line) {
                if l.kind.as_deref() == Some("session_meta") {
                    if let Some(id) = l.payload.id.filter(|s| !s.is_empty()) {
                        ctx.session_id = Some(id);
                    }
                    if let Some(c) = l.payload.cwd.filter(|c| !c.is_empty()) {
                        ctx.project = Some(c);
                    }
                }
            }
        }
    }
}

/// `2025-11-20T10-30-00-<uuid>` 里的会话 ID：最后 36 个字符是 UUID 就取它，否则用整个名字。
fn session_from_name(rest: &str) -> &str {
    if rest.len() > 36 && rest.is_char_boundary(rest.len() - 36) {
        let tail = &rest[rest.len() - 36..];
        let b = tail.as_bytes();
        let shape = b.iter().enumerate().all(|(i, c)| {
            matches!(i, 8 | 13 | 18 | 23) == (*c == b'-') && (*c == b'-' || c.is_ascii_hexdigit())
        });
        if shape && rest.as_bytes()[rest.len() - 37] == b'-' {
            return tail;
        }
    }
    rest
}

#[derive(Deserialize)]
struct MetaLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: MetaPayload,
}

#[derive(Deserialize)]
struct MetaPayload {
    id: Option<String>,
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct TurnLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: TurnPayload,
}

#[derive(Deserialize)]
struct TurnPayload {
    model: Option<String>,
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct EventLine {
    timestamp: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: EventPayload,
}

#[derive(Deserialize)]
struct EventPayload {
    #[serde(rename = "type")]
    kind: Option<String>,
    info: Option<Info>,
    rate_limits: Option<RateLimits>,
}

#[derive(Deserialize)]
struct Info {
    total_token_usage: Option<Usage>,
    last_token_usage: Option<Usage>,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct Usage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cached_input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    reasoning_output_tokens: u64,
    #[serde(default)]
    total_tokens: u64,
}

#[derive(Deserialize)]
struct RateLimits {
    primary: Option<Window>,
    secondary: Option<Window>,
}

#[derive(Deserialize)]
struct Window {
    used_percent: Option<f64>,
    window_minutes: Option<i64>,
    /// Unix 秒
    resets_at: Option<i64>,
    /// 旧版本：相对这一行的秒数
    resets_in_seconds: Option<i64>,
}

fn parse_token_count(line: &[u8], ctx: &mut FileCtx, out: &mut Vec<Record>) {
    let Ok(l) = serde_json::from_slice::<EventLine>(line) else {
        return;
    };
    if l.kind.as_deref() != Some("event_msg") || l.payload.kind.as_deref() != Some("token_count") {
        return;
    }
    let Some(ts) = l.timestamp.as_deref().and_then(parse_ts_ms) else {
        return;
    };
    let session = ctx.session_id.clone().unwrap_or_default();

    if let Some(rl) = &l.payload.rate_limits {
        for (name, w) in [("primary", &rl.primary), ("secondary", &rl.secondary)] {
            let Some(w) = w else { continue };
            let Some(pct) = w.used_percent.filter(|p| p.is_finite()) else {
                continue;
            };
            let resets_at = w
                .resets_at
                .map(|s| s * 1000)
                .or_else(|| w.resets_in_seconds.map(|s| ts + s * 1000));
            out.push(Record::Quota(QuotaEvent {
                agent: ID,
                limit: limit_name(w.window_minutes, name),
                status: "reported".to_string(),
                ts,
                resets_at,
                used_pct: Some(pct),
                window_min: w.window_minutes,
                session_id: Some(session.clone()).filter(|s| !s.is_empty()),
            }));
        }
    }

    let Some(info) = l.payload.info else { return };
    let (Some(total), Some(last)) = (info.total_token_usage, info.last_token_usage) else {
        return;
    };
    // 只报额度时会把同样的累计值再写一遍
    if ctx.last_total == Some(total.total_tokens)
        || last.total_tokens == 0 && last.output_tokens == 0
    {
        return;
    }
    ctx.last_total = Some(total.total_tokens);
    if session.is_empty() {
        return;
    }
    ctx.last_event_ts = Some(ts);
    let cached = last.cached_input_tokens.min(last.input_tokens);
    out.push(Record::Usage(RawUsage {
        agent: ID,
        dedupe_key: format!(
            "codex:{session}:{}:{}",
            total.total_tokens, last.total_tokens
        ),
        ts,
        session_id: session,
        subagent_id: None,
        project: ctx.project.clone(),
        model: ctx.model.clone().unwrap_or_else(|| "unknown".to_string()),
        speed: None,
        service_tier: None,
        inference_geo: None,
        tokens: Tokens {
            input: last.input_tokens - cached,
            output: last.output_tokens,
            reasoning: last.reasoning_output_tokens,
            cache_read: cached,
            ..Tokens::default()
        },
        request_id: None,
    }));
}

/// 窗口长度 → 限额名：300 分钟是 5 小时窗口，10080 分钟是周窗口。
fn limit_name(window_min: Option<i64>, fallback: &str) -> String {
    match window_min {
        Some(300) => "five_hour".to_string(),
        Some(10_080) => "seven_day".to_string(),
        Some(m) if m > 0 => format!("{m}m"),
        _ => fallback.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "0199a213-81c0-7800-8aa1-bbab2a035a53";

    fn run(lines: &[&str]) -> (Vec<Record>, FileCtx) {
        let a = Codex::new(vec![]);
        let mut ctx = FileCtx {
            session_id: Some("from-name".into()),
            ..FileCtx::default()
        };
        let mut out = Vec::new();
        for l in lines {
            a.parse_line(l.as_bytes(), 0, &mut ctx, &mut out);
        }
        (out, ctx)
    }

    fn token_count(ts: &str, total: u64, last_in: u64, cached: u64, out: u64) -> String {
        let last = last_in + out;
        format!(
            r#"{{"timestamp":"{ts}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{total},"cached_input_tokens":0,"output_tokens":0,"reasoning_output_tokens":0,"total_tokens":{total}}},"last_token_usage":{{"input_tokens":{last_in},"cached_input_tokens":{cached},"output_tokens":{out},"reasoning_output_tokens":7,"total_tokens":{last}}},"model_context_window":272000}},"rate_limits":{{"primary":{{"used_percent":12.5,"window_minutes":300,"resets_at":1764505800}},"secondary":{{"used_percent":40.0,"window_minutes":10080,"resets_in_seconds":3600}}}}}}}}"#
        )
    }

    #[test]
    fn session_id_comes_from_the_file_name() {
        let a = Codex::new(vec![]);
        let root = Path::new("/r");
        let ctx = a
            .classify(
                root,
                &root.join(format!(
                    "2025/11/20/rollout-2025-11-20T10-30-00-{SID}.jsonl"
                )),
            )
            .unwrap();
        assert_eq!(ctx.session_id.as_deref(), Some(SID));
        assert!(a
            .classify(root, &root.join("2025/11/20/notes.jsonl"))
            .is_none());
        assert!(a
            .classify(root, &root.join("2025/11/20/rollout-x.json"))
            .is_none());
    }

    #[test]
    fn token_counts_become_usage_and_quota() {
        let meta = format!(
            r#"{{"timestamp":"2025-11-20T10:30:00.000Z","type":"session_meta","payload":{{"id":"{SID}","cwd":"/w/demo","instructions":"…"}}}}"#
        );
        let turn = r#"{"timestamp":"2025-11-20T10:30:01.000Z","type":"turn_context","payload":{"cwd":"/w/demo","model":"gpt-5.1-codex","approval_policy":"on-request"}}"#;
        let user = r#"{"timestamp":"2025-11-20T10:30:01.500Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"\"token_count\" in text"}]}}"#;
        let tc = token_count("2025-11-20T10:30:05.000Z", 1500, 1000, 400, 500);
        // 同一个累计值再写一遍（只更新额度）：不算新请求，额度照记
        let again = token_count("2025-11-20T10:30:06.000Z", 1500, 1000, 400, 500);
        let (out, ctx) = run(&[&meta, turn, user, &tc, &again]);

        let usage: Vec<&RawUsage> = out
            .iter()
            .filter_map(|r| match r {
                Record::Usage(u) => Some(u),
                _ => None,
            })
            .collect();
        assert_eq!(usage.len(), 1);
        let u = usage[0];
        assert_eq!(u.session_id, SID);
        assert_eq!(u.model, "gpt-5.1-codex");
        assert_eq!(u.project.as_deref(), Some("/w/demo"));
        assert_eq!(u.dedupe_key, format!("codex:{SID}:1500:1500"));
        assert_eq!(
            u.tokens,
            Tokens {
                input: 600,
                output: 500,
                reasoning: 7,
                cache_read: 400,
                ..Tokens::default()
            }
        );
        assert_eq!(ctx.last_total, Some(1500));

        let quotas: Vec<&QuotaEvent> = out
            .iter()
            .filter_map(|r| match r {
                Record::Quota(q) => Some(q),
                _ => None,
            })
            .collect();
        assert_eq!(quotas.len(), 4);
        assert_eq!(quotas[0].limit, "five_hour");
        assert_eq!(quotas[0].used_pct, Some(12.5));
        assert_eq!(quotas[0].resets_at, Some(1_764_505_800_000));
        assert_eq!(quotas[1].limit, "seven_day");
        // 旧版本的相对时间：这一行的时间 + 1 小时
        assert_eq!(quotas[1].resets_at, Some(u.ts + 3_600_000));
        assert!(quotas.iter().all(|q| q.status == "reported"));
    }

    #[test]
    fn rate_limits_without_usage_still_count() {
        let l = r#"{"timestamp":"2025-11-20T10:31:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":99.0,"window_minutes":300,"resets_at":1764505800}}}}"#;
        let (out, _) = run(&[l]);
        assert_eq!(out.len(), 1);
        assert!(matches!(&out[0], Record::Quota(q) if q.used_pct == Some(99.0)));
    }
}
