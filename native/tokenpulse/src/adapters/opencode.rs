//! OpenCode 适配器：读取 `~/.local/share/opencode/storage/` 下的 JSON 存储（`$XDG_DATA_HOME` 优先）。
//!
//! 格式按 opencode 公开源码实现，**还没有用真实日志核对过**：
//! - `storage/message/<会话>/<消息>.json`：一条消息一个文件，生成过程中原地改写。助手消息形如
//!   `{id, sessionID, role: "assistant", time: {created}, modelID, path: {cwd, root},
//!   tokens: {input, output, reasoning, cache: {read, write}}, cost}`
//! - `storage/session/<项目>/<会话>.json`：会话信息 `{id, title, …}`，只取标题
//! - `storage/part/` 里是对话内容，不在数据目录里，不会去读
//!
//! token 换算：opencode 的 input 已扣除缓存命中；它自己算费用时把推理 token 另按输出价计，这里同样计入输出。
//! 同一条消息改写多次时按消息 ID 去重、逐项取最大值。
//! 新版 opencode 改用 SQLite（`opencode.db`）存储，暂不支持。

use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{
    env_path, home_dir, AdapterInfo, AgentAdapter, FileCtx, RawUsage, Record, Title, Tokens,
};

pub const ID: &str = "opencode";

pub struct OpenCode {
    roots: Vec<PathBuf>,
}

impl OpenCode {
    /// `roots` 为空时自动发现。
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self { roots }
    }
}

fn default_roots() -> Vec<PathBuf> {
    let data = env_path("XDG_DATA_HOME").or_else(|| home_dir().map(|h| h.join(".local/share")));
    let Some(storage) = data.map(|d| d.join("opencode").join("storage")) else {
        return Vec::new();
    };
    // 只读消息和会话信息两个目录；对话内容在 part 目录，不碰
    vec![storage.join("message"), storage.join("session")]
}

impl AgentAdapter for OpenCode {
    fn id(&self) -> &'static str {
        ID
    }

    fn info(&self) -> AdapterInfo {
        AdapterInfo {
            name: "OpenCode",
            verified: false,
            candidates: if self.roots.is_empty() {
                default_roots()
            } else {
                self.roots.clone()
            },
            note: "只支持旧版的 JSON 存储；新版改存 SQLite，暂不支持",
        }
    }

    /// `<…>/message/<会话>/<消息>.json` 或 `<…>/session/<项目>/<会话>.json`。
    fn classify(&self, root: &Path, path: &Path) -> Option<FileCtx> {
        if !path.starts_with(root) || path.extension()? != "json" {
            return None;
        }
        let stem = path.file_stem()?.to_str()?;
        let dir = path.parent()?;
        let kind = dir.parent()?.file_name()?.to_str()?;
        let session = match kind {
            "message" => dir.file_name()?.to_str()?,
            "session" => stem,
            _ => return None,
        };
        if session.is_empty() || dir == root {
            return None;
        }
        Some(FileCtx {
            session_id: Some(session.to_string()),
            ..FileCtx::default()
        })
    }

    fn parse_line(&self, _line: &[u8], _offset: u64, _ctx: &mut FileCtx, _out: &mut Vec<Record>) {
        // 全是整文件 JSON，不会逐行读
    }

    fn whole_file(&self, _path: &Path) -> bool {
        true
    }

    fn parse_file(&self, bytes: &[u8], ctx: &mut FileCtx, out: &mut Vec<Record>) {
        let Ok(doc) = serde_json::from_slice::<Doc>(bytes) else {
            return;
        };
        if let Some(role) = doc.role.as_deref() {
            // 消息：只要助手消息（用户消息没有用量）
            if role == "assistant" {
                if let Some(u) = usage_of(doc, ctx) {
                    out.push(Record::Usage(u));
                }
            }
        } else if let Some(title) = doc
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            // 会话信息
            let session = doc.id.or_else(|| ctx.session_id.clone());
            if let Some(session_id) = session.filter(|s| !s.is_empty()) {
                out.push(Record::Title(Title {
                    agent: ID,
                    session_id,
                    title: title.to_string(),
                    rank: 1,
                }));
            }
        }
    }
}

#[derive(Deserialize)]
struct Doc {
    id: Option<String>,
    #[serde(rename = "sessionID")]
    session_id: Option<String>,
    role: Option<String>,
    title: Option<String>,
    #[serde(rename = "modelID")]
    model_id: Option<String>,
    time: Option<Time>,
    path: Option<MsgPath>,
    tokens: Option<OTokens>,
}

#[derive(Deserialize)]
struct Time {
    created: Option<f64>,
}

#[derive(Deserialize)]
struct MsgPath {
    cwd: Option<String>,
    root: Option<String>,
}

#[derive(Deserialize, Default)]
struct OTokens {
    #[serde(default)]
    input: f64,
    #[serde(default)]
    output: f64,
    #[serde(default)]
    reasoning: f64,
    #[serde(default)]
    cache: Cache,
}

#[derive(Deserialize, Default)]
struct Cache {
    #[serde(default)]
    read: f64,
    #[serde(default)]
    write: f64,
}

/// JS 的数字可能是小数、负数或者不合法，统一换成非负整数。
fn count(x: f64) -> u64 {
    if x.is_finite() && x > 0.0 {
        x.round() as u64
    } else {
        0
    }
}

fn usage_of(doc: Doc, ctx: &mut FileCtx) -> Option<RawUsage> {
    let t = doc.tokens?;
    let id = doc.id.filter(|s| !s.is_empty())?;
    let ts = doc.time?.created.filter(|t| t.is_finite() && *t > 0.0)? as i64;
    let session = doc
        .session_id
        .or_else(|| ctx.session_id.clone())
        .filter(|s| !s.is_empty())?;
    let reasoning = count(t.reasoning);
    let tokens = Tokens {
        input: count(t.input),
        output: count(t.output) + reasoning,
        reasoning,
        cache_read: count(t.cache.read),
        cache_write_5m: count(t.cache.write),
        ..Tokens::default()
    };
    // 刚创建、还没收到用量的消息
    if tokens.total() == 0 {
        return None;
    }
    let project = doc
        .path
        .and_then(|p| p.cwd.filter(|s| !s.is_empty()).or(p.root))
        .filter(|s| !s.is_empty() && s != "/");
    ctx.last_event_ts = Some(ts);
    ctx.project = project.clone();
    Some(RawUsage {
        agent: ID,
        dedupe_key: format!("opencode:{id}"),
        ts,
        session_id: session,
        subagent_id: None,
        project,
        model: doc
            .model_id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "unknown".to_string()),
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

    fn parse(a: &OpenCode, json: &str, session: &str) -> Vec<Record> {
        let mut ctx = FileCtx {
            session_id: Some(session.into()),
            ..FileCtx::default()
        };
        let mut out = Vec::new();
        a.parse_file(json.as_bytes(), &mut ctx, &mut out);
        out
    }

    #[test]
    fn classifies_messages_and_sessions() {
        let a = OpenCode::new(vec![]);
        let storage = Path::new("/nonexistent-opencode/storage");
        let msgs = storage.join("message");
        let m = a
            .classify(&msgs, &msgs.join("ses_abc/msg_001.json"))
            .unwrap();
        assert_eq!(m.session_id.as_deref(), Some("ses_abc"));
        let sessions = storage.join("session");
        let s = a
            .classify(&sessions, &sessions.join("proj1/ses_abc.json"))
            .unwrap();
        assert_eq!(s.session_id.as_deref(), Some("ses_abc"));
        // 用整个 storage 做根目录也行；part 目录（对话内容）不认
        assert!(a
            .classify(storage, &msgs.join("ses_abc/msg_001.json"))
            .is_some());
        let part = storage.join("part/msg_001/prt_1.json");
        assert!(a.classify(storage, &part).is_none());
        assert!(a.classify(&msgs, &msgs.join("stray.json")).is_none());
        assert!(a
            .classify(&msgs, &msgs.join("ses_abc/msg_001.txt"))
            .is_none());
        assert!(a.whole_file(Path::new("x.json")));
    }

    #[test]
    fn assistant_messages_become_usage() {
        let a = OpenCode::new(vec![]);
        let json = r#"{"id":"msg_002","sessionID":"ses_abc","role":"assistant","parentID":"msg_001",
            "time":{"created":1764500000000,"completed":1764500004000},"modelID":"claude-sonnet-4-5",
            "providerID":"anthropic","mode":"build","path":{"cwd":"/work/demo","root":"/work/demo"},
            "cost":0.01,"tokens":{"input":120,"output":300,"reasoning":40,"cache":{"read":5000,"write":800}}}"#;
        let out = parse(&a, json, "ses_abc");
        assert_eq!(out.len(), 1);
        let Record::Usage(u) = &out[0] else {
            panic!("应当是用量记录")
        };
        assert_eq!(u.dedupe_key, "opencode:msg_002");
        assert_eq!(u.ts, 1_764_500_000_000);
        assert_eq!(u.session_id, "ses_abc");
        assert_eq!(u.project.as_deref(), Some("/work/demo"));
        assert_eq!(u.model, "claude-sonnet-4-5");
        assert_eq!(
            u.tokens,
            Tokens {
                input: 120,
                output: 340,
                reasoning: 40,
                cache_read: 5000,
                cache_write_5m: 800,
                ..Tokens::default()
            }
        );

        // 用户消息、还没有用量的助手消息、坏数字都不产生记录
        let user = r#"{"id":"msg_001","sessionID":"ses_abc","role":"user","time":{"created":1764500000000}}"#;
        assert!(parse(&a, user, "ses_abc").is_empty());
        let pending = r#"{"id":"msg_003","sessionID":"ses_abc","role":"assistant","time":{"created":1764500000000},
            "modelID":"gpt-5","tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}"#;
        assert!(parse(&a, pending, "ses_abc").is_empty());
        let odd = r#"{"id":"msg_004","sessionID":"ses_abc","role":"assistant","time":{"created":1764500000000},
            "tokens":{"input":-5,"output":10.6}}"#;
        let out = parse(&a, odd, "ses_abc");
        assert!(
            matches!(&out[0], Record::Usage(u) if u.tokens.input == 0 && u.tokens.output == 11 && u.model == "unknown")
        );
    }

    #[test]
    fn session_info_gives_the_title() {
        let a = OpenCode::new(vec![]);
        let json = r#"{"id":"ses_abc","projectID":"proj1","directory":"/work/demo","title":"  修复登录  ",
            "version":"0.9.0","time":{"created":1764500000000,"updated":1764500100000}}"#;
        let out = parse(&a, json, "ses_abc");
        assert_eq!(
            out,
            vec![Record::Title(Title {
                agent: ID,
                session_id: "ses_abc".into(),
                title: "修复登录".into(),
                rank: 1,
            })]
        );
        assert!(parse(&a, r#"{"id":"ses_x","title":""}"#, "ses_x").is_empty());
        assert!(parse(&a, "not json", "ses_x").is_empty());
    }
}
