//! 设置、预算规则和提醒记录（M2）。
//!
//! 设置整体存成一个 JSON（`settings` 表的 `app` 键），读不出来或缺字段时用默认值，
//! 这样以后加设置项不用迁移数据库。

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::Store;
use crate::pipeline::pricing::PriceOverride;
use crate::util::local_period_start;

/// 后端用到的设置（界面上的主题、口径等偏好存在前端本机存储里）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// 系统通知总开关
    pub notify: bool,
    /// 预计多少分钟内触顶时提醒
    pub quota_lead_min: i64,
    /// 提醒按保守的上限估计（历史触顶用量的 25% 分位）；关掉则按中位数
    pub quota_conservative: bool,
    /// 手动指定的 5 小时窗口上限（美元）；空表示按触顶记录自动估算
    pub quota_cap_usd: Option<f64>,
    /// 被限额拒绝时提醒
    pub notify_limited: bool,
    /// 触顶后窗口重置时提醒"可以继续了"
    pub notify_reset: bool,
    /// 托盘标题：`cost` 今日费用 / `quota` 5 小时窗口已用 % / `none` 不显示
    pub tray_title: String,
    /// 订阅类型，只用于显示：`pro` / `max5` / `max20` / `api` / 空
    pub plan: String,
    /// 显示货币：`USD` / `CNY`
    pub currency: String,
    /// 1 美元折合多少人民币
    pub cny_rate: f64,
    /// 接收 OpenTelemetry 遥测（OTLP/HTTP，M3）
    pub otlp_enabled: bool,
    pub otlp_port: u16,
    /// 本地 API（`/api/v1/…`，GNOME 顶栏扩展、脚本用）
    pub api_enabled: bool,
    /// API 代理
    pub proxy_enabled: bool,
    /// 本地 API 和代理共用的端口
    pub http_port: u16,
    /// 代理的自定义上游；和内置的同名时代替内置的
    pub upstreams: Vec<Upstream>,
    /// 悬浮窗（M3）
    pub float_enabled: bool,
    /// 悬浮窗位置；空表示放在主屏右上角。拖动后由悬浮窗报告
    pub float_pos: Option<crate::float::Anchor>,
    /// 悬浮窗展开显示详情
    pub float_expanded: bool,
    /// 悬浮窗不透明度，0.3–1
    pub float_opacity: f64,
    /// 手动设置的模型价格（M3）；只通过专门的命令修改，见 `Pricing::with_overrides`
    pub price_overrides: Vec<PriceOverride>,
    /// 超出预算后，每多花预算的百分之几再提醒一次；0 表示不再提醒
    pub budget_repeat_pct: u32,
}

/// 手动价格最多几项
const PRICE_OVERRIDES_MAX: usize = 200;

/// 代理的一个上游：客户端把 base URL 设成 `http://127.0.0.1:<端口>/<id>`，请求转发到 `base_url`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upstream {
    /// 路径前缀：小写字母、数字和 `-`
    pub id: String,
    /// 上游地址（`https://`，本机的可以是 `http://`），例如 `https://api.deepseek.com`
    pub base_url: String,
    /// 流式请求自动加上 `stream_options.include_usage`：OpenAI 兼容接口要这样才会在最后返回用量
    #[serde(default)]
    pub include_usage: bool,
}

impl Upstream {
    /// 检查并规范化；不能用时返回原因。
    pub fn checked(mut self) -> std::result::Result<Self, String> {
        self.id = self.id.trim().to_ascii_lowercase();
        self.base_url = self.base_url.trim().trim_end_matches('/').to_string();
        let id_ok = !self.id.is_empty()
            && self.id.len() <= 32
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok || self.id == "api" {
            return Err(format!(
                "上游名称 {} 不能用：只能有小写字母、数字和 -，不能叫 api",
                self.id
            ));
        }
        let url = reqwest::Url::parse(&self.base_url)
            .map_err(|_| format!("上游地址 {} 不是合法的网址", self.base_url))?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && local);
        if !scheme_ok || url.query().is_some() || !url.username().is_empty() {
            return Err(format!(
                "上游地址 {} 不能用：要用 https（本机的服务可以用 http），不能带查询参数和账号",
                self.base_url
            ));
        }
        Ok(self)
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            notify: true,
            quota_lead_min: 30,
            quota_conservative: true,
            quota_cap_usd: None,
            notify_limited: true,
            notify_reset: true,
            tray_title: "cost".into(),
            plan: String::new(),
            currency: "USD".into(),
            cny_rate: 7.2,
            otlp_enabled: false,
            otlp_port: 4318,
            api_enabled: false,
            proxy_enabled: false,
            http_port: 8787,
            upstreams: Vec::new(),
            float_enabled: false,
            float_pos: None,
            float_expanded: false,
            float_opacity: 0.92,
            price_overrides: Vec::new(),
            budget_repeat_pct: 50,
        }
    }
}

impl Settings {
    /// 把明显不合理的值改回能用的范围（界面和命令行都可能写入）。
    pub fn sanitized(mut self) -> Self {
        let d = Settings::default();
        self.quota_lead_min = self.quota_lead_min.clamp(5, 180);
        self.quota_cap_usd = self.quota_cap_usd.filter(|x| x.is_finite() && *x > 0.0);
        if !(self.cny_rate.is_finite() && self.cny_rate > 0.0) {
            self.cny_rate = d.cny_rate;
        }
        if !matches!(self.currency.as_str(), "USD" | "CNY") {
            self.currency = d.currency;
        }
        if !matches!(self.tray_title.as_str(), "cost" | "quota" | "none") {
            self.tray_title = d.tray_title;
        }
        if self.otlp_port < 1024 {
            self.otlp_port = d.otlp_port;
        }
        if self.http_port < 1024 {
            self.http_port = d.http_port;
        }
        if self.http_port == self.otlp_port {
            self.http_port = if self.otlp_port == d.http_port {
                d.http_port + 1
            } else {
                d.http_port
            };
        }
        let mut seen = std::collections::HashSet::new();
        self.upstreams = std::mem::take(&mut self.upstreams)
            .into_iter()
            .filter_map(|u| u.checked().ok())
            .filter(|u| seen.insert(u.id.clone()))
            .take(32)
            .collect();
        self.float_opacity = if self.float_opacity.is_finite() {
            self.float_opacity.clamp(0.3, 1.0)
        } else {
            d.float_opacity
        };
        let mut seen = std::collections::HashSet::new();
        self.price_overrides = std::mem::take(&mut self.price_overrides)
            .into_iter()
            .filter_map(|p| p.checked().ok())
            .filter(|p| seen.insert(p.model.clone()))
            .take(PRICE_OVERRIDES_MAX)
            .collect();
        self.budget_repeat_pct = self.budget_repeat_pct.min(1000);
        self
    }
}

/// 一条预算规则。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    /// 新建时为空
    #[serde(default)]
    pub id: Option<i64>,
    /// `day` / `week` / `month`
    pub period: String,
    /// `all` / `agent` / `project`
    pub scope: String,
    /// agent ID 或项目路径；`scope = all` 时为空
    #[serde(default)]
    pub scope_value: Option<String>,
    pub amount_usd: f64,
    #[serde(default = "yes")]
    pub enabled: bool,
}

fn yes() -> bool {
    true
}

/// 预算加上本期已花多少（界面上的进度条）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetView {
    #[serde(flatten)]
    pub budget: Budget,
    /// 本期起点（本地零点，Unix 毫秒）
    pub period_start: i64,
    pub spent: f64,
}

/// 新建预算时可选的 agent 和项目。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetOptions {
    pub agents: Vec<String>,
    /// 最近有活动的在前
    pub projects: Vec<String>,
}

/// 一条发出过的提醒。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub id: i64,
    pub key: String,
    pub ts: i64,
    /// `quota` / `budget`
    pub kind: String,
    /// `info` / `warning` / `critical`
    pub level: String,
    pub title: String,
    pub body: String,
}

impl Store {
    pub fn settings(&self) -> Result<Settings> {
        let raw: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| {
                r.get(0)
            })
            .optional()?;
        Ok(raw
            .and_then(|s| serde_json::from_str::<Settings>(&s).ok())
            .unwrap_or_default()
            .sanitized())
    }

    pub fn save_settings(&self, s: &Settings) -> Result<Settings> {
        let s = s.clone().sanitized();
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES ('app', ?1) \
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            [serde_json::to_string(&s)?],
        )?;
        Ok(s)
    }

    pub fn budgets(&self) -> Result<Vec<Budget>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, period, scope, scope_value, amount_usd, enabled FROM budgets ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Budget {
                id: Some(r.get(0)?),
                period: r.get(1)?,
                scope: r.get(2)?,
                scope_value: r.get(3)?,
                amount_usd: r.get(4)?,
                enabled: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// 新建（`id` 为空）或修改一条预算，返回它的 ID。
    pub fn save_budget(&self, b: &Budget, now: i64) -> Result<i64> {
        anyhow::ensure!(
            matches!(b.period.as_str(), "day" | "week" | "month"),
            "预算周期只能是 day / week / month"
        );
        anyhow::ensure!(
            matches!(b.scope.as_str(), "all" | "agent" | "project"),
            "预算范围只能是 all / agent / project"
        );
        anyhow::ensure!(
            b.amount_usd.is_finite() && b.amount_usd > 0.0,
            "预算金额要大于 0"
        );
        let value = if b.scope == "all" {
            None
        } else {
            let v = b.scope_value.as_deref().map(str::trim).unwrap_or("");
            anyhow::ensure!(!v.is_empty(), "按 agent 或项目设预算时要指定是哪一个");
            Some(v.to_string())
        };
        match b.id {
            Some(id) => {
                let n = self.conn.execute(
                    "UPDATE budgets SET period = ?2, scope = ?3, scope_value = ?4, amount_usd = ?5, \
                     enabled = ?6 WHERE id = ?1",
                    params![id, b.period, b.scope, value, b.amount_usd, b.enabled],
                )?;
                anyhow::ensure!(n == 1, "预算 {id} 不存在");
                Ok(id)
            }
            None => {
                self.conn.execute(
                    "INSERT INTO budgets (period, scope, scope_value, amount_usd, enabled, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![b.period, b.scope, value, b.amount_usd, b.enabled, now],
                )?;
                Ok(self.conn.last_insert_rowid())
            }
        }
    }

    pub fn delete_budget(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM budgets WHERE id = ?1", [id])?;
        Ok(())
    }

    /// 所有预算和本期已花的钱。
    pub fn budget_views(&self, now: i64) -> Result<Vec<BudgetView>> {
        self.budgets()?
            .into_iter()
            .map(|budget| {
                let period_start = local_period_start(now, &budget.period);
                let spent =
                    self.spend_since(period_start, &budget.scope, budget.scope_value.as_deref())?;
                Ok(BudgetView {
                    budget,
                    period_start,
                    spent,
                })
            })
            .collect()
    }

    pub fn budget_options(&self) -> Result<BudgetOptions> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT DISTINCT agent FROM sessions ORDER BY agent")?;
        let agents = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT project FROM sessions WHERE project IS NOT NULL \
             GROUP BY project ORDER BY MAX(last_ts) DESC LIMIT 100",
        )?;
        let projects = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(BudgetOptions { agents, projects })
    }

    /// `since` 之后的费用，`scope` 同预算规则。
    pub fn spend_since(&self, since: i64, scope: &str, value: Option<&str>) -> Result<f64> {
        let (filter, arg) = match scope {
            "agent" => ("AND agent = ?2", value.unwrap_or("")),
            "project" => ("AND project = ?2", value.unwrap_or("")),
            _ => ("AND ?2 = ''", ""),
        };
        let sql = format!(
            "SELECT COALESCE(SUM(cost_usd), 0.0) FROM usage_events WHERE ts >= ?1 {filter}"
        );
        let v = self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![since, arg], |r| r.get(0))?;
        Ok(v)
    }

    /// 记一条提醒。同一个 `key` 已经记过时返回 `None`（不要重复提醒）。
    pub fn log_alert(
        &self,
        key: &str,
        ts: i64,
        kind: &str,
        level: &str,
        title: &str,
        body: &str,
    ) -> Result<Option<Alert>> {
        let n = self.conn.execute(
            "INSERT INTO alert_log (key, ts, kind, level, title, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT (key) DO NOTHING",
            params![key, ts, kind, level, title, body],
        )?;
        if n == 0 {
            return Ok(None);
        }
        Ok(Some(Alert {
            id: self.conn.last_insert_rowid(),
            key: key.into(),
            ts,
            kind: kind.into(),
            level: level.into(),
            title: title.into(),
            body: body.into(),
        }))
    }

    pub fn alerted(&self, key: &str) -> Result<bool> {
        let n: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM alert_log WHERE key = ?1",
            [key],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    /// 最近的提醒，新的在前。
    pub fn alerts(&self, limit: usize) -> Result<Vec<Alert>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, key, ts, kind, level, title, body FROM alert_log \
             ORDER BY ts DESC, id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map([i64::try_from(limit).unwrap_or(i64::MAX)], |r| {
            Ok(Alert {
                id: r.get(0)?,
                key: r.get(1)?,
                ts: r.get(2)?,
                kind: r.get(3)?,
                level: r.get(4)?,
                title: r.get(5)?,
                body: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_values_fall_back_to_usable_ones() {
        let s = Settings {
            quota_lead_min: 0,
            quota_cap_usd: Some(-3.0),
            cny_rate: f64::NAN,
            currency: "EUR".into(),
            tray_title: "fireworks".into(),
            ..Settings::default()
        }
        .sanitized();
        assert_eq!(s.quota_lead_min, 5);
        assert_eq!(s.quota_cap_usd, None);
        assert_eq!(s.cny_rate, 7.2);
        assert_eq!(s.currency, "USD");
        assert_eq!(s.tray_title, "cost");
    }

    #[test]
    fn ports_and_upstreams_are_checked() {
        let up = |id: &str, url: &str| Upstream {
            id: id.into(),
            base_url: url.into(),
            include_usage: false,
        };
        let s = Settings {
            otlp_port: 80,
            http_port: 4318,
            upstreams: vec![
                up(" DeepSeek ", "https://api.deepseek.com/"),
                up("deepseek", "https://dup.example"),
                up("local", "http://127.0.0.1:11434"),
                up("plain", "http://api.example.com"),
                up("api", "https://x.example"),
                up("bad id", "https://x.example"),
                up("q", "https://x.example/?key=1"),
            ],
            ..Settings::default()
        }
        .sanitized();
        // 端口太小改回默认；两个端口相同时 HTTP 端口让开
        assert_eq!((s.otlp_port, s.http_port), (4318, 8787));
        let ids: Vec<&str> = s.upstreams.iter().map(|u| u.id.as_str()).collect();
        assert_eq!(ids, ["deepseek", "local"]);
        assert_eq!(s.upstreams[0].base_url, "https://api.deepseek.com");
    }

    #[test]
    fn missing_fields_use_defaults() {
        let s: Settings = serde_json::from_str(r#"{"quotaLeadMin": 45}"#).unwrap();
        assert_eq!(s.quota_lead_min, 45);
        assert!(s.notify);
        assert_eq!(s.currency, "USD");
        assert!(s.price_overrides.is_empty());
        assert_eq!(s.budget_repeat_pct, 50);
    }

    #[test]
    fn manual_prices_are_checked_and_deduplicated() {
        let s: Settings = serde_json::from_str(
            r#"{"priceOverrides": [
                {"model": "DeepSeek-Chat", "input": 0.27, "output": 1.1},
                {"model": "deepseek-chat", "input": 9, "output": 9},
                {"model": "", "input": 1, "output": 1},
                {"model": "neg", "input": -1, "output": 1}
            ], "budgetRepeatPct": 99999}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.price_overrides.len(), 1);
        assert_eq!(s.price_overrides[0].model, "deepseek-chat");
        assert_eq!(s.price_overrides[0].input, 0.27);
        assert_eq!(s.price_overrides[0].cache_read, 0.0);
        assert_eq!(s.budget_repeat_pct, 1000);
    }
}
