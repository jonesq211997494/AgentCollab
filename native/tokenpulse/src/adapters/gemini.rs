//! Gemini CLI 适配器：读取 `~/.gemini/tmp/<项目>/chats/` 下的会话记录（`$GEMINI_CLI_HOME/.gemini` 优先）。
//!
//! 格式按 gemini-cli 公开源码实现，**还没有用真实日志核对过**：
//! - `chats/session-*.jsonl`：主会话，逐行追加。第一行是会话信息 `{sessionId, projectHash, startTime, …}`，
//!   之后每条消息一行 `{id, timestamp, type, model, tokens: {input, output, cached, thoughts, tool, total}, …}`；
//!   另有 `$set` / `$patch` / `$rewindTo` 之类的控制行，不涉及用量，忽略
//! - `chats/<父会话>/<子会话>.jsonl`：子代理，用量归到父会话
//! - `chats/session-*.json`：旧版本，整个会话是一个 JSON 文档（`messages` 数组），每次原地改写
//!
//! 只取带 `tokens` 的模型回复（`type = gemini`）。同一条消息可能写多次，按消息 ID 去重、逐项取最大值。
//! token 换算（Gemini 的 input 含缓存命中、不含工具提示；思考 token 按输出价计费）：
//! 输入 = input − cached + tool，缓存读 = cached，输出 = output + thoughts，推理 = thoughts。
//!
//! 项目：日志里没有工作目录。项目目录下有 `.project_root` 文件就取它的内容；
//! 目录名不像哈希（新版用项目短名）就用目录名；否则留空。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use memchr::memmem::Finder;
use serde::Deserialize;

use super::{env_path, home_dir, AdapterInfo, AgentAdapter, FileCtx, RawUsage, Record, Tokens};
use crate::util::parse_ts_ms;

pub const ID: &str = "gemini";

static TOKENS: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"tokens\""));
static SESSION_ID: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(b"\"sessionId\""));

pub struct Gemini {
    roots: Vec<PathBuf>,
    /// 项目目录 → 项目名（每个目录只查一次）
    projects: Mutex<HashMap<PathBuf, Option<String>>>,
}

impl Gemini {
    /// `roots` 为空时自动发现。
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self {
            roots,
            projects: Mutex::new(HashMap::new()),
        }
    }

    fn project_of(&self, dir: &Path) -> Option<String> {
        let mut cache = self.projects.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = cache.get(dir) {
            return p.clone();
        }
        let p = read_project(dir);
        cache.insert(dir.to_path_buf(), p.clone());
        p
    }
}

fn default_roots() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(dir) = env_path("GEMINI_CLI_HOME") {
        v.push(dir.join(".gemini").join("tmp"));
    }
    if let Some(home) = home_dir() {
        v.push(home.join(".gemini").join("tmp"));
    }
    v
}

fn read_project(dir: &Path) -> Option<String> {
    if let Ok(s) = std::fs::read_to_string(dir.join(".project_root")) {
        let s = s.trim();
        if !s.is_empty() && s.len() < 4096 && !s.contains('\n') {
            return Some(s.to_string());
        }
    }
    let name = dir.file_name()?.to_str()?;
    let hashed = name.len() >= 32 && name.bytes().all(|b| b.is_ascii_hexdigit());
    (!hashed).then(|| name.to_string())
}

impl AgentAdapter for Gemini {
    fn id(&self) -> &'static str {
        ID
    }

    fn info(&self) -> AdapterInfo {
        AdapterInfo {
            name: "Gemini CLI",
            verified: false,
            candidates: if self.roots.is_empty() {
                default_roots()
            } else {
                self.roots.clone()
            },
            note: "日志里没有工作目录，项目按 Gemini 的项目目录区分，可能显示为未知项目",
        }
    }

    fn classify(&self, root: &Path, path: &Path) -> Option<FileCtx> {
        let ext = path.extension()?.to_str()?;
        if ext != "jsonl" && ext != "json" {
            return None;
        }
        let rel = path.strip_prefix(root).ok()?;
        let parts = rel
            .iter()
            .map(|c| c.to_str())
            .collect::<Option<Vec<&str>>>()?;
        let (project, session, subagent) = match parts.as_slice() {
            [project, "chats", file] if file.starts_with("session-") => {
                (*project, file.strip_suffix(&format!(".{ext}"))?, None)
            }
            // 子代理只有 JSONL 格式
            [project, "chats", parent, file] if ext == "jsonl" => {
                (*project, *parent, Some(file.strip_suffix(".jsonl")?))
            }
            _ => return None,
        };
        if session.is_empty() || subagent.is_some_and(str::is_empty) {
            return None;
        }
        Some(FileCtx {
            session_id: Some(session.to_string()),
            subagent_id: subagent.map(str::to_string),
            project: self.project_of(&root.join(project)),
            ..FileCtx::default()
        })
    }

    fn parse_line(&self, line: &[u8], _offset: u64, ctx: &mut FileCtx, out: &mut Vec<Record>) {
        if TOKENS.find(line).is_some() {
            if let Ok(m) = serde_json::from_slice::<Message>(line) {
                if let Some(u) = usage_of(&m, ctx) {
                    out.push(Record::Usage(u));
                }
            }
        } else if SESSION_ID.find(line).is_some() && ctx.subagent_id.is_none() {
            // 会话信息行：以文件里的会话 ID 为准（子代理的会话 ID 不覆盖父会话）
            if let Ok(m) = serde_json::from_slice::<Meta>(line) {
                if let Some(id) = m.session_id.filter(|s| !s.is_empty()) {
                    ctx.session_id = Some(id);
                }
            }
        }
    }

    fn whole_file(&self, path: &Path) -> bool {
        path.extension().is_some_and(|x| x == "json")
    }

    fn parse_file(&self, bytes: &[u8], ctx: &mut FileCtx, out: &mut Vec<Record>) {
        let Ok(doc) = serde_json::from_slice::<Doc>(bytes) else {
            return;
        };
        if let Some(id) = doc.session_id.filter(|s| !s.is_empty()) {
            ctx.session_id = Some(id);
        }
        for m in &doc.messages {
            if let Some(u) = usage_of(m, ctx) {
                out.push(Record::Usage(u));
            }
        }
    }
}

#[derive(Deserialize)]
struct Meta {
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct Doc {
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(default)]
    messages: Vec<Message>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    timestamp: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    model: Option<String>,
    tokens: Option<GTokens>,
}

#[derive(Deserialize, Default)]
struct GTokens {
    #[serde(default)]
    input: u64,
    #[serde(default)]
    output: u64,
    #[serde(default)]
    cached: u64,
    #[serde(default)]
    thoughts: u64,
    #[serde(default)]
    tool: u64,
}

fn usage_of(m: &Message, ctx: &mut FileCtx) -> Option<RawUsage> {
    if m.kind.as_deref() != Some("gemini") {
        return None;
    }
    let t = m.tokens.as_ref()?;
    let id = m.id.as_deref().filter(|s| !s.is_empty())?;
    let ts = m.timestamp.as_deref().and_then(parse_ts_ms)?;
    let session = ctx.session_id.clone().filter(|s| !s.is_empty())?;
    let cached = t.cached.min(t.input);
    let tokens = Tokens {
        input: t.input - cached + t.tool,
        output: t.output + t.thoughts,
        reasoning: t.thoughts,
        cache_read: cached,
        ..Tokens::default()
    };
    // 还没收到用量的占位消息
    if tokens.total() == 0 {
        return None;
    }
    if let Some(model) = m.model.as_deref().filter(|s| !s.is_empty()) {
        ctx.model = Some(model.to_string());
    }
    ctx.last_event_ts = Some(ts);
    Some(RawUsage {
        agent: ID,
        dedupe_key: format!("gemini:{session}:{id}"),
        ts,
        session_id: session,
        subagent_id: ctx.subagent_id.clone(),
        project: ctx.project.clone(),
        model: ctx.model.clone().unwrap_or_else(|| "unknown".to_string()),
        speed: None,
        service_tier: None,
        inference_geo: None,
        tokens,
        request_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, ts: &str, input: u64, cached: u64, output: u64, thoughts: u64) -> String {
        format!(
            r#"{{"id":"{id}","timestamp":"{ts}","type":"gemini","content":"…","model":"gemini-2.5-pro","tokens":{{"input":{input},"output":{output},"cached":{cached},"thoughts":{thoughts},"tool":5,"total":0}}}}"#
        )
    }

    #[test]
    fn classifies_sessions_and_subagents() {
        let a = Gemini::new(vec![]);
        let root = Path::new("/nonexistent-gemini-tmp");
        let hash = "a".repeat(64);
        let main = a
            .classify(
                root,
                &root.join(format!("{hash}/chats/session-2025-11-20T10-30-ab12.jsonl")),
            )
            .unwrap();
        assert_eq!(
            main.session_id.as_deref(),
            Some("session-2025-11-20T10-30-ab12")
        );
        assert_eq!(main.project, None); // 哈希目录、没有 .project_root
        let sub = a
            .classify(root, &root.join("my-app/chats/parent-1/child-9.jsonl"))
            .unwrap();
        assert_eq!(sub.session_id.as_deref(), Some("parent-1"));
        assert_eq!(sub.subagent_id.as_deref(), Some("child-9"));
        assert_eq!(sub.project.as_deref(), Some("my-app"));
        let legacy = a
            .classify(root, &root.join("my-app/chats/session-old.json"))
            .unwrap();
        assert_eq!(legacy.session_id.as_deref(), Some("session-old"));
        assert!(a.whole_file(Path::new("x/session-old.json")));
        // 其他文件（例如 logs.json，里面是用户输入）不读
        assert!(a.classify(root, &root.join("my-app/logs.json")).is_none());
        assert!(a
            .classify(root, &root.join("my-app/chats/notes.jsonl"))
            .is_none());
    }

    #[test]
    fn messages_become_usage() {
        let a = Gemini::new(vec![]);
        let mut ctx = FileCtx {
            session_id: Some("session-file".into()),
            ..FileCtx::default()
        };
        let mut out = Vec::new();
        let meta = r#"{"sessionId":"5b3c","projectHash":"abc","startTime":"2025-11-20T10:30:00.000Z","kind":"main"}"#;
        let user = r#"{"id":"u1","timestamp":"2025-11-20T10:30:01.000Z","type":"user","content":"\"tokens\" here"}"#;
        for l in [
            meta.to_string(),
            user.to_string(),
            msg("m1", "2025-11-20T10:30:05.000Z", 1000, 600, 200, 50),
            r#"{"$rewindTo":"m1"}"#.to_string(),
        ] {
            a.parse_line(l.as_bytes(), 0, &mut ctx, &mut out);
        }
        assert_eq!(out.len(), 1);
        let Record::Usage(u) = &out[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(u.session_id, "5b3c");
        assert_eq!(u.dedupe_key, "gemini:5b3c:m1");
        assert_eq!(u.model, "gemini-2.5-pro");
        assert_eq!(
            u.tokens,
            Tokens {
                input: 405,
                output: 250,
                reasoning: 50,
                cache_read: 600,
                ..Tokens::default()
            }
        );
    }

    #[test]
    fn legacy_json_documents() {
        let a = Gemini::new(vec![]);
        let doc = format!(
            r#"{{"sessionId":"old-1","projectHash":"abc","messages":[{},{}]}}"#,
            msg("m1", "2025-06-01T08:00:00Z", 100, 0, 10, 0),
            r#"{"id":"u2","timestamp":"2025-06-01T08:01:00Z","type":"user","content":"hi"}"#
        );
        let mut ctx = FileCtx::default();
        let mut out = Vec::new();
        a.parse_file(doc.as_bytes(), &mut ctx, &mut out);
        assert_eq!(out.len(), 1);
        assert!(
            matches!(&out[0], Record::Usage(u) if u.session_id == "old-1" && u.tokens.input == 105)
        );
    }
}
