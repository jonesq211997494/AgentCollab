//! 计价：内置价格表（`pricing/models.json`）+ 按单次请求计算费用。
//!
//! 规则（官方价格页，见 models.json 的 `source`）：
//! - 费用 = Σ 各类 token × 单价；推理 token 已含在输出里，不单独计
//! - 缓存写分 5 分钟 / 1 小时两档；缓存读按各模型自己的价格（多数是输入价的 0.1 倍，部分新模型更低）
//! - 分档计价（Claude Haiku 5.5）：单次请求的输入总量（含缓存读写）超过阈值时，整条请求按高档计
//! - 快速模式：所有 token 类型乘 `fast_multiplier`；`inference_geo = "us"` 时（4.6 及以后的模型）
//!   再乘 `geo_us_multiplier`
//! - 网页搜索按次计费
//! - 官方预告过调价的模型带 `before`：请求时间早于调价日的按旧价计
//! - 未知模型返回 `None`，记为“价格缺失”，不按 0 处理
//!
//! 价格表里除了 Claude，还有 OpenAI（Codex）和 Gemini 的模型，来源见 models.json 的 `source`。
//!
//! 手动价格（M3，设置里的 `price_overrides`）：按模型代替内置价格，或者给价格表里没有的模型补上。
//! 手动价格只是一组固定单价：不分档、不按调价日期区分；快速模式和美国境内推理的加价倍数沿用
//! 内置价格表里同一模型的设置。改了手动价格后已入库的请求要重新计价（`Store::reprice`）。

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::adapters::Tokens;
use crate::util::fnv1a;

/// 手动价格的单价上限（美元 / 百万 token），超过的多半是填错了
const OVERRIDE_MAX: f64 = 10_000.0;
/// 模型名最长多少个字符
const MODEL_MAX_CHARS: usize = 128;

const BUILTIN: &str = include_str!("../../pricing/models.json");

/// 一档单价（美元 / 百万 token）。
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Rates {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Tier {
    /// 输入总量（输入 + 缓存读 + 缓存写）超过这个数时用本档价格
    pub above_prompt_tokens: u64,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
}

/// 调价前的价格：请求时间早于 `until`（UTC 日期，当天 0 点起用新价）时用这一档。只覆盖基础价，不分档。
#[derive(Debug, Clone, Deserialize)]
pub struct Before {
    /// `YYYY-MM-DD`
    pub until: String,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
}

impl Before {
    /// 调价时刻（Unix 毫秒）；日期写错时返回 `None`，这一档不生效
    pub fn until_ms(&self) -> Option<i64> {
        let d = chrono::NaiveDate::parse_from_str(&self.until, "%Y-%m-%d").ok()?;
        Some(d.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
    #[serde(default)]
    pub tiers: Vec<Tier>,
    #[serde(default)]
    pub fast_multiplier: Option<f64>,
    #[serde(default)]
    pub geo: bool,
    #[serde(default)]
    pub before: Vec<Before>,
}

impl ModelPrice {
    /// 按本次请求的输入总量选出适用的一档。
    pub fn rates_for(&self, prompt_tokens: u64) -> Rates {
        let mut rates = Rates {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write_5m: self.cache_write_5m,
            cache_write_1h: self.cache_write_1h,
        };
        let mut chosen: Option<u64> = None;
        for t in &self.tiers {
            if prompt_tokens > t.above_prompt_tokens
                && chosen.is_none_or(|c| t.above_prompt_tokens > c)
            {
                chosen = Some(t.above_prompt_tokens);
                rates = Rates {
                    input: t.input,
                    output: t.output,
                    cache_read: t.cache_read,
                    cache_write_5m: t.cache_write_5m,
                    cache_write_1h: t.cache_write_1h,
                };
            }
        }
        rates
    }

    /// 某个时间的单价：调价前用旧价，否则按输入总量选档。`ts` 为空表示按现价。
    pub fn rates_at(&self, prompt_tokens: u64, ts: Option<i64>) -> Rates {
        if let Some(ts) = ts {
            // 还没到调价日的档里，最早到期的那一档就是当时的价格
            let old = self
                .before
                .iter()
                .filter_map(|b| b.until_ms().filter(|&u| ts < u).map(|u| (u, b)))
                .min_by_key(|(u, _)| *u);
            if let Some((_, b)) = old {
                return Rates {
                    input: b.input,
                    output: b.output,
                    cache_read: b.cache_read,
                    cache_write_5m: b.cache_write_5m,
                    cache_write_1h: b.cache_write_1h,
                };
            }
        }
        self.rates_for(prompt_tokens)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PriceTable {
    pub version: String,
    #[serde(default)]
    pub source: String,
    pub web_search_per_1k: f64,
    pub geo_us_multiplier: f64,
    pub models: BTreeMap<String, ModelPrice>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
}

/// 一个模型的手动价格（美元 / 百万 token）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceOverride {
    /// 模型名，保存时按价格表的规则规范化（去掉日期后缀、平台前缀等）
    pub model: String,
    pub input: f64,
    pub output: f64,
    #[serde(default)]
    pub cache_read: f64,
    #[serde(default)]
    pub cache_write_5m: f64,
    #[serde(default)]
    pub cache_write_1h: f64,
}

impl PriceOverride {
    /// 检查并规范化；不能用时返回原因。
    pub fn checked(mut self) -> std::result::Result<Self, String> {
        self.model = normalize_model(&self.model);
        if self.model.is_empty() || self.model.chars().count() > MODEL_MAX_CHARS {
            return Err(format!(
                "模型名不能为空，也不能超过 {MODEL_MAX_CHARS} 个字符"
            ));
        }
        let prices = [
            self.input,
            self.output,
            self.cache_read,
            self.cache_write_5m,
            self.cache_write_1h,
        ];
        if !prices
            .iter()
            .all(|p| p.is_finite() && (0.0..=OVERRIDE_MAX).contains(p))
        {
            return Err(format!(
                "{} 的单价要在 0 到 {OVERRIDE_MAX} 美元 / 百万 token 之间",
                self.model
            ));
        }
        Ok(self)
    }

    fn rates(&self) -> Rates {
        Rates {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write_5m: self.cache_write_5m,
            cache_write_1h: self.cache_write_1h,
        }
    }
}

/// 一个模型的价格从哪来。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// 手动价格
    Manual,
    /// 内置价格表
    Builtin,
}

#[derive(Debug, Clone)]
pub struct Pricing {
    table: PriceTable,
    /// 手动价格，键是规范化后的模型名
    overrides: BTreeMap<String, ModelPrice>,
    /// 计价口径：价格表版本，有手动价格时再加上它们的指纹（存进每条用量，口径变了就重新计价）
    version: String,
}

impl Pricing {
    /// 内置价格表。
    pub fn builtin() -> Self {
        let table = serde_json::from_str(BUILTIN).expect("内置价格表 pricing/models.json 格式错误");
        Self::from_table(table)
    }

    /// 从文件加载价格表（格式同 pricing/models.json）。
    pub fn from_path(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("读取价格表 {} 失败", path.display()))?;
        let table = serde_json::from_str(&text)
            .with_context(|| format!("解析价格表 {} 失败", path.display()))?;
        Ok(Self::from_table(table))
    }

    fn from_table(table: PriceTable) -> Self {
        Self {
            version: table.version.clone(),
            table,
            overrides: BTreeMap::new(),
        }
    }

    /// 换上一组手动价格（代替之前的）。没通过检查的条目跳过。
    pub fn with_overrides(mut self, list: &[PriceOverride]) -> Self {
        self.overrides.clear();
        for o in list {
            let Ok(o) = o.clone().checked() else {
                continue;
            };
            // 加价倍数沿用内置价格表里的同一模型
            let (fast_multiplier, geo) = self
                .lookup_in_table(&o.model)
                .map_or((None, false), |p| (p.fast_multiplier, p.geo));
            let r = o.rates();
            self.overrides.insert(
                o.model,
                ModelPrice {
                    input: r.input,
                    output: r.output,
                    cache_read: r.cache_read,
                    cache_write_5m: r.cache_write_5m,
                    cache_write_1h: r.cache_write_1h,
                    tiers: Vec::new(),
                    fast_multiplier,
                    geo,
                    before: Vec::new(),
                },
            );
        }
        self.version = if self.overrides.is_empty() {
            self.table.version.clone()
        } else {
            let mut fp = String::new();
            for (k, p) in &self.overrides {
                let _ = write!(
                    fp,
                    "{k}={:?},{:?},{:?},{:?},{:?};",
                    p.input, p.output, p.cache_read, p.cache_write_5m, p.cache_write_1h
                );
            }
            format!("{}+{:08x}", self.table.version, fnv1a(fp.as_bytes()) as u32)
        };
        self
    }

    /// 计价口径的标识（价格表版本 + 手动价格的指纹），每条用量都记着按哪个口径算的。
    pub fn version(&self) -> &str {
        &self.version
    }

    /// 内置（或 `--pricing` 指定的）价格表的版本。
    pub fn table_version(&self) -> &str {
        &self.table.version
    }

    /// 给人看的口径说明：价格表版本，有手动价格时注明几项。
    pub fn label(&self) -> String {
        match self.overrides.len() {
            0 => self.table.version.clone(),
            n => format!("{} + {n} 项手动价格", self.table.version),
        }
    }

    /// 价格表的出处（官方价格页的链接）。
    pub fn source(&self) -> &str {
        &self.table.source
    }

    pub fn lookup(&self, model: &str) -> Option<&ModelPrice> {
        self.lookup_with_origin(model).map(|(p, _)| p)
    }

    /// 查价格，并说明是手动价格还是内置的。
    pub fn lookup_with_origin(&self, model: &str) -> Option<(&ModelPrice, Origin)> {
        let norm = normalize_model(model);
        let key = self
            .table
            .aliases
            .get(&norm)
            .map(String::as_str)
            .unwrap_or(norm.as_str());
        // 手动价格可以写别名本身，也可以写别名指向的型号
        if let Some(p) = self
            .overrides
            .get(&norm)
            .or_else(|| self.overrides.get(key))
        {
            return Some((p, Origin::Manual));
        }
        self.table.models.get(key).map(|p| (p, Origin::Builtin))
    }

    /// 只查价格表（不看手动价格）。
    pub fn lookup_in_table(&self, model: &str) -> Option<&ModelPrice> {
        let norm = normalize_model(model);
        let key = self
            .table
            .aliases
            .get(&norm)
            .map(String::as_str)
            .unwrap_or(norm.as_str());
        self.table.models.get(key)
    }

    /// 这个模型是否按单次请求分档计价（这种模型的汇总数据没法精确复算）。
    pub fn is_tiered(&self, model: &str) -> bool {
        self.lookup(model).is_some_and(|p| !p.tiers.is_empty())
    }

    /// 单次请求按现价的费用（美元）。未知模型返回 `None`。
    pub fn cost(
        &self,
        model: &str,
        t: &Tokens,
        speed: Option<&str>,
        inference_geo: Option<&str>,
    ) -> Option<f64> {
        self.cost_at(model, t, speed, inference_geo, None)
    }

    /// 单次请求的费用（美元），`ts` 是请求时间（遇到调价时按当时的价格）。未知模型返回 `None`。
    pub fn cost_at(
        &self,
        model: &str,
        t: &Tokens,
        speed: Option<&str>,
        inference_geo: Option<&str>,
        ts: Option<i64>,
    ) -> Option<f64> {
        let p = self.lookup(model)?;
        let r = p.rates_at(t.prompt(), ts);
        let mut k = 1.0;
        if speed == Some("fast") {
            k *= p.fast_multiplier.unwrap_or(1.0);
        }
        if inference_geo == Some("us") && p.geo {
            k *= self.table.geo_us_multiplier;
        }
        let token_cost = t.input as f64 * r.input
            + t.output as f64 * r.output
            + t.cache_read as f64 * r.cache_read
            + t.cache_write_5m as f64 * r.cache_write_5m
            + t.cache_write_1h as f64 * r.cache_write_1h;
        Some(token_cost * k / 1e6 + t.web_search as f64 * self.table.web_search_per_1k / 1000.0)
    }
}

/// 把各平台的模型名统一成价格表的键：去掉日期后缀、`[1m]` 之类的标记、云平台前缀和版本号。
pub fn normalize_model(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    if let Some(i) = s.find('[') {
        s.truncate(i); // claude-opus-4-6[1m]
    }
    if let Some(i) = s.rfind('/') {
        s = s[i + 1..].to_string(); // anthropic/claude-sonnet-4
    }
    for prefix in [
        "global.anthropic.",
        "us.anthropic.",
        "eu.anthropic.",
        "apac.anthropic.",
        "jp.anthropic.",
        "au.anthropic.",
        "anthropic.",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.to_string(); // Bedrock
            break;
        }
    }
    if let Some(i) = s.find('@') {
        s.truncate(i); // Vertex：claude-opus-4-5@20251101
    }
    if let Some(i) = s.rfind("-v") {
        if s[i + 2..].contains(':') {
            s.truncate(i); // Bedrock：-v1:0
        }
    }
    // OpenAI 的快照：gpt-4.1-2025-04-14
    if s.len() > 11 && s.is_char_boundary(s.len() - 11) {
        let (head, tail) = s.split_at(s.len() - 11);
        let b = tail.as_bytes();
        let digits = [1, 2, 3, 4, 6, 7, 9, 10]
            .iter()
            .all(|&i| b[i].is_ascii_digit());
        if digits && b[0] == b'-' && b[5] == b'-' && b[8] == b'-' {
            s = head.to_string();
        }
    }
    // 有的平台（例如 GitHub Copilot）把版本号写成点号：claude-sonnet-4.5
    if s.starts_with("claude-") && s.contains('.') {
        s = s.replace('.', "-");
    }
    // 模型名一般是 ASCII；万一不是，先确认切分点落在字符边界上，免得 panic
    if s.len() > 9 && s.is_char_boundary(s.len() - 9) {
        let (head, tail) = s.split_at(s.len() - 9);
        if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) {
            s = head.to_string(); // -20251001
        }
    }
    s
}

/// 模型的上下文窗口（token），界面上画"上下文占用"用。不认识的模型返回 `None`，只显示占用的 token 数。
/// 数据来自 Anthropic 的模型说明（2026-11）：4.6 及以后的型号都是 100 万。
pub fn context_window(model: &str) -> Option<u64> {
    if model.contains("[1m]") {
        return Some(1_000_000);
    }
    let m = normalize_model(model);
    let family = |p: &str| m == p || m.strip_prefix(p).is_some_and(|rest| rest.starts_with('-'));
    const ONE_M: [&str; 9] = [
        "claude-fable-5",
        "claude-mythos-5",
        "claude-opus-5",
        "claude-opus-4-8",
        "claude-opus-4-7",
        "claude-opus-4-6",
        "claude-sonnet-5",
        "claude-sonnet-4-6",
        "claude-haiku-5",
    ];
    const K200: [&str; 7] = [
        "claude-opus-4-5",
        "claude-opus-4-1",
        "claude-opus-4",
        "claude-sonnet-4-5",
        "claude-sonnet-4",
        "claude-haiku-4-5",
        "claude-3",
    ];
    if ONE_M.iter().any(|p| family(p)) {
        Some(1_000_000)
    } else if K200.iter().any(|p| family(p)) {
        Some(200_000)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_windows() {
        assert_eq!(context_window("claude-opus-5-5"), Some(1_000_000));
        assert_eq!(context_window("claude-fable-5-2"), Some(1_000_000));
        assert_eq!(context_window("claude-haiku-5-5"), Some(1_000_000));
        assert_eq!(context_window("claude-opus-4-6"), Some(1_000_000));
        assert_eq!(context_window("claude-haiku-4-5-20251001"), Some(200_000));
        assert_eq!(context_window("claude-sonnet-4-5"), Some(200_000));
        assert_eq!(context_window("claude-sonnet-4-5[1m]"), Some(1_000_000));
        assert_eq!(context_window("claude-3-5-haiku-20241022"), Some(200_000));
        assert_eq!(context_window("gpt-5.1-codex"), None);
        assert_eq!(context_window("<synthetic>"), None);
    }

    fn t(input: u64, output: u64, cache_read: u64, w5m: u64, w1h: u64) -> Tokens {
        Tokens {
            input,
            output,
            cache_read,
            cache_write_5m: w5m,
            cache_write_1h: w1h,
            ..Tokens::default()
        }
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-12
    }

    #[test]
    fn opus_5_5_matches_claude_code_record() {
        // Claude Code 日志里的一条真实记录（只取数字）：自报 0.2120274 美元
        let p = Pricing::builtin();
        let c = p
            .cost(
                "claude-opus-5-5",
                &t(2, 132, 40697, 0, 25155),
                None,
                Some("global"),
            )
            .unwrap();
        assert!(close(c, 0.2120274), "{c}");
    }

    #[test]
    fn haiku_5_5_is_priced_per_request_by_prompt_size() {
        let p = Pricing::builtin();
        // 输入总量正好 100,000：低档
        let low = p
            .cost(
                "claude-haiku-5-5",
                &t(20, 50, 79_980, 20_000, 0),
                None,
                None,
            )
            .unwrap();
        assert!(close(low, 0.0033268), "{low}");
        // 超过 100,000：整条请求按高档，缓存读写也算进输入总量
        let high = p
            .cost(
                "claude-haiku-5-5",
                &t(20, 50, 90_000, 20_000, 0),
                None,
                None,
            )
            .unwrap();
        assert!(close(high, 0.017135), "{high}");
        assert!(p.is_tiered("claude-haiku-5-5"));
        assert!(!p.is_tiered("claude-opus-5-5"));
    }

    #[test]
    fn fast_mode_and_us_inference_multipliers() {
        let p = Pricing::builtin();
        let x = t(2, 132, 40697, 0, 25155);
        let fast = p.cost("claude-opus-5-5", &x, Some("fast"), None).unwrap();
        assert!(close(fast, 0.4240548), "{fast}");
        let us = p.cost("claude-opus-5-5", &x, None, Some("us")).unwrap();
        assert!(close(us, 0.2120274 * 1.1), "{us}");
        // 4.6 之前的模型不支持 inference_geo，不加价
        let old = p
            .cost(
                "claude-haiku-4-5",
                &t(1_000_000, 0, 0, 0, 0),
                None,
                Some("us"),
            )
            .unwrap();
        assert!(close(old, 1.0), "{old}");
    }

    #[test]
    fn web_search_is_per_request() {
        let p = Pricing::builtin();
        let x = Tokens {
            web_search: 3,
            ..Default::default()
        };
        assert!(close(
            p.cost("claude-sonnet-5-5", &x, None, None).unwrap(),
            0.03
        ));
    }

    #[test]
    fn unknown_model_has_no_price() {
        let p = Pricing::builtin();
        assert_eq!(p.cost("llama-9-giant", &t(1, 1, 0, 0, 0), None, None), None);
    }

    #[test]
    fn openai_and_gemini_models() {
        let p = Pricing::builtin();
        let m = 1_000_000;
        // gpt-5：输入 1.25、缓存命中 0.125、输出 10
        assert!(close(
            p.cost("gpt-5", &t(m, m, m, 0, 0), None, None).unwrap(),
            11.375
        ));
        // 快照名、旧的 codex 型号都按基础型号计价
        assert!(p.lookup("gpt-5-2025-08-07").is_some());
        assert!(close(
            p.cost("gpt-5.1-codex", &t(m, 0, 0, 0, 0), None, None)
                .unwrap(),
            1.25
        ));
        // 长上下文：单次输入超过 272K 整条按高档
        let short = p
            .cost("gpt-5.4", &t(272_000, 0, 0, 0, 0), None, None)
            .unwrap();
        let long = p
            .cost("gpt-5.4", &t(272_001, 0, 0, 0, 0), None, None)
            .unwrap();
        assert!(
            close(short, 0.68) && close(long, 272_001.0 * 5.0 / 1e6),
            "{short} {long}"
        );
        // Gemini 2.5 Pro 超过 200K 按高档
        let g = p
            .cost("models/gemini-2.5-pro", &t(200_001, m, 0, 0, 0), None, None)
            .unwrap();
        assert!(close(g, 200_001.0 * 2.5 / 1e6 + 15.0), "{g}");
    }

    #[test]
    fn announced_price_changes_apply_by_request_time() {
        let p = Pricing::builtin();
        let x = t(1_000_000, 0, 0, 0, 0);
        let day = |s: &str| {
            chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .unwrap()
                .and_hms_opt(0, 0, 0)
                .unwrap()
                .and_utc()
                .timestamp_millis()
        };
        // Gemini 4 Carbon 2026-12-01 起涨价一倍
        let at = |ts: Option<i64>| p.cost_at("gemini-4-carbon", &x, None, None, ts).unwrap();
        assert!(close(at(Some(day("2026-12-01") - 1)), 2.0));
        assert!(close(at(Some(day("2026-12-01"))), 4.0));
        assert!(close(at(None), 4.0));
        // 内置价格表里的调价日期都写对了
        for (name, m) in &p.table.models {
            for b in &m.before {
                assert!(b.until_ms().is_some(), "{name} 的 until 格式错误");
            }
        }
    }

    fn manual(model: &str, input: f64, output: f64) -> PriceOverride {
        PriceOverride {
            model: model.into(),
            input,
            output,
            cache_read: 0.1,
            cache_write_5m: 0.0,
            cache_write_1h: 0.0,
        }
    }

    #[test]
    fn manual_prices_replace_or_add_models() {
        let base = Pricing::builtin();
        let x = t(1_000_000, 1_000_000, 1_000_000, 0, 0);
        assert_eq!(base.cost("deepseek-chat", &x, None, None), None);
        let p = Pricing::builtin().with_overrides(&[
            // 价格表里没有的模型；名字按价格表的规则规范化
            manual("DeepSeek/DeepSeek-Chat", 0.27, 1.1),
            // 代替内置价格；写的是带日期的快照名
            manual("claude-opus-5-5-20261101", 1.0, 2.0),
            // 别名指向的型号（claude-opus-4-0 → claude-opus-4）
            manual("claude-opus-4", 3.0, 4.0),
            // 填错的跳过
            manual("bad", f64::NAN, 1.0),
        ]);
        assert!(close(
            p.cost("deepseek-chat", &x, None, None).unwrap(),
            1.47
        ));
        let (_, origin) = p.lookup_with_origin("claude-opus-5-5").unwrap();
        assert_eq!(origin, Origin::Manual);
        assert!(close(
            p.cost("claude-opus-5-5", &x, None, None).unwrap(),
            3.1
        ));
        // 快速模式的倍数沿用内置价格表
        let fast = p.cost("claude-opus-5-5", &x, Some("fast"), None).unwrap();
        let k = base
            .lookup("claude-opus-5-5")
            .unwrap()
            .fast_multiplier
            .unwrap();
        assert!(close(fast, 3.1 * k), "{fast}");
        assert!(close(
            p.cost("claude-opus-4-0", &x, None, None).unwrap(),
            7.1
        ));
        assert!(p.lookup("bad").is_none());
        // 没改的模型照旧
        let (_, origin) = p.lookup_with_origin("claude-haiku-5-5").unwrap();
        assert_eq!(origin, Origin::Builtin);
        assert!(p.is_tiered("claude-haiku-5-5"));
        assert_eq!(p.label(), format!("{} + 3 项手动价格", base.version()));
    }

    #[test]
    fn version_changes_with_manual_prices() {
        let base = Pricing::builtin();
        let a = Pricing::builtin().with_overrides(&[manual("x-model", 1.0, 2.0)]);
        let b = Pricing::builtin().with_overrides(&[manual("x-model", 1.0, 2.5)]);
        let a2 = Pricing::builtin().with_overrides(&[manual("X-Model", 1.0, 2.0)]);
        assert_ne!(a.version(), base.version());
        assert_ne!(a.version(), b.version());
        assert_eq!(a.version(), a2.version());
        assert!(a.version().starts_with(base.table_version()));
        assert_eq!(
            Pricing::builtin().with_overrides(&[]).version(),
            base.version()
        );
    }

    #[test]
    fn manual_price_checks() {
        assert!(manual("  ", 1.0, 1.0).checked().is_err());
        assert!(manual("m", -1.0, 1.0).checked().is_err());
        assert!(manual("m", 1.0, 20_000.0).checked().is_err());
        assert_eq!(
            manual("Claude-Sonnet-4.5", 1.0, 1.0)
                .checked()
                .unwrap()
                .model,
            "claude-sonnet-4-5"
        );
    }

    #[test]
    fn normalizes_openai_snapshots_and_dotted_claude_names() {
        assert_eq!(normalize_model("gpt-4.1-2025-04-14"), "gpt-4.1");
        assert_eq!(normalize_model("gpt-5.1-codex"), "gpt-5.1-codex");
        assert_eq!(normalize_model("claude-sonnet-4.5"), "claude-sonnet-4-5");
        assert_eq!(
            normalize_model("models/gemini-2.5-flash"),
            "gemini-2.5-flash"
        );
    }

    #[test]
    fn normalizes_platform_model_names() {
        assert_eq!(normalize_model("claude-opus-4-6[1m]"), "claude-opus-4-6");
        assert_eq!(
            normalize_model("us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
            "claude-sonnet-4-5"
        );
        assert_eq!(
            normalize_model("claude-opus-4-5@20251101"),
            "claude-opus-4-5"
        );
        assert_eq!(
            normalize_model("claude-haiku-4-5-20251001"),
            "claude-haiku-4-5"
        );
        assert_eq!(
            normalize_model("anthropic/claude-sonnet-4"),
            "claude-sonnet-4"
        );
        assert_eq!(normalize_model("Claude-Opus-5-5"), "claude-opus-5-5");
        assert_eq!(normalize_model("claude-opus-4-20250514"), "claude-opus-4");
        let p = Pricing::builtin();
        assert!(p.lookup("claude-opus-4-0").is_some());
        assert!(p.lookup("claude-sonnet-4-20250514").is_some());
    }
}
