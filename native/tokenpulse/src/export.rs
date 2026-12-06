//! 导出用量（M3）：CSV / JSON。命令行 `tokenpulse export` 和界面共用。
//!
//! 三种内容：
//! - `requests`：每次请求一行
//! - `daily`：按本地日期 × agent × 模型汇总
//! - `sessions`：每个会话一行（只算时间范围内的请求）
//!
//! 只导出用量数字和时间、agent、会话 ID、项目、模型这些元数据；会话标题取自对话内容，不导出。
//! CSV 写文件时带 UTF-8 BOM，Excel 直接打开不乱码；以 `= + - @` 开头的文字前面加 `'`，
//! 免得表格软件把它当公式执行（项目目录名这类文字可能被人故意起成公式）。

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::Path;

use anyhow::{Context as _, Result};
use serde::{Deserialize, Serialize};

use crate::adapters::Tokens;
use crate::store::{ExportRow, Store};
use crate::util::{fmt_date, fmt_iso_local};

/// 导出的内容。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// 每次请求一行
    Requests,
    /// 按天 × agent × 模型汇总
    Daily,
    /// 每个会话一行
    Sessions,
}

impl Kind {
    fn slug(self) -> &'static str {
        match self {
            Kind::Requests => "requests",
            Kind::Daily => "daily",
            Kind::Sessions => "sessions",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Csv,
    Json,
}

impl Format {
    pub fn ext(self) -> &'static str {
        match self {
            Format::Csv => "csv",
            Format::Json => "json",
        }
    }

    /// 按扩展名判断格式。
    pub fn from_path(p: &Path) -> Option<Self> {
        let ext = p.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "csv" => Some(Format::Csv),
            "json" => Some(Format::Json),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Options {
    pub kind: Kind,
    pub format: Format,
    /// 起点（含，Unix 毫秒）；空表示从头
    pub since: Option<i64>,
    /// 终点（不含）；空表示到现在
    pub until: Option<i64>,
    /// 人民币汇率：给了就多一列 `cost_cny`
    pub cny_rate: Option<f64>,
    /// CSV 开头写 BOM（写文件时开，输出到管道时关）
    pub bom: bool,
}

/// 建议的文件名，例如 `tokenpulse-daily-2026-12-01.csv`。
pub fn file_name(kind: Kind, format: Format, now: i64) -> String {
    format!(
        "tokenpulse-{}-{}.{}",
        kind.slug(),
        fmt_date(now),
        format.ext()
    )
}

const TOKEN_COLS: [&str; 8] = [
    "input_tokens",
    "output_tokens",
    "reasoning_tokens",
    "cache_read_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "total_tokens",
    "web_search_requests",
];

fn columns(opts: &Options) -> Vec<&'static str> {
    let mut c = match opts.kind {
        Kind::Requests => vec![
            "time",
            "agent",
            "source",
            "session_id",
            "subagent_id",
            "project",
            "model",
            "speed",
            "service_tier",
        ],
        Kind::Daily => vec!["date", "agent", "model", "requests", "sessions"],
        Kind::Sessions => vec![
            "session_id",
            "agent",
            "project",
            "first_time",
            "last_time",
            "requests",
            "models",
        ],
    };
    c.extend(TOKEN_COLS);
    c.push("cost_usd");
    if opts.cny_rate.is_some() {
        c.push("cost_cny");
    }
    c.push(match opts.kind {
        Kind::Requests => "request_id",
        Kind::Daily | Kind::Sessions => "unpriced_requests",
    });
    c
}

/// 导出到文件：先写到同一目录的临时文件，写完再改名，中途出错不会留下半个文件。
/// 返回（行数，字节数）。
pub fn to_file(store: &Store, opts: &Options, path: &Path) -> Result<(u64, u64)> {
    let name = path
        .file_name()
        .with_context(|| format!("不是文件路径：{}", path.display()))?;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let tmp = dir.join(format!(".{}.tokenpulse-tmp", name.to_string_lossy()));
    let written = (|| -> Result<u64> {
        let f = std::fs::File::create(&tmp)
            .with_context(|| format!("无法创建文件：{}", tmp.display()))?;
        let mut w = std::io::BufWriter::new(f);
        let rows = write(store, opts, &mut w)?;
        w.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        Ok(rows)
    })();
    match written.and_then(|rows| {
        std::fs::rename(&tmp, path).with_context(|| format!("无法写入：{}", path.display()))?;
        Ok(rows)
    }) {
        Ok(rows) => Ok((rows, std::fs::metadata(path).map_or(0, |m| m.len()))),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// 导出到 `out`，返回写了几行（不算表头）。
pub fn write(store: &Store, opts: &Options, out: &mut dyn Write) -> Result<u64> {
    let since = opts.since.unwrap_or(i64::MIN);
    let until = opts.until.unwrap_or(i64::MAX);
    let mut t = Table::begin(out, opts.format, opts.bom, columns(opts))?;
    let rate = opts.cny_rate;
    match opts.kind {
        Kind::Requests => store.for_each_event(since, until, |e| {
            let mut r = vec![
                Cell::Text(fmt_iso_local(e.ts)),
                Cell::Text(e.agent),
                Cell::Text(e.source),
                Cell::Text(e.session_id),
                Cell::Opt(e.subagent_id),
                Cell::Opt(e.project),
                Cell::Text(e.model),
                Cell::Opt(e.speed),
                Cell::Opt(e.service_tier),
            ];
            r.extend(token_cells(&e.tokens));
            r.extend(money_cells(e.cost_usd, rate));
            r.push(Cell::Opt(e.request_id));
            t.row(r)
        })?,
        Kind::Daily => {
            let mut days: BTreeMap<(String, String, String), (Agg, BTreeSet<String>)> =
                BTreeMap::new();
            store.for_each_event(since, until, |e| {
                let (agg, sessions) = days
                    .entry((fmt_date(e.ts), e.agent.clone(), e.model.clone()))
                    .or_default();
                agg.add(&e);
                if !sessions.contains(&e.session_id) {
                    sessions.insert(e.session_id);
                }
                Ok(())
            })?;
            for ((date, agent, model), (agg, sessions)) in days {
                let mut r = vec![
                    Cell::Text(date),
                    Cell::Text(agent),
                    Cell::Text(model),
                    Cell::Int(agg.requests),
                    Cell::Int(sessions.len() as u64),
                ];
                r.extend(agg.cells(rate));
                t.row(r)?;
            }
        }
        Kind::Sessions => {
            let mut sessions: BTreeMap<String, SessionAgg> = BTreeMap::new();
            store.for_each_event(since, until, |e| {
                let s = sessions
                    .entry(e.session_id.clone())
                    .or_insert_with(|| SessionAgg {
                        agent: e.agent.clone(),
                        project: None,
                        first: e.ts,
                        last: e.ts,
                        models: BTreeSet::new(),
                        agg: Agg::default(),
                    });
                s.first = s.first.min(e.ts);
                s.last = s.last.max(e.ts);
                if s.project.is_none() {
                    s.project.clone_from(&e.project);
                }
                if !s.models.contains(&e.model) {
                    s.models.insert(e.model.clone());
                }
                s.agg.add(&e);
                Ok(())
            })?;
            let mut list: Vec<(String, SessionAgg)> = sessions.into_iter().collect();
            list.sort_by(|a, b| a.1.first.cmp(&b.1.first).then_with(|| a.0.cmp(&b.0)));
            for (id, s) in list {
                let mut r = vec![
                    Cell::Text(id),
                    Cell::Text(s.agent),
                    Cell::Opt(s.project),
                    Cell::Text(fmt_iso_local(s.first)),
                    Cell::Text(fmt_iso_local(s.last)),
                    Cell::Int(s.agg.requests),
                    Cell::Text(s.models.into_iter().collect::<Vec<_>>().join(";")),
                ];
                r.extend(s.agg.cells(rate));
                t.row(r)?;
            }
        }
    }
    t.finish()
}

/// 一组请求的合计。
#[derive(Default)]
struct Agg {
    requests: u64,
    tokens: Tokens,
    cost: f64,
    /// 价格缺失的请求数（不算进费用）
    unpriced: u64,
}

impl Agg {
    fn add(&mut self, e: &ExportRow) {
        self.requests += 1;
        self.tokens.add(&e.tokens);
        match e.cost_usd {
            Some(c) => self.cost += c,
            None => self.unpriced += 1,
        }
    }

    /// token 列、费用列、价格缺失数
    fn cells(&self, rate: Option<f64>) -> Vec<Cell> {
        let mut r: Vec<Cell> = token_cells(&self.tokens).into();
        r.extend(money_cells(Some(self.cost), rate));
        r.push(Cell::Int(self.unpriced));
        r
    }
}

struct SessionAgg {
    agent: String,
    project: Option<String>,
    first: i64,
    last: i64,
    models: BTreeSet<String>,
    agg: Agg,
}

fn token_cells(t: &Tokens) -> [Cell; 8] {
    [
        Cell::Int(t.input),
        Cell::Int(t.output),
        Cell::Int(t.reasoning),
        Cell::Int(t.cache_read),
        Cell::Int(t.cache_write_5m),
        Cell::Int(t.cache_write_1h),
        Cell::Int(t.total()),
        Cell::Int(t.web_search),
    ]
}

fn money_cells(usd: Option<f64>, rate: Option<f64>) -> Vec<Cell> {
    let mut v = vec![Cell::Money(usd)];
    if let Some(rate) = rate {
        v.push(Cell::Money(usd.map(|u| u * rate)));
    }
    v
}

enum Cell {
    Text(String),
    /// 空的写成空格子 / null
    Opt(Option<String>),
    Int(u64),
    /// 空表示价格缺失
    Money(Option<f64>),
}

/// 边读边写的表：CSV 一行一条，JSON 是对象数组（一行一个对象）。
struct Table<'a> {
    out: &'a mut dyn Write,
    format: Format,
    cols: Vec<&'static str>,
    rows: u64,
}

impl<'a> Table<'a> {
    fn begin(
        out: &'a mut dyn Write,
        format: Format,
        bom: bool,
        cols: Vec<&'static str>,
    ) -> Result<Self> {
        match format {
            Format::Csv => {
                if bom {
                    out.write_all("\u{feff}".as_bytes())?;
                }
                write!(out, "{}\r\n", cols.join(","))?;
            }
            Format::Json => out.write_all(b"[")?,
        }
        Ok(Self {
            out,
            format,
            cols,
            rows: 0,
        })
    }

    fn row(&mut self, cells: Vec<Cell>) -> Result<()> {
        debug_assert_eq!(cells.len(), self.cols.len());
        match self.format {
            Format::Csv => {
                let line: Vec<String> = cells.iter().map(csv_cell).collect();
                write!(self.out, "{}\r\n", line.join(","))?;
            }
            Format::Json => {
                // 自己拼：列按表头的顺序（serde_json 的 Map 会按字母排序）
                let mut obj = String::from("{");
                for (i, (k, c)) in self.cols.iter().zip(&cells).enumerate() {
                    if i > 0 {
                        obj.push(',');
                    }
                    obj.push_str(&serde_json::to_string(k)?);
                    obj.push(':');
                    obj.push_str(&json_cell(c)?);
                }
                obj.push('}');
                let sep = if self.rows == 0 { "\n" } else { ",\n" };
                write!(self.out, "{sep}{obj}")?;
            }
        }
        self.rows += 1;
        Ok(())
    }

    fn finish(self) -> Result<u64> {
        if self.format == Format::Json {
            self.out
                .write_all(if self.rows == 0 { b"]\n" } else { b"\n]\n" })?;
        }
        self.out.flush()?;
        Ok(self.rows)
    }
}

fn csv_cell(c: &Cell) -> String {
    match c {
        Cell::Text(s) | Cell::Opt(Some(s)) => csv_text(s),
        Cell::Opt(None) | Cell::Money(None) => String::new(),
        Cell::Int(n) => n.to_string(),
        Cell::Money(Some(x)) => fmt_num(*x),
    }
}

fn csv_text(s: &str) -> String {
    let s = if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{s}")
    } else {
        s.to_string()
    };
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s
    }
}

fn json_cell(c: &Cell) -> Result<String> {
    Ok(match c {
        Cell::Text(s) | Cell::Opt(Some(s)) => serde_json::to_string(s)?,
        Cell::Opt(None) | Cell::Money(None) => "null".to_string(),
        Cell::Int(n) => n.to_string(),
        Cell::Money(Some(x)) if x.is_finite() => fmt_num(*x),
        Cell::Money(Some(_)) => "null".to_string(),
    })
}

/// 费用：最多 6 位小数，去掉末尾的 0。
fn fmt_num(x: f64) -> String {
    if !x.is_finite() {
        return String::new();
    }
    let s = format!("{x:.6}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" {
        "0".to_string()
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_text_is_quoted_and_defused() {
        assert_eq!(csv_text("plain"), "plain");
        assert_eq!(csv_text("a,b"), "\"a,b\"");
        assert_eq!(csv_text("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_text("=HYPERLINK(1)"), "'=HYPERLINK(1)");
        assert_eq!(csv_text("-1+1,x"), "\"'-1+1,x\"");
        assert_eq!(csv_text("/home/demo/app"), "/home/demo/app");
    }

    #[test]
    fn numbers_are_short() {
        assert_eq!(fmt_num(1.44), "1.44");
        assert_eq!(fmt_num(0.0550004), "0.055");
        assert_eq!(fmt_num(12.0), "12");
        assert_eq!(fmt_num(0.0), "0");
        assert_eq!(fmt_num(-0.0000001), "0");
        assert_eq!(fmt_num(f64::NAN), "");
    }

    #[test]
    fn format_from_extension() {
        assert_eq!(Format::from_path(Path::new("a/b.CSV")), Some(Format::Csv));
        assert_eq!(Format::from_path(Path::new("x.json")), Some(Format::Json));
        assert_eq!(Format::from_path(Path::new("x.txt")), None);
        assert_eq!(
            file_name(Kind::Sessions, Format::Json, 0)
                .rsplit('.')
                .next(),
            Some("json")
        );
    }
}
