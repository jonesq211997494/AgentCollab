//! Claude Code 适配器：读取 `~/.claude/projects` 下的会话日志（JSONL）。
//!
//! 目录结构：
//! - `<项目>/<sessionId>.jsonl`：主会话
//! - `<项目>/<sessionId>/subagents/agent-<id>.jsonl`：子代理，用量归到父会话
//!
//! 取数规则（docs/方案-v1.md §4.3）：
//! - 只取 `type = assistant` 且带 `message.usage` 的行；`model = "<synthetic>"` 是本地生成的错误提示，跳过
//! - 去重键是 `message.id + requestId`：同一条消息会写成多行（每个内容块一行，分叉的会话还会复制），
//!   合并时逐项取最大值
//! - 项目路径取每行的 `cwd`；目录名里的中文被替换成了 `-`，不能反推
//! - `cost-state` 行是 Claude Code 自己的累计费用快照，用于对账。它没有时间戳，
//!   生效时间取同一文件里它之前最后一条用量事件的时间
//! - `custom-title` / `agent-name` 行给出会话名称（前者优先）
//! - 被限额拒绝时，Claude Code 写一条 `<synthetic>` 的错误消息，带 `quotaLimits`
//!   （`rateLimitType: five_hour`、`status: rejected`、`resetsAt` 秒级时间戳），用于估算额度

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use memchr::memmem::Finder;
use serde::Deserialize;

use super::{
    AdapterInfo, AgentAdapter, FileCtx, QuotaEvent, RawUsage, Record, ReportedCost, ReportedModel,
    Title, Tokens,
};
use crate::util::parse_ts_ms;

pub const ID: &str = "claude-code";

// 预过滤：绝大多数行（用户消息、工具结果）不含这些键，直接跳过，不做 JSON 解析。
// JSON 字符串里的引号会转义成 \"，所以正文里出现同样的文字不会误中。
static USAGE: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"usage\""));
static COST_STATE: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"cost-state\""));
static CUSTOM_TITLE: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"custom-title\""));
static AGENT_NAME: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"agent-name\""));
static QUOTA: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"quotaLimits\""));

pub struct ClaudeCode {
    roots: Vec<PathBuf>,
}

impl ClaudeCode {
    /// `roots` 为空时自动发现。
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self { roots }
    }
}

fn default_roots() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        v.push(PathBuf::from(dir).join("projects"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        v.push(home.join(".claude").join("projects"));
        v.push(home.join(".config").join("claude").join("projects"));
    }
    v
}

impl AgentAdapter for ClaudeCode {
    fn id(&self) -> &'static str {
        ID
    }

    fn info(&self) -> AdapterInfo {
        AdapterInfo {
            name: "Claude Code",
            verified: true,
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
        let rel = path.strip_prefix(root).ok()?;
        let parts = rel
            .iter()
            .map(|c| c.to_str())
            .collect::<Option<Vec<&str>>>()?;
        match parts.as_slice() {
            [_project, file] => Some(FileCtx {
                session_id: Some(file.strip_suffix(".jsonl")?.to_string()),
                ..FileCtx::default()
            }),
            [_project, session, "subagents", file] => {
                let stem = file.strip_suffix(".jsonl")?;
                Some(FileCtx {
                    session_id: Some(session.to_string()),
                    subagent_id: Some(stem.strip_prefix("agent-").unwrap_or(stem).to_string()),
                    ..FileCtx::default()
                })
            }
            _ => None,
        }
    }

    fn parse_line(&self, line: &[u8], offset: u64, ctx: &mut FileCtx, out: &mut Vec<Record>) {
        // 额度记录目前只出现在 <synthetic> 错误消息里（没有用量），但同一行也照常检查用量
        if QUOTA.find(line).is_some() {
            if let Some(q) = parse_quota(line, ctx) {
                out.push(Record::Quota(q));
            }
        }
        if USAGE.find(line).is_some() {
            if let Some(u) = parse_usage(line, ctx) {
                out.push(Record::Usage(u));
            }
        } else if COST_STATE.find(line).is_some() {
            if let Some(c) = parse_cost_state(line, offset, ctx) {
                out.push(Record::Reported(c));
            }
        } else if CUSTOM_TITLE.find(line).is_some() || AGENT_NAME.find(line).is_some() {
            if let Some(t) = parse_title(line, ctx) {
                out.push(Record::Title(t));
            }
        }
    }
}

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "requestId")]
    request_id: Option<String>,
    timestamp: Option<String>,
    cwd: Option<String>,
    #[serde(rename = "agentId")]
    agent_id: Option<String>,
    message: Option<Message>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_creation: Option<CacheCreation>,
    output_tokens_details: Option<OutputDetails>,
    server_tool_use: Option<ServerToolUse>,
    speed: Option<String>,
    service_tier: Option<String>,
    inference_geo: Option<String>,
}

#[derive(Deserialize, Default)]
struct CacheCreation {
    ephemeral_5m_input_tokens: Option<u64>,
    ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct OutputDetails {
    thinking_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct ServerToolUse {
    web_search_requests: Option<u64>,
}

/// 缓存写入按 TTL 拆开；老版本日志没有拆分，剩下的部分按 5 分钟档计。
fn split_cache_write(total: u64, w5m: u64, w1h: u64) -> (u64, u64) {
    (w5m + total.saturating_sub(w5m + w1h), w1h)
}

fn parse_usage(line: &[u8], ctx: &mut FileCtx) -> Option<RawUsage> {
    let l: Line = serde_json::from_slice(line).ok()?;
    if l.kind.as_deref() != Some("assistant") {
        return None;
    }
    let msg = l.message?;
    let usage = msg.usage?;
    let model = msg.model?;
    if model == "<synthetic>" {
        return None;
    }
    let message_id = msg.id?;
    let ts = l.timestamp.as_deref().and_then(parse_ts_ms)?;

    if let Some(cwd) = &l.cwd {
        ctx.project = Some(cwd.clone());
    }
    ctx.last_event_ts = Some(ctx.last_event_ts.map_or(ts, |t| t.max(ts)));

    let cc = usage.cache_creation.unwrap_or_default();
    let (w5m, w1h) = split_cache_write(
        usage.cache_creation_input_tokens.unwrap_or(0),
        cc.ephemeral_5m_input_tokens.unwrap_or(0),
        cc.ephemeral_1h_input_tokens.unwrap_or(0),
    );
    let tokens = Tokens {
        input: usage.input_tokens.unwrap_or(0),
        output: usage.output_tokens.unwrap_or(0),
        reasoning: usage
            .output_tokens_details
            .and_then(|d| d.thinking_tokens)
            .unwrap_or(0),
        cache_read: usage.cache_read_input_tokens.unwrap_or(0),
        cache_write_5m: w5m,
        cache_write_1h: w1h,
        web_search: usage
            .server_tool_use
            .and_then(|s| s.web_search_requests)
            .unwrap_or(0),
    };
    let session_id = l.session_id.or_else(|| ctx.session_id.clone())?;
    let request_id = l.request_id.filter(|r| !r.is_empty());
    Some(RawUsage {
        agent: ID,
        dedupe_key: format!(
            "cc:{}:{}",
            message_id,
            request_id.as_deref().unwrap_or_default()
        ),
        request_id,
        ts,
        session_id,
        subagent_id: l.agent_id.or_else(|| ctx.subagent_id.clone()),
        project: l.cwd.or_else(|| ctx.project.clone()),
        model,
        speed: usage.speed,
        service_tier: usage.service_tier,
        inference_geo: usage.inference_geo,
        tokens,
    })
}

#[derive(Deserialize)]
struct CostState {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "totalCostUSD")]
    total_cost_usd: Option<f64>,
    #[serde(rename = "modelUsage")]
    model_usage: Option<BTreeMap<String, ModelUsage>>,
    #[serde(rename = "hasUnknownModelCost")]
    has_unknown_model_cost: Option<bool>,
}

#[derive(Deserialize)]
struct ModelUsage {
    #[serde(rename = "inputTokens")]
    input: Option<u64>,
    #[serde(rename = "outputTokens")]
    output: Option<u64>,
    #[serde(rename = "thinkingTokens")]
    thinking: Option<u64>,
    #[serde(rename = "cacheReadInputTokens")]
    cache_read: Option<u64>,
    #[serde(rename = "cacheCreationInputTokens")]
    cache_write: Option<u64>,
    #[serde(rename = "cacheCreationEphemeral5mInputTokens")]
    cache_write_5m: Option<u64>,
    #[serde(rename = "cacheCreationEphemeral1hInputTokens")]
    cache_write_1h: Option<u64>,
    #[serde(rename = "webSearchRequests")]
    web_search: Option<u64>,
    #[serde(rename = "costUSD")]
    cost_usd: Option<f64>,
}

fn parse_cost_state(line: &[u8], offset: u64, ctx: &FileCtx) -> Option<ReportedCost> {
    let c: CostState = serde_json::from_slice(line).ok()?;
    if c.kind.as_deref() != Some("cost-state") {
        return None;
    }
    let models = c
        .model_usage
        .unwrap_or_default()
        .into_iter()
        .map(|(model, m)| {
            let (w5m, w1h) = split_cache_write(
                m.cache_write.unwrap_or(0),
                m.cache_write_5m.unwrap_or(0),
                m.cache_write_1h.unwrap_or(0),
            );
            ReportedModel {
                model,
                tokens: Tokens {
                    input: m.input.unwrap_or(0),
                    output: m.output.unwrap_or(0),
                    reasoning: m.thinking.unwrap_or(0),
                    cache_read: m.cache_read.unwrap_or(0),
                    cache_write_5m: w5m,
                    cache_write_1h: w1h,
                    web_search: m.web_search.unwrap_or(0),
                },
                cost_usd: m.cost_usd.unwrap_or(0.0),
            }
        })
        .collect();
    Some(ReportedCost {
        agent: ID,
        session_id: c.session_id.or_else(|| ctx.session_id.clone())?,
        line_offset: offset,
        effective_ts: ctx.last_event_ts,
        total_cost_usd: c.total_cost_usd.unwrap_or(0.0),
        has_unknown_model_cost: c.has_unknown_model_cost,
        models,
    })
}

#[derive(Deserialize)]
struct QuotaLine {
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    timestamp: Option<String>,
    #[serde(rename = "quotaLimits")]
    quota: Option<QuotaLimits>,
}

#[derive(Deserialize)]
struct QuotaLimits {
    status: Option<String>,
    /// Unix 秒
    #[serde(rename = "resetsAt")]
    resets_at: Option<i64>,
    #[serde(rename = "rateLimitType")]
    rate_limit_type: Option<String>,
}

fn parse_quota(line: &[u8], ctx: &FileCtx) -> Option<QuotaEvent> {
    let l: QuotaLine = serde_json::from_slice(line).ok()?;
    let q = l.quota?;
    let limit = q.rate_limit_type?;
    let window_min = match limit.as_str() {
        "five_hour" => Some(300),
        "seven_day" | "seven_day_opus" | "seven_day_sonnet" => Some(7 * 24 * 60),
        _ => None,
    };
    Some(QuotaEvent {
        agent: ID,
        limit,
        status: q.status.unwrap_or_else(|| "unknown".into()),
        ts: l.timestamp.as_deref().and_then(parse_ts_ms)?,
        resets_at: q.resets_at.map(|s| s.saturating_mul(1000)),
        used_pct: None,
        window_min,
        session_id: l.session_id.or_else(|| ctx.session_id.clone()),
    })
}

#[derive(Deserialize)]
struct TitleLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "customTitle")]
    custom_title: Option<String>,
    #[serde(rename = "agentName")]
    agent_name: Option<String>,
}

fn parse_title(line: &[u8], ctx: &FileCtx) -> Option<Title> {
    let t: TitleLine = serde_json::from_slice(line).ok()?;
    let (title, rank) = match t.kind.as_deref() {
        Some("custom-title") => (t.custom_title?, 2),
        Some("agent-name") => (t.agent_name?, 1),
        _ => return None,
    };
    let title = title.trim().to_string();
    if title.is_empty() {
        return None;
    }
    Some(Title {
        agent: ID,
        session_id: t.session_id.or_else(|| ctx.session_id.clone())?,
        title,
        rank,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str, ctx: &mut FileCtx) -> Vec<Record> {
        let mut out = Vec::new();
        ClaudeCode::new(vec![]).parse_line(line.as_bytes(), 0, ctx, &mut out);
        out
    }

    #[test]
    fn classifies_main_and_subagent_files() {
        let a = ClaudeCode::new(vec![]);
        let root = Path::new("/r");
        let main = a
            .classify(root, Path::new("/r/-home-demo/abc.jsonl"))
            .unwrap();
        assert_eq!(main.session_id.as_deref(), Some("abc"));
        assert_eq!(main.subagent_id, None);
        let sub = a
            .classify(
                root,
                Path::new("/r/-home-demo/abc/subagents/agent-x1.jsonl"),
            )
            .unwrap();
        assert_eq!(sub.session_id.as_deref(), Some("abc"));
        assert_eq!(sub.subagent_id.as_deref(), Some("x1"));
        assert!(a
            .classify(root, Path::new("/r/-home-demo/notes.txt"))
            .is_none());
        assert!(a.classify(root, Path::new("/r/a/b/c/d.jsonl")).is_none());
    }

    #[test]
    fn skips_tool_results_and_synthetic_messages() {
        let mut ctx = FileCtx::default();
        let user = r#"{"type":"user","sessionId":"s","timestamp":"2026-11-20T08:00:00Z","message":{"role":"user","content":"x"},"toolUseResult":{"usage":{"input_tokens":9,"output_tokens":9}}}"#;
        assert!(parse(user, &mut ctx).is_empty());
        let synthetic = r#"{"type":"assistant","sessionId":"s","requestId":"r","timestamp":"2026-11-20T08:00:00Z","message":{"id":"m","model":"<synthetic>","usage":{"input_tokens":0,"output_tokens":0}}}"#;
        assert!(parse(synthetic, &mut ctx).is_empty());
        assert_eq!(ctx.last_event_ts, None);
    }

    #[test]
    fn parses_quota_rejections_instead_of_skipping_them() {
        let mut ctx = FileCtx {
            session_id: Some("from-file".into()),
            ..FileCtx::default()
        };
        // 被限额拒绝时写的 <synthetic> 消息：没有用量，只有额度信息
        let line = r#"{"type":"assistant","timestamp":"2026-11-23T14:18:41.482Z","message":{"id":"m","model":"<synthetic>","usage":{"input_tokens":0,"output_tokens":0}},"apiError":"usage_limit_reached","quotaLimits":{"status":"rejected","resetsAt":1795447800,"rateLimitType":"five_hour","isUsingOverage":false},"isApiErrorMessage":true}"#;
        let recs = parse(line, &mut ctx);
        assert_eq!(recs.len(), 1);
        let Record::Quota(q) = &recs[0] else {
            panic!("应当解析出额度记录");
        };
        assert_eq!(q.limit, "five_hour");
        assert_eq!(q.status, "rejected");
        assert_eq!(q.resets_at, Some(1_795_447_800_000));
        assert_eq!(q.window_min, Some(300));
        assert_eq!(q.session_id.as_deref(), Some("from-file"));
        // 额度记录不算用量事件，不影响快照的生效时间
        assert_eq!(ctx.last_event_ts, None);
    }

    #[test]
    fn old_logs_without_ttl_split_count_as_5m() {
        let mut ctx = FileCtx::default();
        let line = r#"{"type":"assistant","sessionId":"s","requestId":"r","cwd":"/p","timestamp":"2026-11-20T08:00:00.000Z","message":{"id":"m","model":"claude-opus-4-6","usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation_input_tokens":40}}}"#;
        let recs = parse(line, &mut ctx);
        let Record::Usage(u) = &recs[0] else {
            panic!("应当解析出用量");
        };
        assert_eq!(u.tokens.cache_write_5m, 40);
        assert_eq!(u.tokens.cache_write_1h, 0);
        assert_eq!(u.dedupe_key, "cc:m:r");
        assert_eq!(u.project.as_deref(), Some("/p"));
        assert_eq!(ctx.last_event_ts, Some(u.ts));
    }
}
