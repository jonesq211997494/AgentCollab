//! TokenPulse：本机 AI agent token 用量监控。
//!
//! 数据流：适配器解析日志 → 去重合并 → 计价 → SQLite（WAL）→ 查询（store::views）→ 界面 / 命令行。
//! 模块划分见 TokenPulse 的 docs/方案-v1.md §3、§9；`bridge` 是嵌入 AgentCollab 时的通信层。

pub mod adapters;
pub mod alerts;
pub mod bridge;
pub mod collector;
pub mod export;
pub mod float;
pub mod pipeline;
pub mod quota;
pub mod server;
pub mod store;
pub mod summary;
pub mod util;
