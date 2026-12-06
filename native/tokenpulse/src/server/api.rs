//! 本地 API（M3）：给 GNOME 顶栏扩展、脚本等读当前用量。只读，只接受 GET，返回 JSON。
//!
//! - `/api/v1/health`：版本和时间
//! - `/api/v1/summary`：今日用量、近 5 分钟速率、Claude 5 小时额度、预算进度（同托盘、悬浮窗）
//! - `/api/v1/quota`：Claude 5 小时窗口的完整估算（同额度页）
//! - `/api/v1/live`：近 3 小时活跃的会话和最近的请求（同实时页）
//! - `/api/v1/events?since=<Unix 毫秒>&limit=<1–1000>`：`since` 之后的请求，新的在前
//!
//! 金额都是美元。

use std::sync::Arc;

use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use serde::Serialize;

use super::{json, lock, Body, Ctx};
use crate::quota;
use crate::summary;
use crate::util::{local_day_start_ms, now_ms};

const LIVE_WINDOW_MS: i64 = 3 * 3_600_000;
const LIVE_LIMIT: usize = 24;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    ok: bool,
    version: &'static str,
    now: i64,
}

#[derive(Serialize)]
struct ApiError<'a> {
    error: &'a str,
}

fn error(status: StatusCode, msg: &str) -> Response<Body> {
    json(status, &ApiError { error: msg })
}

pub(crate) async fn handle(ctx: &Arc<Ctx>, req: Request<Incoming>) -> Response<Body> {
    if req.method() != Method::GET {
        return error(StatusCode::METHOD_NOT_ALLOWED, "本地 API 只接受 GET");
    }
    let path = req.uri().path().trim_end_matches('/').to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let ctx = Arc::clone(ctx);
    tokio::task::spawn_blocking(move || route(&ctx, &path, &query))
        .await
        .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "查询线程出错"))
}

fn param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

fn route(ctx: &Ctx, path: &str, query: &str) -> Response<Body> {
    let now = now_ms();
    let res = match path {
        "/api/v1" | "/api/v1/health" => Ok(json(
            StatusCode::OK,
            &Health {
                ok: true,
                version: env!("CARGO_PKG_VERSION"),
                now,
            },
        )),
        "/api/v1/summary" => {
            let settings = (ctx.hooks.settings)();
            summary::build(&lock(&ctx.reader), &settings, now, None)
                .map(|s| json(StatusCode::OK, &s))
        }
        "/api/v1/quota" => {
            let opts = quota::Options::from(&(ctx.hooks.settings)());
            quota::load(&lock(&ctx.reader), now, &opts).map(|s| json(StatusCode::OK, &s))
        }
        "/api/v1/live" => lock(&ctx.reader)
            .live(now, local_day_start_ms(0), LIVE_WINDOW_MS, LIVE_LIMIT)
            .map(|l| json(StatusCode::OK, &l)),
        "/api/v1/events" => {
            let since = param(query, "since").and_then(|v| v.parse::<i64>().ok());
            let limit = param(query, "limit")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(100)
                .clamp(1, 1000);
            lock(&ctx.reader)
                .events_since(since, limit)
                .map(|e| json(StatusCode::OK, &e))
        }
        _ => {
            return error(
                StatusCode::NOT_FOUND,
                "没有这个接口。可用：/api/v1/health、/api/v1/summary、/api/v1/quota、/api/v1/live、/api/v1/events",
            )
        }
    };
    res.unwrap_or_else(|e| error(StatusCode::INTERNAL_SERVER_ERROR, &format!("{e:#}")))
}

#[cfg(test)]
mod tests {
    use super::param;

    #[test]
    fn query_params() {
        assert_eq!(param("since=5&limit=10", "limit"), Some("10"));
        assert_eq!(param("since=5", "limit"), None);
        assert_eq!(param("", "since"), None);
    }
}
