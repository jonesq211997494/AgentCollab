//! tokenpulse：AgentCollab 内置的用量监控核心（来自 TokenPulse 1.0.0），同时也是命令行工具。
//! 桌面界面由 AgentCollab 提供，见 `tokenpulse::bridge`。
//!
//! - `tokenpulse bridge`：桥接模式，由 AgentCollab 自动拉起，在标准输入输出上交换 JSON 行
//! - `tokenpulse scan`：增量扫描日志并入库，打印今天 / 近 7 天 / 近 30 天 / 全部的汇总
//! - `tokenpulse tail`：持续监听，有新请求立即打印一行
//! - `tokenpulse reconcile`：和 Claude Code 自报的费用对账
//! - `tokenpulse quota`：Claude 订阅 5 小时窗口的额度估算，`--backtest` 回放历史检验提醒规则
//! - `tokenpulse sources`：各 agent 的日志目录和入库情况、agent 自己报告的额度
//! - `tokenpulse serve`：不开界面，采集日志并运行本地服务（OTLP 接收、本地 API、API 代理）
//! - `tokenpulse export`：导出用量（每次请求、按天汇总或按会话；CSV / JSON）
//! - `tokenpulse prices`：用到的模型和单价；`--set` / `--unset` 设置或删除手动价格
//!
//! 不带子命令时打印帮助。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context as _, Result};
use clap::{CommandFactory as _, Parser, Subcommand};

use tokenpulse::adapters;
use tokenpulse::collector::{Collector, ScanReport, TailControl};
use tokenpulse::export;
use tokenpulse::pipeline::pricing::{PriceOverride, Pricing};
use tokenpulse::pipeline::reconcile::{self, Report, Status};
use tokenpulse::quota;
use tokenpulse::server;
use tokenpulse::store::settings::Settings;
use tokenpulse::store::sources::{AgentSource, ModelPriceRow, OfficialQuota, Sources};
use tokenpulse::store::{self, Change, EventRow, Store};
use tokenpulse::util::{
    fmt_bytes, fmt_clock, fmt_date, fmt_hm, fmt_int, fmt_minute, fmt_span, fmt_tokens, fmt_usd,
    local_day_start_ms, now_ms, pad, parse_local_date, print_table, truncate_width,
};

#[derive(Parser)]
#[command(
    name = "tokenpulse",
    version,
    about = "本机 AI agent token 用量监控（AgentCollab 内置）。桌面界面在 AgentCollab 的「用量」里"
)]
struct Cli {
    /// 数据库路径（默认 ~/.local/share/tokenpulse/usage.db，也可用环境变量 TOKENPULSE_DB）
    #[arg(long, global = true)]
    db: Option<PathBuf>,
    /// Claude Code 日志目录，可重复（默认自动发现 ~/.claude/projects）
    #[arg(long, global = true)]
    root: Vec<PathBuf>,
    /// 价格表 JSON（默认用内置价格表，格式同 pricing/models.json）
    #[arg(long, global = true)]
    pricing: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// 桥接模式：给 AgentCollab 用，标准输入输出上一行一个 JSON（由 AgentCollab 自动拉起）
    #[command(hide = true)]
    Bridge,
    /// 扫描日志并入库，打印汇总
    Scan {
        /// 忽略读取进度全部重读（价格表更新后用来重新计价）
        #[arg(long)]
        full: bool,
    },
    /// 持续监听日志，有新请求立即显示
    Tail {
        /// 每个请求输出一行 JSON（说明文字写到 stderr）
        #[arg(long)]
        json: bool,
    },
    /// 和 Claude Code 自报的累计费用对账
    Reconcile {
        /// 列出每个会话的对账结果
        #[arg(short, long)]
        verbose: bool,
    },
    /// Claude 订阅 5 小时窗口的额度估算
    Quota {
        /// 用全部历史回放"即将触顶"提醒，看能提前多久
        #[arg(long)]
        backtest: bool,
        /// 回测用的提前量（分钟），默认取设置里的值
        #[arg(long)]
        lead: Option<f64>,
    },
    /// 各 agent 的日志目录和入库情况，以及 agent 自己报告的额度
    Sources,
    /// 不开界面，持续采集日志并运行本地服务（OTLP 接收、本地 API，可选 API 代理），Ctrl-C 退出
    Serve {
        /// OTLP 接收的端口（默认取设置里的，没设置过是 4318）
        #[arg(long)]
        otlp_port: Option<u16>,
        /// 本地 API 和代理的端口（默认取设置里的，没设置过是 8787）
        #[arg(long)]
        http_port: Option<u16>,
        /// 不开 OTLP 接收
        #[arg(long)]
        no_otlp: bool,
        /// 不开本地 API
        #[arg(long)]
        no_api: bool,
        /// 同时开 API 代理（上游见 README）
        #[arg(long)]
        proxy: bool,
    },
    /// 导出用量（CSV / JSON）。只有用量数字和时间、会话 ID、项目、模型，不含会话标题和对话内容
    Export {
        /// 内容
        #[arg(long, value_enum, default_value_t = export::Kind::Daily)]
        kind: export::Kind,
        /// 格式；不写时按输出文件的扩展名，都没有就是 CSV
        #[arg(long, value_enum)]
        format: Option<export::Format>,
        /// 从哪天开始（本地日期，含）
        #[arg(long, value_name = "YYYY-MM-DD")]
        from: Option<String>,
        /// 到哪天为止（本地日期，含）
        #[arg(long, value_name = "YYYY-MM-DD")]
        to: Option<String>,
        /// 最近几天（含今天），代替 --from
        #[arg(long, conflicts_with = "from", value_parser = clap::value_parser!(u64).range(1..))]
        days: Option<u64>,
        /// 写到文件（CSV 带 BOM，Excel 直接打开）；不写时输出到标准输出
        #[arg(short, long, value_name = "FILE")]
        output: Option<PathBuf>,
    },
    /// 用到的模型和单价（美元 / 百万 token）；可以设置手动价格，代替内置价格或补上缺的
    Prices {
        /// 设置手动价格，可重复。格式：模型=输入,输出[,缓存读,缓存写5分钟,缓存写1小时]；
        /// 不写的缓存价按输入价算
        #[arg(long, value_name = "MODEL=IN,OUT[,CR,CW5M,CW1H]")]
        set: Vec<String>,
        /// 删除某个模型的手动价格（恢复内置价格），可重复
        #[arg(long, value_name = "MODEL")]
        unset: Vec<String>,
    },
    /// 悬浮窗进程（由桥接进程自动拉起，不用手动运行）
    #[command(hide = true)]
    Float {
        #[arg(long, allow_hyphen_values = true)]
        x: Option<i32>,
        #[arg(long, allow_hyphen_values = true)]
        y: Option<i32>,
        /// x 是右边缘（见 `float::Anchor`）
        #[arg(long)]
        right: bool,
        #[arg(long)]
        expanded: bool,
        #[arg(long, default_value_t = 0.92)]
        opacity: f64,
    },
}

fn main() {
    let cli = Cli::parse();
    let result = match cli.cmd {
        None => Cli::command().print_help().map_err(anyhow::Error::from),
        Some(Cmd::Bridge) => run_bridge(cli.db, cli.root, cli.pricing),
        Some(Cmd::Float {
            x,
            y,
            right,
            expanded,
            opacity,
        }) => run_float(
            x.zip(y)
                .map(|(x, y)| tokenpulse::float::Anchor { x, y, right }),
            expanded,
            opacity,
        ),
        Some(cmd) => {
            restore_default_sigpipe();
            run_cli(cli.db, cli.root, cli.pricing, cmd)
        }
    };
    if let Err(e) = result {
        eprintln!("错误：{e:#}");
        std::process::exit(1);
    }
}

/// Rust 程序默认忽略 SIGPIPE，输出管道被关掉后（比如 `tokenpulse tail | head`）`println!` 会 panic。
/// 命令行工具的惯例是直接退出，所以命令行模式下恢复系统默认处理；桥接模式保持忽略（宿主退出时自己收尾）。
fn restore_default_sigpipe() {
    #[cfg(unix)]
    {
        // SAFETY: 在 main 开头、还没有起任何线程时调用，只是把一个信号恢复成默认处理
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        }
    }
}

fn load_pricing(path: Option<&Path>) -> Result<Pricing> {
    match path {
        Some(p) => Pricing::from_path(p),
        None => Ok(Pricing::builtin()),
    }
}

/// 桥接模式（见 `tokenpulse::bridge`），直到 AgentCollab 关掉标准输入。
fn run_bridge(db: Option<PathBuf>, roots: Vec<PathBuf>, pricing: Option<PathBuf>) -> Result<()> {
    tokenpulse::bridge::run(tokenpulse::bridge::Options {
        db: db.unwrap_or_else(store::default_path),
        roots,
        pricing: load_pricing(pricing.as_deref())?,
    })
}

#[cfg(all(feature = "float", target_os = "linux"))]
fn run_float(pos: Option<tokenpulse::float::Anchor>, expanded: bool, opacity: f64) -> Result<()> {
    tokenpulse::float::ui::run(tokenpulse::float::ui::Options {
        pos,
        expanded,
        opacity,
    })
}

#[cfg(not(all(feature = "float", target_os = "linux")))]
fn run_float(
    _pos: Option<tokenpulse::float::Anchor>,
    _expanded: bool,
    _opacity: f64,
) -> Result<()> {
    anyhow::bail!("悬浮窗只在带 float 特性的 Linux 版本里有")
}

fn run_cli(
    db: Option<PathBuf>,
    roots: Vec<PathBuf>,
    pricing: Option<PathBuf>,
    cmd: Cmd,
) -> Result<()> {
    let db_path = db.unwrap_or_else(store::default_path);
    let mut store = Store::open(&db_path)?;
    let base = load_pricing(pricing.as_deref())?;
    // 设置里的手动价格和界面共用；口径变了（价格表升级、改了手动价格）先把已入库的重新计价
    let pricing = base
        .clone()
        .with_overrides(&store.settings()?.price_overrides);
    if let Some(n) = store.ensure_priced(&pricing)?.filter(|&n| n > 0) {
        eprintln!(
            "计价口径变了（{}），已重新计算 {} 次请求的费用",
            pricing.label(),
            fmt_int(n as u64)
        );
    }
    let collector = Collector::new(adapters::all(roots));
    if collector.roots().is_empty() {
        eprintln!(
            "提示：没有找到任何 agent 的日志目录。Claude Code 的目录可以用 --root 指定；\
             tokenpulse sources 列出会去找的位置"
        );
    }

    match cmd {
        Cmd::Scan { full } => {
            if full {
                store.reset_progress()?;
            }
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            print_scan(&rep, &store, &pricing)?;
        }
        Cmd::Tail { json } => run_tail(&collector, &mut store, pricing, json)?,
        Cmd::Reconcile { verbose } => {
            // 先增量入库，保证对的是最新数据
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            if rep.stats.new_events + rep.stats.updated_events > 0 {
                println!(
                    "（先增量入库：新增 {} 次请求，更新 {}）\n",
                    fmt_int(rep.stats.new_events as u64),
                    fmt_int(rep.stats.updated_events as u64)
                );
            }
            print_errors(&rep.errors);
            let report = reconcile::run(&store, &pricing)?;
            print_reconcile(&report, verbose);
        }
        Cmd::Quota { backtest, lead } => {
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            print_errors(&rep.errors);
            let settings = store.settings()?;
            let now = now_ms();
            let st = quota::load(&store, now, &quota::Options::from(&settings))?;
            print_quota(&st, &settings);
            if backtest {
                let lead = lead.unwrap_or(settings.quota_lead_min as f64);
                let events = store.cost_series(quota::AGENT, 0, now + 1)?;
                print_backtest(now, &events, &quota::hits(&store, 0)?, lead);
            }
        }
        Cmd::Sources => {
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            print_errors(&rep.errors);
            let agents = collector
                .adapters()
                .into_iter()
                .map(|(id, info, roots)| AgentSource::new(id, info, &roots))
                .collect();
            let sources = store.sources(agents, &pricing.label())?;
            let now = now_ms();
            let official = store.official_quotas(now - 8 * 86_400_000)?;
            print_sources(&sources, &official, now);
        }
        Cmd::Serve {
            otlp_port,
            http_port,
            no_otlp,
            no_api,
            proxy,
        } => {
            let settings = store.settings()?;
            let mut s = settings.clone();
            s.otlp_port = otlp_port.unwrap_or(s.otlp_port);
            s.http_port = http_port.unwrap_or(s.http_port);
            let s = s.sanitized();
            let opts = server::Options {
                otlp: (!no_otlp).then_some(s.otlp_port),
                http: s.http_port,
                api: !no_api,
                proxy,
            };
            run_serve(&collector, &mut store, pricing, opts, settings)?;
        }
        Cmd::Export {
            kind,
            format,
            from,
            to,
            days,
            output,
        } => {
            let date = |s: &str, next_day: bool| {
                parse_local_date(s, next_day).with_context(|| format!("日期要写成 YYYY-MM-DD：{s}"))
            };
            let since = match (days, &from) {
                (Some(d), _) => Some(local_day_start_ms(d - 1)),
                (None, Some(f)) => Some(date(f, false)?),
                (None, None) => None,
            };
            let until = to.as_deref().map(|t| date(t, true)).transpose()?;
            // 先增量入库，导出的是最新数据
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            print_errors(&rep.errors);
            let settings = store.settings()?;
            let format = format
                .or_else(|| output.as_deref().and_then(export::Format::from_path))
                .unwrap_or(export::Format::Csv);
            let opts = export::Options {
                kind,
                format,
                since,
                until,
                cny_rate: (settings.currency == "CNY").then_some(settings.cny_rate),
                bom: output.is_some(),
            };
            match &output {
                Some(path) => {
                    let (rows, bytes) = export::to_file(&store, &opts, path)?;
                    eprintln!(
                        "已导出 {} 行（{}）到 {}",
                        fmt_int(rows),
                        fmt_bytes(bytes),
                        path.display()
                    );
                }
                None => {
                    export::write(&store, &opts, &mut std::io::stdout().lock())?;
                }
            }
        }
        Cmd::Prices { set, unset } => {
            // 先增量入库，列出的是最新的模型
            let rep = collector.scan(&mut store, &pricing, None, false)?;
            print_errors(&rep.errors);
            let pricing = if set.is_empty() && unset.is_empty() {
                pricing
            } else {
                let mut settings = store.settings()?;
                for raw in &set {
                    let o = parse_price(raw)?;
                    settings.price_overrides.retain(|p| p.model != o.model);
                    settings.price_overrides.push(o);
                }
                for m in &unset {
                    let key = tokenpulse::pipeline::pricing::normalize_model(m);
                    let before = settings.price_overrides.len();
                    settings.price_overrides.retain(|p| p.model != key);
                    if settings.price_overrides.len() == before {
                        eprintln!("{key} 没有手动价格，跳过");
                    }
                }
                let saved = store.save_settings(&settings)?;
                let pricing = base.with_overrides(&saved.price_overrides);
                let n = store.reprice(&pricing)?;
                println!(
                    "已保存 {} 项手动价格，重新计算了 {} 次请求的费用\n",
                    saved.price_overrides.len(),
                    fmt_int(n as u64)
                );
                pricing
            };
            print_prices(&store.model_prices(&pricing)?, &pricing);
        }
        // 在 main 里就分出去了，走不到这里
        Cmd::Float { .. } | Cmd::Bridge => unreachable!("悬浮窗和桥接模式不走命令行流程"),
    }
    Ok(())
}

fn run_serve(
    collector: &Collector,
    store: &mut Store,
    pricing: Pricing,
    opts: server::Options,
    settings: Settings,
) -> Result<()> {
    anyhow::ensure!(
        opts.any(),
        "OTLP 接收、本地 API、代理都关掉了，没有可运行的服务"
    );
    let pricing = Arc::new(pricing);
    let shared = Arc::clone(&pricing);
    let hooks = server::Hooks {
        pricing: Box::new(move || Arc::clone(&shared)),
        settings: Box::new(move || settings.clone()),
        on_change: Box::new(|st| {
            for e in &st.changed {
                print_event(e, false);
            }
        }),
    };
    let srv = server::Server::start(store.path(), opts.clone(), hooks)?;
    let st = srv.status();
    let mut ok = false;
    if st.otlp.enabled {
        match &st.otlp.error {
            None => {
                ok = true;
                println!(
                    "OTLP 接收：http://127.0.0.1:{}（/v1/logs、/v1/traces，protobuf 或 JSON）",
                    st.otlp.port
                );
            }
            Some(e) => eprintln!("OTLP 接收没有启动：{e}"),
        }
    }
    if st.http.enabled {
        match &st.http.error {
            None => {
                ok = true;
                if opts.api {
                    println!("本地 API：http://127.0.0.1:{}/api/v1/summary", st.http.port);
                }
                if opts.proxy {
                    println!(
                        "API 代理：http://127.0.0.1:{}/<上游>，例如 /anthropic、/openai",
                        st.http.port
                    );
                }
            }
            Some(e) => eprintln!("本地 API / 代理没有启动：{e}"),
        }
    }
    anyhow::ensure!(ok, "没有一个服务启动成功");

    let rep = collector.scan(store, &pricing, None, false)?;
    print_errors(&rep.errors);
    println!(
        "日志已入库：新增 {} 次请求。有新请求会立即显示，Ctrl-C 退出",
        fmt_int(rep.stats.new_events as u64)
    );
    collector.tail(
        store,
        || Arc::clone(&pricing),
        &TailControl::default(),
        || {},
        |res| match res {
            Ok(rep) => {
                for r in &rep.new_roots {
                    println!("发现新的数据目录：{}", r.path.display());
                }
                for e in &rep.stats.changed {
                    print_event(e, false);
                }
            }
            Err(e) => eprintln!("扫描失败：{e:#}"),
        },
    )?;
    drop(srv);
    Ok(())
}

/// `--set` 的参数：`模型=输入,输出[,缓存读,缓存写5分钟,缓存写1小时]`，单位美元 / 百万 token。
/// 不写的缓存价按输入价算（和界面一致）：宁可算多，不把缓存命中的 token 当成免费的。
fn parse_price(raw: &str) -> Result<PriceOverride> {
    let bad = || format!("手动价格要写成 模型=输入,输出[,缓存读,缓存写5分钟,缓存写1小时]：{raw}");
    let (model, nums) = raw.rsplit_once('=').with_context(bad)?;
    let nums: Vec<f64> = nums
        .split(',')
        .map(|x| x.trim().parse::<f64>())
        .collect::<std::result::Result<_, _>>()
        .with_context(bad)?;
    anyhow::ensure!((2..=5).contains(&nums.len()), bad());
    let at = |i: usize| nums.get(i).copied().unwrap_or(nums[0]);
    PriceOverride {
        model: model.to_string(),
        input: at(0),
        output: at(1),
        cache_read: at(2),
        cache_write_5m: at(3),
        cache_write_1h: at(4),
    }
    .checked()
    .map_err(anyhow::Error::msg)
}

fn print_prices(rows: &[ModelPriceRow], pricing: &Pricing) {
    if rows.is_empty() {
        println!("库里还没有请求，也没有手动价格");
    } else {
        let num = |x: f64| {
            let s = format!("{x:.4}");
            s.trim_end_matches('0').trim_end_matches('.').to_string()
        };
        let table: Vec<Vec<String>> = rows
            .iter()
            .map(|r| {
                let origin = match r.origin {
                    "manual" => "手动",
                    "builtin" if r.tiered => "内置（分档）",
                    "builtin" => "内置",
                    _ => "缺失",
                };
                let p = r.price;
                let cell = |f: fn(&tokenpulse::store::sources::PriceDto) -> f64| {
                    p.as_ref().map_or_else(|| "—".to_string(), |p| num(f(p)))
                };
                vec![
                    r.model.clone(),
                    fmt_int(r.requests as u64),
                    if r.unpriced > 0 {
                        fmt_int(r.unpriced as u64)
                    } else {
                        String::new()
                    },
                    origin.to_string(),
                    cell(|p| p.input),
                    cell(|p| p.output),
                    cell(|p| p.cache_read),
                    cell(|p| p.cache_write_5m),
                    cell(|p| p.cache_write_1h),
                ]
            })
            .collect();
        print_table(
            &[
                "模型",
                "请求",
                "缺价",
                "价格",
                "输入",
                "输出",
                "缓存读",
                "缓存写5m",
                "缓存写1h",
            ],
            &table,
            &[false, true, true, false, true, true, true, true, true],
        );
    }
    println!(
        "\n单价：美元 / 百万 token，分档计价的取最低一档。价格表 {}",
        pricing.label()
    );
}

fn print_sources(s: &Sources, official: &[OfficialQuota], now: i64) {
    println!("数据源");
    for a in &s.agents {
        let tag = if a.verified {
            ""
        } else {
            "（格式未核对）"
        };
        println!();
        println!("  {}{tag}", a.name);
        if a.roots.is_empty() {
            println!("    没有找到日志，找过：");
            for c in &a.candidates {
                println!("      {c}");
            }
        } else {
            for r in &a.roots {
                println!("    {r}");
            }
            let span = match (a.first_ts, a.last_ts) {
                (Some(f), Some(l)) => format!(" · {} 至 {}", fmt_date(f), fmt_minute(l)),
                _ => String::new(),
            };
            println!(
                "    {} 个文件 · {} 次请求{span}",
                fmt_int(a.files as u64),
                fmt_int(a.events as u64)
            );
        }
        if !a.note.is_empty() {
            println!("    说明：{}", a.note);
        }
    }

    if !official.is_empty() {
        println!("\nagent 报告的额度");
        let rows: Vec<Vec<String>> = official
            .iter()
            .map(|o| {
                let reset = o.resets_at.filter(|&t| t > now);
                vec![
                    o.agent.clone(),
                    o.limit.clone(),
                    if o.resets_at.is_some() && reset.is_none() {
                        "已重置".to_string()
                    } else {
                        format!("{:.0}%", o.used_pct * 100.0)
                    },
                    reset.map_or_else(|| "--".to_string(), fmt_minute),
                    fmt_minute(o.ts),
                ]
            })
            .collect();
        print_table(
            &["agent", "限额", "已用", "重置时间", "记录时间"],
            &rows,
            &[false, false, true, false, false],
        );
    }

    let d = &s.db;
    println!("\n数据库  {}", d.path);
    println!(
        "  {} · {} 次请求 · {} 个会话 · {} 条额度记录 · 结构版本 {} · 价格表 {}",
        fmt_bytes(d.size_bytes),
        fmt_int(d.events as u64),
        fmt_int(d.sessions as u64),
        fmt_int(d.quota_events as u64),
        d.schema_version,
        d.pricing_version
    );
}

fn print_quota(st: &quota::Status, s: &Settings) {
    println!("Claude 5 小时窗口（按本机日志估算，网页版、手机等其他地方的用量看不到）\n");
    match (&st.window, st.state) {
        (Some(w), "limited") => println!(
            "状态：已触顶，{} 重置（还要等 {}）",
            fmt_hm(w.end),
            fmt_span(w.end - st.now)
        ),
        (Some(w), _) => println!(
            "状态：进行中，窗口 {} – {}（还剩 {}）",
            fmt_minute(w.start),
            fmt_hm(w.end),
            fmt_span(w.end - st.now)
        ),
        _ => println!("状态：空闲，下一次请求开始新窗口"),
    }
    if let Some(w) = &st.window {
        let cap = st.cap.map_or_else(
            || "上限未知".to_string(),
            |c| format!("上限约 {}", fmt_usd(c)),
        );
        let pct = st
            .used_pct
            .map_or_else(String::new, |p| format!("（{:.0}%）", p * 100.0));
        println!(
            "已用 {} / {cap}{pct}，{} 次请求",
            fmt_usd(w.used),
            fmt_int(w.requests as u64)
        );
        if st.over_cap {
            println!("已经超过估计的上限，还没被拒：这个窗口的实际上限比估计的高");
        }
        if st.state == "active" && st.rate > 0.0 && !st.over_cap {
            let when = match st.eta {
                Some(t) => format!("预计 {} 触顶", fmt_hm(t)),
                None => "按这个速度窗口结束前用不完".to_string(),
            };
            println!("近 20 分钟平均每分钟 {}，{when}", fmt_usd(st.rate));
        }
    }
    match &st.estimate {
        Some(e) => println!(
            "上限估计：近 30 天 {} 个触顶窗口，中位数 {}，25% 分位 {}，范围 {} – {}",
            e.samples,
            fmt_usd(e.median),
            fmt_usd(e.low),
            fmt_usd(e.min),
            fmt_usd(e.max)
        ),
        None => println!("上限估计：近 30 天没有触顶记录，暂时估不出来（可以在设置里手动填）"),
    }
    if st.cap_source == "manual" {
        println!("当前使用手动设置的上限");
    }
    if let Some(a) = st.alert_cap {
        println!(
            "提醒：预计 {} 分钟内用到 {} 时提醒",
            s.quota_lead_min,
            fmt_usd(a)
        );
    }
    println!(
        "近 7 天：用量 {}，触顶 {} 次",
        fmt_usd(st.week_used),
        st.week_hits
    );

    if st.history.is_empty() {
        return;
    }
    println!();
    let rows: Vec<Vec<String>> = st
        .history
        .iter()
        .take(12)
        .map(|w| {
            vec![
                fmt_minute(w.start),
                fmt_hm(w.end),
                if w.anchored { "准确" } else { "推算" }.to_string(),
                w.hit_at.map_or_else(|| "-".to_string(), fmt_hm),
                fmt_int(w.requests as u64),
                fmt_usd(w.used),
                w.used_at_hit.map_or_else(|| "-".to_string(), fmt_usd),
            ]
        })
        .collect();
    print_table(
        &[
            "最近的窗口",
            "结束",
            "起止",
            "触顶",
            "请求",
            "用量",
            "触顶前用量",
        ],
        &rows,
        &[false, false, false, false, true, true, true],
    );
}

fn print_backtest(now: i64, events: &[(i64, f64)], hits: &[quota::Hit], lead: f64) {
    println!(
        "\n回测：预计 {lead:.0} 分钟内触顶时提醒，速率取近 20 分钟；\
         上限只用当时已有的触顶记录估算，不足 3 次时不评估"
    );
    let mut rows = Vec::new();
    for (name, conservative) in [("上限取中位数", false), ("上限取 25% 分位", true)] {
        let bt = quota::backtest(
            now,
            events,
            hits,
            quota::Rule {
                lead_min: lead,
                conservative,
            },
        );
        let count = |f: fn(f64) -> bool| bt.leads.iter().flatten().filter(|&&x| f(x)).count();
        let detail: Vec<String> = bt
            .leads
            .iter()
            .map(|x| x.map_or_else(|| "—".to_string(), |v| format!("{v:.0}")))
            .collect();
        rows.push(vec![
            name.to_string(),
            count(|x| x >= 30.0).to_string(),
            count(|x| (10.0..30.0).contains(&x)).to_string(),
            count(|x| x < 10.0).to_string(),
            bt.leads.iter().filter(|x| x.is_none()).count().to_string(),
            format!("{}/{}", bt.false_alarms, bt.quiet),
            detail.join(","),
        ]);
    }
    print_table(
        &[
            "规则",
            "提前≥30分",
            "10–30",
            "<10",
            "漏报",
            "误报/未触顶",
            "各触顶窗口提前（分钟）",
        ],
        &rows,
        &[false, true, true, true, true, true, false],
    );
}

fn print_scan(rep: &ScanReport, store: &Store, pricing: &Pricing) -> Result<()> {
    let s = &rep.stats;
    println!(
        "扫描完成：{} 个日志文件，读取 {} 个（{}），用时 {:.2} 秒",
        rep.files,
        rep.files_read,
        fmt_bytes(rep.bytes),
        rep.elapsed.as_secs_f64()
    );
    println!(
        "新增 {} 次请求，更新 {}，合并重复行 {}，费用快照 {}，会话标题更新 {}",
        fmt_int(s.new_events as u64),
        fmt_int(s.updated_events as u64),
        fmt_int(s.duplicate_lines as u64),
        s.snapshots,
        s.titles
    );
    if rep.resets > 0 {
        println!(
            "有 {} 个文件被整体改写，已从头重读（按请求去重，不会重复计数）",
            rep.resets
        );
    }
    print_errors(&rep.errors);

    println!();
    let ranges: [(&str, Option<i64>); 4] = [
        ("今天", Some(local_day_start_ms(0))),
        ("近 7 天", Some(local_day_start_ms(6))),
        ("近 30 天", Some(local_day_start_ms(29))),
        ("全部", None),
    ];
    let mut rows = Vec::new();
    for (name, since) in ranges {
        let t = store.totals(since)?;
        rows.push(vec![
            name.to_string(),
            fmt_int(t.sessions as u64),
            fmt_int(t.requests as u64),
            fmt_tokens(t.tokens.input),
            fmt_tokens(t.tokens.output),
            fmt_tokens(t.tokens.cache_read),
            fmt_tokens(t.tokens.cache_write()),
            fmt_tokens(t.tokens.total()),
            cost_cell(t.cost, t.missing_price),
        ]);
    }
    print_table(
        &[
            "范围",
            "会话",
            "请求",
            "输入",
            "输出",
            "缓存读",
            "缓存写",
            "合计",
            "费用",
        ],
        &rows,
        &[false, true, true, true, true, true, true, true, true],
    );

    let models = store.by_model(None)?;
    if !models.is_empty() {
        println!();
        let rows: Vec<Vec<String>> = models
            .iter()
            .map(|m| {
                vec![
                    m.model.clone(),
                    fmt_int(m.requests as u64),
                    fmt_tokens(m.tokens.input),
                    fmt_tokens(m.tokens.output),
                    fmt_tokens(m.tokens.cache_read),
                    fmt_tokens(m.tokens.cache_write()),
                    cost_cell(m.cost, m.missing_price),
                ]
            })
            .collect();
        print_table(
            &[
                "模型（全部）",
                "请求",
                "输入",
                "输出",
                "缓存读",
                "缓存写",
                "费用",
            ],
            &rows,
            &[false, true, true, true, true, true, true],
        );
    }

    let all = store.totals(None)?;
    if all.missing_price > 0 {
        println!(
            "\n有 {} 次请求的模型不在价格表里，记为“价格缺失”，没有算进费用",
            fmt_int(all.missing_price as u64)
        );
    }
    println!(
        "\n价格表 {} · 数据库 {}",
        pricing.label(),
        store.path().display()
    );
    Ok(())
}

fn cost_cell(cost: f64, missing: i64) -> String {
    if missing > 0 {
        format!("{}（{} 次缺价）", fmt_usd(cost), missing)
    } else {
        fmt_usd(cost)
    }
}

fn print_errors(errors: &[(String, String)]) {
    if errors.is_empty() {
        return;
    }
    eprintln!("有 {} 个文件读取失败：", errors.len());
    for (path, why) in errors.iter().take(5) {
        eprintln!("  {path}：{why}");
    }
    if errors.len() > 5 {
        eprintln!("  ……");
    }
}

fn run_tail(collector: &Collector, store: &mut Store, pricing: Pricing, json: bool) -> Result<()> {
    let rep = collector.scan(store, &pricing, None, false)?;
    let today = store.totals(Some(local_day_start_ms(0)))?;
    // --json 时 stdout 只放事件，说明文字写到 stderr
    let say = |s: String| {
        if json {
            eprintln!("{s}");
        } else {
            println!("{s}");
        }
    };
    say(format!(
        "已入库：新增 {} 次请求（读取 {}，{:.2} 秒）",
        fmt_int(rep.stats.new_events as u64),
        fmt_bytes(rep.bytes),
        rep.elapsed.as_secs_f64()
    ));
    say(format!(
        "今天：{} 次请求，{} token，{}",
        fmt_int(today.requests as u64),
        fmt_tokens(today.tokens.total()),
        cost_cell(today.cost, today.missing_price)
    ));
    print_errors(&rep.errors);

    // 同一个文件的读取错误只提示一次
    let mut shown: HashSet<String> = rep.errors.iter().map(|(p, _)| p.clone()).collect();
    let pricing = Arc::new(pricing);
    collector.tail(
        store,
        || Arc::clone(&pricing),
        &TailControl::default(),
        || {
            // 监听生效后才提示，之后写入的请求不会漏
            for r in collector.roots() {
                say(format!("监听 {}", r.path.display()));
            }
            say("有新请求会立即显示，Ctrl-C 退出".to_string());
        },
        move |res| match res {
            Ok(rep) => {
                for e in &rep.stats.changed {
                    print_event(e, json);
                }
                for (path, why) in &rep.errors {
                    if shown.insert(path.clone()) {
                        eprintln!("读取失败 {path}：{why}");
                    }
                }
            }
            Err(e) => eprintln!("扫描失败：{e:#}"),
        },
    )
}

fn print_event(e: &EventRow, json: bool) {
    let t = &e.tokens;
    if json {
        let change = match e.change {
            Change::New => "new",
            Change::Updated => "updated",
        };
        let v = serde_json::json!({
            "change": change,
            "ts": e.ts,
            "agent": e.agent,
            "session_id": e.session_id,
            "subagent_id": e.subagent_id,
            "project": e.project,
            "model": e.model,
            "input": t.input,
            "output": t.output,
            "reasoning": t.reasoning,
            "cache_read": t.cache_read,
            "cache_write_5m": t.cache_write_5m,
            "cache_write_1h": t.cache_write_1h,
            "web_search": t.web_search,
            "cost_usd": e.cost_usd,
            "key": e.dedupe_key,
        });
        println!("{v}");
        return;
    }
    let mark = match e.change {
        Change::New => "+",
        Change::Updated => "↻",
    };
    // 代理和 OTLP 的"项目"是客户端名 / 服务名，不是路径
    let external = matches!(e.agent, "api" | "otel");
    let project = match e.project.as_deref() {
        Some(p) if external => p.to_string(),
        p => p
            .and_then(|p| Path::new(p).file_name())
            .map_or_else(|| "-".to_string(), |s| s.to_string_lossy().into_owned()),
    };
    let who = match e.agent {
        "api" => "代理",
        "otel" => "OTel",
        _ if e.subagent_id.is_some() => "子代理",
        _ => "主线程",
    };
    let cost = e.cost_usd.map_or_else(|| "价格缺失".to_string(), fmt_usd);
    println!(
        "{}  {}  {}  {}  {}  输入 {} · 输出 {} · 缓存读 {} · 缓存写 {}  {}",
        fmt_clock(e.ts),
        mark,
        pad(&truncate_width(&e.model, 20), 20, false),
        pad(&truncate_width(&project, 16), 16, false),
        who,
        fmt_tokens(t.input),
        fmt_tokens(t.output),
        fmt_tokens(t.cache_read),
        fmt_tokens(t.cache_write()),
        cost
    );
}

fn print_reconcile(r: &Report, verbose: bool) {
    println!("对账：TokenPulse 计算的费用 vs Claude Code 自报的累计费用（cost-state 快照）");
    println!("价格表 {}\n", r.pricing_version);

    let p = &r.price;
    println!("一、价格核对：用快照里记录的 token 数套价格表，和快照自报的费用比");
    if p.checked == 0 {
        println!("  没有可核对的快照");
    } else {
        println!(
            "  核对 {} 条，一致 {} 条，最大偏差 {}",
            p.checked,
            p.matched,
            pct(p.max_rel_diff)
        );
    }
    for (model, (n, why)) in &p.skipped {
        println!("  跳过 {model} {n} 条：{why}");
    }
    for (model, reported, ours) in p.mismatches.iter().take(10) {
        println!(
            "  不一致：{model} 自报 {}，计算 {}",
            fmt_usd(*reported),
            fmt_usd(*ours)
        );
    }

    println!("\n二、覆盖核对：每个会话取最后一次快照，和快照生效前日志里记录的请求比");
    let by = r.by_status();
    if by.is_empty() {
        println!("  没有带费用的快照");
    } else {
        let rows: Vec<Vec<String>> = by
            .iter()
            .map(|(st, (n, reported, logged))| {
                vec![
                    st.label().to_string(),
                    n.to_string(),
                    fmt_usd(*reported),
                    fmt_usd(*logged),
                    fmt_rel(*reported, *logged),
                    st.note().to_string(),
                ]
            })
            .collect();
        print_table(
            &["状态", "会话×模型", "自报", "日志", "偏差", "说明"],
            &rows,
            &[false, true, true, true, true, false],
        );
    }
    let (aligned_rows, aligned_requests) = r.aligned();
    if aligned_rows > 0 {
        println!(
            "  已对齐快照边界 {aligned_rows} 处：快照点之后才写进日志的 {aligned_requests} 条请求其实已算在快照里（逐类 token 完全对上）"
        );
    }
    if r.empty_sessions > 0 {
        println!(
            "  另有 {} 个会话的快照为空（没有费用，日志里也没有对应请求）",
            r.empty_sessions
        );
    }
    let coverage = r.coverage();
    if let Some((reported, logged)) = coverage {
        println!(
            "  快照完整的部分（一致 + 日志少于自报）：自报 {}，日志 {}，偏差 {}",
            fmt_usd(reported),
            fmt_usd(logged),
            fmt_rel(reported, logged)
        );
    }
    let gaps = r.gaps();
    if !gaps.is_empty() {
        println!("  日志少于自报的差额（自报 − 日志，缓存写含 5 分钟和 1 小时）：");
        let rows: Vec<Vec<String>> = gaps
            .iter()
            .map(|g| {
                vec![
                    g.model.clone(),
                    g.entries.to_string(),
                    fmt_tokens(g.tokens.input),
                    fmt_tokens(g.tokens.output),
                    fmt_tokens(g.tokens.cache_read),
                    fmt_tokens(g.tokens.cache_write()),
                    fmt_usd(g.cost),
                ]
            })
            .collect();
        print_table(
            &["模型", "会话", "输入", "输出", "缓存读", "缓存写", "费用"],
            &rows,
            &[false, true, true, true, true, true, true],
        );
    }

    if verbose {
        println!("\n各会话：");
        let mut rows = Vec::new();
        for s in &r.sessions {
            let name = s.title.as_deref().map_or_else(
                || s.session_id.chars().take(8).collect(),
                |t| truncate_width(t, 24),
            );
            for m in &s.models {
                rows.push(vec![
                    name.clone(),
                    m.model.clone(),
                    m.status.label().to_string(),
                    fmt_usd(m.reported_cost),
                    fmt_usd(m.logged_cost),
                    fmt_rel(m.reported_cost, m.logged_cost),
                    fmt_int(m.logged_requests as u64),
                    s.requests_after.to_string(),
                ]);
            }
        }
        print_table(
            &[
                "会话",
                "模型",
                "状态",
                "自报",
                "日志",
                "偏差",
                "日志请求",
                "快照后请求",
            ],
            &rows,
            &[false, false, false, true, true, true, true, true],
        );
    }

    println!("\n结论");
    if p.checked > 0 {
        if p.max_rel_diff < 0.01 {
            println!(
                "  ✓ 计价：{}/{} 条快照复算一致，最大偏差 {}",
                p.matched,
                p.checked,
                pct(p.max_rel_diff)
            );
        } else {
            println!(
                "  ✗ 计价：最大偏差 {}，价格表可能需要更新",
                pct(p.max_rel_diff)
            );
        }
    }
    if let Some((reported, logged)) = coverage {
        let d = (logged - reported) / reported;
        let mark = if d.abs() < 0.01 { "✓" } else { "·" };
        let dir = if d < 0.0 { "少" } else { "多" };
        println!(
            "  {mark} 覆盖：日志算出的费用比 Claude Code 自报{dir} {}",
            pct(d.abs())
        );
        if by.contains_key(&Status::LogLess) {
            println!(
                "    差额是 Claude Code 计了费、但没写进会话日志的请求（例如上下文压缩、后台的小模型请求）"
            );
        }
    }
}

fn pct(x: f64) -> String {
    format!("{:.4}%", x * 100.0)
}

fn fmt_rel(reported: f64, logged: f64) -> String {
    if reported == 0.0 {
        return "-".to_string();
    }
    format!("{:+.2}%", (logged - reported) / reported * 100.0)
}
