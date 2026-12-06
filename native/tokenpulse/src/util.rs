//! 小工具：时间解析、稳定哈希、数字和表格格式化。

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, TimeZone};

/// 解析 RFC 3339 时间（例如 `2026-11-22T10:15:30.123Z`），返回 Unix 毫秒。
pub fn parse_ts_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// FNV-1a 64 位哈希。结果跨 Rust 版本稳定，可以存进数据库做文件指纹。
pub fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 当前时间（Unix 毫秒）。
pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// 本地时间 `days_ago` 天前的零点（Unix 毫秒）。0 表示今天零点。
pub fn local_day_start_ms(days_ago: u64) -> i64 {
    let today = Local::now().date_naive();
    let day = today.checked_sub_days(Days::new(days_ago)).unwrap_or(today);
    local_midnight(day)
}

/// `now` 所在的本地自然日 / 周（周一开始）/ 月（`day` / `week` / `month`）的起点（Unix 毫秒）。
pub fn local_period_start(now: i64, period: &str) -> i64 {
    let Some(t) = Local.timestamp_millis_opt(now).single() else {
        return now;
    };
    let date = t.date_naive();
    let first = match period {
        "week" => date - Days::new(u64::from(date.weekday().num_days_from_monday())),
        "month" => date.with_day(1).unwrap_or(date),
        _ => date,
    };
    local_midnight(first)
}

/// 解析本地日期 `YYYY-MM-DD`，返回那天零点（Unix 毫秒）；`next_day` 时返回第二天零点
/// （"到某天为止（含）"的终点）。
pub fn parse_local_date(s: &str, next_day: bool) -> Option<i64> {
    let day = NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok()?;
    let day = if next_day {
        day.checked_add_days(Days::new(1))?
    } else {
        day
    };
    Some(local_midnight(day))
}

fn local_midnight(day: NaiveDate) -> i64 {
    let midnight = day.and_hms_opt(0, 0, 0).expect("零点总是合法时间");
    Local
        .from_local_datetime(&midnight)
        .earliest()
        .map_or(0, |d| d.timestamp_millis())
}

/// 本地时间 `HH:MM:SS`。
pub fn fmt_clock(ms: i64) -> String {
    fmt_local(ms, "%H:%M:%S")
}

/// 本地时间 `HH:MM`。
pub fn fmt_hm(ms: i64) -> String {
    fmt_local(ms, "%H:%M")
}

/// 本地时间 `MM-DD HH:MM`。
pub fn fmt_minute(ms: i64) -> String {
    fmt_local(ms, "%m-%d %H:%M")
}

/// 本地日期 `YYYY-MM-DD`。
pub fn fmt_date(ms: i64) -> String {
    fmt_local(ms, "%Y-%m-%d")
}

/// 本地时间的 ISO 8601（带时区，精确到秒），例如 `2026-12-01T08:30:05+08:00`。
pub fn fmt_iso_local(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map_or_else(String::new, |d| {
            d.to_rfc3339_opts(chrono::SecondsFormat::Secs, false)
        })
}

fn fmt_local(ms: i64, pattern: &str) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map_or_else(|| "--".to_string(), |d| d.format(pattern).to_string())
}

/// 时长：`45 分`、`2 小时 13 分`。
pub fn fmt_span(ms: i64) -> String {
    let m = (ms.max(0) + 59_999) / 60_000;
    match (m / 60, m % 60) {
        (0, m) => format!("{m} 分"),
        (h, 0) => format!("{h} 小时"),
        (h, m) => format!("{h} 小时 {m} 分"),
    }
}

fn group3(digits: &str) -> String {
    let n = digits.len();
    let mut out = String::with_capacity(n + n / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (n - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// 1234567 → `1,234,567`
pub fn fmt_int(n: u64) -> String {
    group3(&n.to_string())
}

/// token 数的短格式：`950`、`12.3K`、`4.6M`、`2.04B`
pub fn fmt_tokens(n: u64) -> String {
    let f = n as f64;
    match n {
        0..=999 => n.to_string(),
        1_000..=999_999 => format!("{:.1}K", f / 1e3),
        1_000_000..=999_999_999 => format!("{:.1}M", f / 1e6),
        _ => format!("{:.2}B", f / 1e9),
    }
}

/// 美元：不到 1 美元保留 4 位小数，否则保留 2 位并加千分位。
pub fn fmt_usd(x: f64) -> String {
    fmt_currency(x, "$")
}

fn fmt_currency(x: f64, symbol: &str) -> String {
    if !x.is_finite() {
        return "-".to_string();
    }
    if x.abs() < 1.0 {
        return format!("{symbol}{x:.4}");
    }
    let cents = (x.abs() * 100.0).round() as u64;
    let sign = if x < 0.0 { "-" } else { "" };
    format!(
        "{sign}{symbol}{}.{:02}",
        group3(&(cents / 100).to_string()),
        cents % 100
    )
}

/// 按显示货币格式化美元金额：`USD` 原样，`CNY` 按汇率折成人民币。
pub fn fmt_money(usd: f64, currency: &str, cny_rate: f64) -> String {
    match currency {
        "CNY" => fmt_currency(usd * cny_rate, "¥"),
        _ => fmt_usd(usd),
    }
}

/// 金额（短）：不到 1 也只保留 2 位小数。托盘、悬浮窗这种地方用。
pub fn fmt_money_short(usd: f64, currency: &str, cny_rate: f64) -> String {
    let (v, symbol) = if currency == "CNY" {
        (usd * cny_rate, "¥")
    } else {
        (usd, "$")
    };
    if v.is_finite() && v.abs() < 1.0 {
        format!("{symbol}{v:.2}")
    } else {
        fmt_money(usd, currency, cny_rate)
    }
}

pub fn fmt_bytes(n: u64) -> String {
    let f = n as f64;
    if f >= 1e9 {
        format!("{:.2} GB", f / 1e9)
    } else if f >= 1e6 {
        format!("{:.1} MB", f / 1e6)
    } else if f >= 1e3 {
        format!("{:.1} KB", f / 1e3)
    } else {
        format!("{n} B")
    }
}

/// 终端显示宽度：中日韩文字和全角符号占 2 列。
pub fn display_width(s: &str) -> usize {
    s.chars().map(char_width).sum()
}

fn char_width(c: char) -> usize {
    match c as u32 {
        0x1100..=0x115F
        | 0x2E80..=0x303E
        | 0x3041..=0x33FF
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xA000..=0xA4CF
        | 0xAC00..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F
        | 0xFF00..=0xFF60
        | 0xFFE0..=0xFFE6
        | 0x20000..=0x3FFFD => 2,
        _ => 1,
    }
}

/// 按显示宽度补空格；`right` 为真时右对齐。
pub fn pad(s: &str, width: usize, right: bool) -> String {
    let w = display_width(s);
    if w >= width {
        return s.to_string();
    }
    let fill = " ".repeat(width - w);
    if right {
        format!("{fill}{s}")
    } else {
        format!("{s}{fill}")
    }
}

/// 超过显示宽度时截断并加省略号。
pub fn truncate_width(s: &str, max: usize) -> String {
    if display_width(s) <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut w = 0;
    for c in s.chars() {
        let cw = char_width(c);
        if w + cw + 1 > max {
            break;
        }
        out.push(c);
        w += cw;
    }
    out.push('…');
    out
}

/// 打印一张对齐的表格（列间隔两个空格，整体缩进两格）。
pub fn print_table(headers: &[&str], rows: &[Vec<String>], right: &[bool]) {
    let n = headers.len();
    let mut widths: Vec<usize> = headers.iter().map(|h| display_width(h)).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate().take(n) {
            widths[i] = widths[i].max(display_width(cell));
        }
    }
    let line = |cells: &[String]| -> String {
        let parts: Vec<String> = cells
            .iter()
            .enumerate()
            .take(n)
            .map(|(i, c)| pad(c, widths[i], right.get(i).copied().unwrap_or(false)))
            .collect();
        parts.join("  ").trim_end().to_string()
    };
    let header: Vec<String> = headers.iter().map(|h| h.to_string()).collect();
    println!("  {}", line(&header));
    for row in rows {
        println!("  {}", line(row));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        assert_eq!(fmt_int(1_234_567), "1,234,567");
        assert_eq!(fmt_int(999), "999");
        assert_eq!(fmt_tokens(950), "950");
        assert_eq!(fmt_tokens(12_345), "12.3K");
        assert_eq!(fmt_tokens(2_040_000_000), "2.04B");
        assert_eq!(fmt_usd(0.2120274), "$0.2120");
        assert_eq!(fmt_usd(1234.567), "$1,234.57");
        assert_eq!(display_width("会话 ab"), 7);
        assert_eq!(pad("费用", 6, true), "  费用");
        assert_eq!(truncate_width("一二三四五", 7), "一二三…");
    }

    #[test]
    fn parses_timestamps() {
        assert_eq!(parse_ts_ms("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(
            parse_ts_ms("2026-11-20T08:00:00+08:00"),
            Some(1_795_132_800_000)
        );
        assert_eq!(parse_ts_ms("昨天"), None);
    }
}
