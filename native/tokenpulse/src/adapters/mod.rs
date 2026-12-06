//! 适配器：每种 agent 一个，负责发现数据目录、识别日志文件、把一行日志（或整个 JSON 文件）解析成记录。
//!
//! 新增一种 agent 只需实现 [`AgentAdapter`]；增量读取、去重、计价和存储是公共的。
//! Claude Code 的格式用本机真实日志核对过；Codex、Gemini CLI、OpenCode 是按公开源码实现的，
//! 还没有真实日志可以核对（[`AdapterInfo::verified`] 为假，界面上标"未核对"）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub mod claude_code;
pub mod codex;
pub mod gemini;
pub mod opencode;

use claude_code::ClaudeCode;
use codex::Codex;
use gemini::Gemini;
use opencode::OpenCode;

/// 全部适配器，顺序即界面上的顺序。`claude_roots`：用户指定的 Claude Code 日志目录，空表示自动发现；
/// 其他 agent 总是自动发现。
pub fn all(claude_roots: Vec<PathBuf>) -> Vec<Box<dyn AgentAdapter>> {
    vec![
        Box::new(ClaudeCode::new(claude_roots)),
        Box::new(Codex::new(Vec::new())),
        Box::new(Gemini::new(Vec::new())),
        Box::new(OpenCode::new(Vec::new())),
    ]
}

/// 用户主目录（`$HOME`）。
pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// 非空的环境变量，当作路径。
pub(crate) fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// 适配器的说明，数据源页上显示。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterInfo {
    /// 显示名称，例如 `Claude Code`
    pub name: &'static str,
    /// 日志格式已经用真实日志核对过；否则只是按公开源码实现的
    pub verified: bool,
    /// 会去找的数据目录（用户指定了就只有指定的），不一定存在
    pub candidates: Vec<PathBuf>,
    /// 补充说明（限制、注意事项），没有为空
    pub note: &'static str,
}

/// 候选目录里实际存在的，规范化后去重。
pub fn existing_dirs(agent: &'static str, candidates: Vec<PathBuf>) -> Vec<SourceRoot> {
    let mut out: Vec<SourceRoot> = Vec::new();
    for p in candidates {
        let p = p.canonicalize().unwrap_or(p);
        if p.is_dir() && !out.iter().any(|r| r.path == p) {
            out.push(SourceRoot { agent, path: p });
        }
    }
    out
}

/// 一个数据目录，例如 `~/.claude/projects`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRoot {
    pub agent: &'static str,
    pub path: PathBuf,
}

/// 单个日志文件的解析上下文。增量读取时随游标存进数据库，下次从断点继续。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileCtx {
    /// 文件名（子代理日志取父目录名）给出的会话 ID，行内没有 sessionId 时兜底
    pub session_id: Option<String>,
    /// 子代理日志的子代理 ID
    pub subagent_id: Option<String>,
    /// 最近一次看到的工作目录
    pub project: Option<String>,
    /// 本文件里最近一条用量事件的时间（Unix 毫秒）
    pub last_event_ts: Option<i64>,
    /// 最近一次看到的模型（Codex 的用量行不带模型，取自前面的 turn_context 行）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 上一条用量行的累计 token 数（Codex 会重复写同样的累计值，没变就跳过）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_total: Option<u64>,
}

/// 一次请求的各类 token 数。推理 token 已含在 `output` 里，单独记只为展示。
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write_5m: u64,
    pub cache_write_1h: u64,
    pub web_search: u64,
}

impl Tokens {
    /// 同一请求出现多次时逐项取最大值（流式写入时，后写的行 output 更大）。
    pub fn max_merge(&mut self, o: &Tokens) {
        self.input = self.input.max(o.input);
        self.output = self.output.max(o.output);
        self.reasoning = self.reasoning.max(o.reasoning);
        self.cache_read = self.cache_read.max(o.cache_read);
        self.cache_write_5m = self.cache_write_5m.max(o.cache_write_5m);
        self.cache_write_1h = self.cache_write_1h.max(o.cache_write_1h);
        self.web_search = self.web_search.max(o.web_search);
    }

    /// 逐项相加（汇总多次请求）。
    pub fn add(&mut self, o: &Tokens) {
        self.input += o.input;
        self.output += o.output;
        self.reasoning += o.reasoning;
        self.cache_read += o.cache_read;
        self.cache_write_5m += o.cache_write_5m;
        self.cache_write_1h += o.cache_write_1h;
        self.web_search += o.web_search;
    }

    pub fn cache_write(&self) -> u64 {
        self.cache_write_5m + self.cache_write_1h
    }

    /// 本次请求的输入总量：输入 + 缓存读 + 缓存写（也就是上下文占用）。
    pub fn prompt(&self) -> u64 {
        self.input + self.cache_read + self.cache_write()
    }

    /// 输入总量 + 输出。
    pub fn total(&self) -> u64 {
        self.prompt() + self.output
    }
}

/// 一次模型请求的用量（已解析，未计价）。
#[derive(Debug, Clone, PartialEq)]
pub struct RawUsage {
    pub agent: &'static str,
    /// 去重键：agent 前缀 + message_id + request_id
    pub dedupe_key: String,
    /// Unix 毫秒
    pub ts: i64,
    /// 用户看到的会话；子代理的用量归到父会话
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub project: Option<String>,
    pub model: String,
    pub speed: Option<String>,
    pub service_tier: Option<String>,
    pub inference_geo: Option<String>,
    pub tokens: Tokens,
    /// 服务端给的请求 ID（Anthropic 的 `req_…`）。日志、OTLP、代理三个来源靠它精确去重：
    /// 同一个请求以日志为准，日志里没有的才由 OTLP / 代理补上
    pub request_id: Option<String>,
}

/// agent 自己记录的累计费用快照（Claude Code 的 cost-state 行），用于对账。
#[derive(Debug, Clone, PartialEq)]
pub struct ReportedCost {
    pub agent: &'static str,
    pub session_id: String,
    /// 这一行在文件中的字节偏移，和文件路径一起做主键
    pub line_offset: u64,
    /// 快照的生效时间：同一文件里它之前最后一条用量事件的时间
    pub effective_ts: Option<i64>,
    pub total_cost_usd: f64,
    pub has_unknown_model_cost: Option<bool>,
    pub models: Vec<ReportedModel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportedModel {
    pub model: String,
    pub tokens: Tokens,
    pub cost_usd: f64,
}

/// 会话名称。`rank` 越大越优先（用户自定义标题 > agent 名称）。
#[derive(Debug, Clone, PartialEq)]
pub struct Title {
    pub agent: &'static str,
    pub session_id: String,
    pub title: String,
    pub rank: i64,
}

/// 一条额度记录：Claude Code 被限额拒绝时写下的 `quotaLimits`（限额类型、重置时间）；
/// Codex 这类直接给出已用百分比的 agent，每次报告也记一条（`status = reported`）。
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaEvent {
    pub agent: &'static str,
    /// 限额类型，例如 `five_hour`
    pub limit: String,
    /// `rejected`：这次请求因为限额被拒
    pub status: String,
    /// Unix 毫秒
    pub ts: i64,
    /// 窗口的重置时间（Unix 毫秒）
    pub resets_at: Option<i64>,
    /// 官方给出的已用百分比（0–100），有的话
    pub used_pct: Option<f64>,
    /// 窗口长度（分钟），已知的话
    pub window_min: Option<i64>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Record {
    Usage(RawUsage),
    Reported(ReportedCost),
    Title(Title),
    Quota(QuotaEvent),
}

pub trait AgentAdapter: Send + Sync {
    /// 适配器 ID，例如 `claude-code`
    fn id(&self) -> &'static str;
    /// 名称、格式是否核对过、会去找的目录
    fn info(&self) -> AdapterInfo;
    /// 数据目录：候选目录里实际存在的
    fn discover(&self) -> Vec<SourceRoot> {
        existing_dirs(self.id(), self.info().candidates)
    }
    /// 判断 `root` 下的某个文件是不是本适配器的日志；是的话给出初始上下文
    fn classify(&self, root: &Path, path: &Path) -> Option<FileCtx>;
    /// 解析一行完整的日志（不含换行符）。`offset` 是这一行在文件中的起始字节
    fn parse_line(&self, line: &[u8], offset: u64, ctx: &mut FileCtx, out: &mut Vec<Record>);
    /// 这个文件是不是一整个 JSON 文档（会被原地改写，不是逐行追加）。
    /// 是的话每次变化都从头整个读，交给 [`AgentAdapter::parse_file`]
    fn whole_file(&self, _path: &Path) -> bool {
        false
    }
    /// 解析一整个文件（[`AgentAdapter::whole_file`] 为真时）
    fn parse_file(&self, _bytes: &[u8], _ctx: &mut FileCtx, _out: &mut Vec<Record>) {}
}
