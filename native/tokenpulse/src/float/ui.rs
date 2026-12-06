//! 悬浮窗的 GTK 界面（`tokenpulse float` 子命令，由桥接进程拉起）。说明见上一级模块。
//!
//! 操作：左键拖动移动；单击展开 / 收起详情；右键菜单里打开主窗口、调不透明度、隐藏。
//! 窗口在屏幕右半边时，变宽（展开、数字变长）向左长，右边缘不动（见 [`Anchor`]）。

use std::cell::{Cell, RefCell};
use std::io::{BufRead, Write};
use std::rc::Rc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use gtk::prelude::*;
use gtk::{cairo, gdk, glib, pango};

use super::{Anchor, Event, Level, Meter, View, OPACITIES};

/// 启动参数：主进程从设置里带过来。
#[derive(Debug, Clone)]
pub struct Options {
    /// 上次的位置；空或者不在任何屏幕上时放到主屏右上角
    pub pos: Option<Anchor>,
    pub expanded: bool,
    pub opacity: f64,
}

/// 默认位置离屏幕边缘的距离
const MARGIN: i32 = 16;
/// 按下后移动超过这么多像素算拖动，否则松开时算单击
const DRAG_THRESHOLD: f64 = 4.0;
/// 拖完停下这么久才报告新位置
const MOVE_SETTLE: Duration = Duration::from_millis(700);

// 石墨控制台的深色配色（同 src/styles.css）
const MID: &str = "#aeb4c0";
const DIM: &str = "#858c99";
const SEP: &str = "#4a515e";
const WARN: &str = "#fab219";
const CRIT: &str = "#ec835a";

const CSS: &str = "
window.tp-float { background-color: transparent; }
.tp-panel {
  background-color: rgba(20, 23, 29, 0.97);
  border: 1px solid #343a46;
  border-radius: 12px;
  padding: 6px 12px 7px 11px;
  color: #eceef2;
}
.tp-dim { color: #858c99; }
.tp-detail {
  margin-top: 6px;
  padding-top: 8px;
  padding-bottom: 3px;
  border-top: 1px solid #252a33;
}
.tp-detail progressbar { margin-top: 4px; }
.tp-detail progressbar trough {
  min-height: 4px;
  min-width: 150px;
  border: none;
  border-radius: 2px;
  background-color: #252a33;
  background-image: none;
  box-shadow: none;
}
.tp-detail progressbar progress {
  min-height: 4px;
  border: none;
  border-radius: 2px;
  background-color: #5598e7;
  background-image: none;
  box-shadow: none;
}
.tp-detail progressbar.warn progress { background-color: #fab219; }
.tp-detail progressbar.crit progress { background-color: #d03b3b; }
";

struct Ui {
    win: gtk::Window,
    dot: gtk::DrawingArea,
    head: gtk::Label,
    detail: gtk::Grid,
    menu: gtk::Menu,
    expand_item: gtk::MenuItem,
    /// 走的是 X11（能置顶、能定位、能读到位置）
    x11: bool,
    live: Cell<bool>,
    expanded: Cell<bool>,
    view: RefCell<Option<View>>,
    /// 左键按下的位置（屏幕坐标），用来区分单击和拖动
    press: Cell<Option<(f64, f64)>>,
    /// 现在的位置：挪动后更新；大小变了按它重新摆
    anchor: Cell<Option<Anchor>>,
    /// 现在的大小：只有大小变了才重新摆
    size: Cell<(i32, i32)>,
    /// 最后报告给主进程的位置
    reported: Cell<Option<Anchor>>,
    move_timer: RefCell<Option<glib::SourceId>>,
}

/// 显示悬浮窗，直到主进程关掉管道或者用户选"隐藏"。
pub fn run(opts: Options) -> Result<()> {
    // X11 优先（Wayland 会话里走 XWayland）：Wayland 下普通窗口不能置顶、不能自己定位
    gdk::set_allowed_backends("x11,*");
    glib::set_prgname(Some("tokenpulse-float"));
    gtk::init().map_err(|e| anyhow!("初始化 GTK 失败（没有图形界面？）：{e}"))?;
    glib::set_application_name("TokenPulse 悬浮窗");

    let screen = gdk::Screen::default().ok_or_else(|| anyhow!("找不到屏幕"))?;
    let css = gtk::CssProvider::new();
    css.load_from_data(CSS.as_bytes())?;
    gtk::StyleContext::add_provider_for_screen(
        &screen,
        &css,
        gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
    );
    let x11 = gdk::Display::default().is_some_and(|d| d.type_().name().contains("X11"));

    let ui = Rc::new(build(&screen, x11));
    connect(&ui);
    ui.win.set_opacity(opts.opacity.clamp(0.3, 1.0));
    ui.head.set_markup(&head_markup(None));
    // 先让内容可见再量尺寸、摆位置，最后才显示窗口（空窗口量出来是默认的 200 宽）
    if let Some(panel) = ui.win.child() {
        panel.show_all();
    }
    place(&ui, opts.pos);
    ui.win.show();
    set_expanded(&ui, opts.expanded, false);
    build_menu(&ui, opts.opacity);

    // 读主进程发来的内容：单独的线程阻塞读，交给主循环显示；管道关了就退出
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<View>();
    std::thread::Builder::new()
        .name("float-stdin".into())
        .spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                match serde_json::from_str::<View>(&line) {
                    Ok(v) => {
                        if tx.send(v).is_err() {
                            break;
                        }
                    }
                    Err(e) => eprintln!("悬浮窗：看不懂主进程发来的内容：{e}"),
                }
            }
        })?;
    let u = Rc::clone(&ui);
    glib::MainContext::default().spawn_local(async move {
        while let Some(v) = rx.recv().await {
            update(&u, v);
        }
        gtk::main_quit();
    });
    gtk::main();
    Ok(())
}

fn build(screen: &gdk::Screen, x11: bool) -> Ui {
    let win = gtk::Window::new(gtk::WindowType::Toplevel);
    win.set_title("TokenPulse 悬浮窗");
    win.style_context().add_class("tp-float");
    win.set_decorated(false);
    win.set_resizable(false);
    win.set_keep_above(true);
    win.set_skip_taskbar_hint(true);
    win.set_skip_pager_hint(true);
    win.set_accept_focus(false);
    win.set_focus_on_map(false);
    win.set_type_hint(gdk::WindowTypeHint::Utility);
    win.stick();
    // 圆角：窗口本身透明，只画中间的面板（没有合成器时退化成直角）
    if let Some(visual) = screen.rgba_visual() {
        win.set_visual(Some(&visual));
    }
    win.set_app_paintable(true);
    win.add_events(
        gdk::EventMask::BUTTON_PRESS_MASK
            | gdk::EventMask::BUTTON_RELEASE_MASK
            | gdk::EventMask::BUTTON1_MOTION_MASK,
    );

    let panel = gtk::Box::new(gtk::Orientation::Vertical, 0);
    panel.style_context().add_class("tp-panel");
    let head_row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    head_row.set_tooltip_text(Some("拖动移动 · 单击展开详情 · 右键更多"));
    let dot = gtk::DrawingArea::new();
    dot.set_size_request(8, 8);
    dot.set_valign(gtk::Align::Center);
    let head = gtk::Label::new(None);
    head.set_xalign(0.0);
    head_row.pack_start(&dot, false, false, 0);
    head_row.pack_start(&head, false, false, 0);
    let detail = gtk::Grid::new();
    detail.style_context().add_class("tp-detail");
    detail.set_column_spacing(14);
    detail.set_row_spacing(7);
    // 展开状态自己管，show_all 不要把它显示出来
    detail.set_no_show_all(true);
    panel.pack_start(&head_row, false, false, 0);
    panel.pack_start(&detail, false, false, 0);
    win.add(&panel);

    Ui {
        win,
        dot,
        head,
        detail,
        menu: gtk::Menu::new(),
        expand_item: gtk::MenuItem::with_label("展开详情"),
        x11,
        live: Cell::new(false),
        expanded: Cell::new(false),
        view: RefCell::new(None),
        press: Cell::new(None),
        anchor: Cell::new(None),
        size: Cell::new((0, 0)),
        reported: Cell::new(None),
        move_timer: RefCell::new(None),
    }
}

fn connect(ui: &Rc<Ui>) {
    ui.win.connect_draw(|_, cr| {
        cr.set_operator(cairo::Operator::Source);
        cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
        let _ = cr.paint();
        cr.set_operator(cairo::Operator::Over);
        glib::Propagation::Proceed
    });

    let u = Rc::clone(ui);
    ui.dot.connect_draw(move |w, cr| {
        // 近 5 分钟有请求时是绿点（--good），否则是灰点
        let [r, g, b] = if u.live.get() {
            [0x0c, 0xa3, 0x0c]
        } else {
            [0x4a, 0x51, 0x5e]
        }
        .map(|c: u8| f64::from(c) / 255.0);
        let s = f64::from(w.allocated_width().min(w.allocated_height()));
        cr.arc(s / 2.0, s / 2.0, s / 2.0 - 0.5, 0.0, std::f64::consts::TAU);
        cr.set_source_rgb(r, g, b);
        let _ = cr.fill();
        glib::Propagation::Stop
    });

    let u = Rc::clone(ui);
    ui.win.connect_button_press_event(move |_, ev| {
        match (ev.button(), ev.event_type()) {
            (1, gdk::EventType::ButtonPress) => u.press.set(Some(ev.root())),
            (3, gdk::EventType::ButtonPress) => u.menu.popup_at_pointer(Some(&**ev)),
            _ => {}
        }
        glib::Propagation::Stop
    });

    let u = Rc::clone(ui);
    ui.win.connect_motion_notify_event(move |w, ev| {
        if let Some((x0, y0)) = u.press.get() {
            let (x, y) = ev.root();
            if (x - x0).abs() > DRAG_THRESHOLD || (y - y0).abs() > DRAG_THRESHOLD {
                u.press.set(None);
                w.begin_move_drag(1, x0 as i32, y0 as i32, ev.time());
            }
        }
        glib::Propagation::Proceed
    });

    let u = Rc::clone(ui);
    ui.win.connect_button_release_event(move |_, ev| {
        if ev.button() == 1 && u.press.take().is_some() {
            set_expanded(&u, !u.expanded.get(), true);
        }
        glib::Propagation::Stop
    });

    let u = Rc::clone(ui);
    ui.win
        .connect_size_allocate(move |_, a| fit(&u, a.width(), a.height()));

    let u = Rc::clone(ui);
    ui.win.connect_configure_event(move |_, ev| {
        if u.x11 {
            let (w, h) = ev.size();
            moved(&u, ev.position(), (w as i32, h as i32));
        }
        false
    });

    // 窗口管理器要求关闭（比如 Alt+F4）：当作"隐藏悬浮窗"，不留下没有窗口的进程
    ui.win.connect_delete_event(|_, _| {
        emit(&Event::Hide);
        gtk::main_quit();
        glib::Propagation::Stop
    });
}

fn build_menu(ui: &Rc<Ui>, opacity: f64) {
    let open = gtk::MenuItem::with_label("打开用量监控");
    open.connect_activate(|_| emit(&Event::Open));
    let u = Rc::clone(ui);
    ui.expand_item
        .connect_activate(move |_| set_expanded(&u, !u.expanded.get(), true));

    let sub = gtk::Menu::new();
    let mut first: Option<gtk::RadioMenuItem> = None;
    for v in OPACITIES {
        let label = format!("{:.0}%", v * 100.0);
        let item = match &first {
            None => gtk::RadioMenuItem::with_label(&label),
            Some(g) => gtk::RadioMenuItem::with_label_from_widget(g, Some(&label)),
        };
        item.set_active((v - opacity).abs() < 0.005);
        let u = Rc::clone(ui);
        item.connect_toggled(move |it| {
            if it.is_active() {
                u.win.set_opacity(v);
                emit(&Event::Opacity { value: v });
            }
        });
        sub.append(&item);
        first.get_or_insert(item);
    }
    let op = gtk::MenuItem::with_label("不透明度");
    op.set_submenu(Some(&sub));

    let hide = gtk::MenuItem::with_label("隐藏悬浮窗");
    hide.connect_activate(|_| {
        emit(&Event::Hide);
        gtk::main_quit();
    });

    ui.menu.append(&open);
    ui.menu.append(&ui.expand_item);
    ui.menu.append(&gtk::SeparatorMenuItem::new());
    ui.menu.append(&op);
    ui.menu.append(&gtk::SeparatorMenuItem::new());
    ui.menu.append(&hide);
    ui.menu.show_all();
}

/// 告诉主进程（标准输出一行 JSON）。主进程已经退出时写不出去，忽略。
fn emit(ev: &Event) {
    if let Ok(line) = serde_json::to_string(ev) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

fn set_expanded(ui: &Ui, on: bool, report: bool) {
    ui.expanded.set(on);
    ui.detail.set_visible(on);
    ui.expand_item
        .set_label(if on { "收起详情" } else { "展开详情" });
    if !on {
        // 收起后缩回胶囊大小
        ui.win.resize(1, 1);
    }
    if report {
        emit(&Event::Expanded { on });
    }
}

/// 初始位置：上次的（还在某块屏幕上的话），否则主屏工作区的右上角。
fn place(ui: &Ui, saved: Option<Anchor>) {
    let Some(display) = gdk::Display::default() else {
        return;
    };
    let on_screen = saved.filter(|a| {
        let x = if a.right { a.x - 8 } else { a.x + 8 };
        (0..display.n_monitors())
            .filter_map(|i| display.monitor(i))
            .any(|m| contains(&m.geometry(), x, a.y + 8))
    });
    let anchor = on_screen.unwrap_or_else(|| {
        match display.primary_monitor().or_else(|| display.monitor(0)) {
            Some(m) => {
                let wa = m.workarea();
                Anchor {
                    x: wa.x() + wa.width() - MARGIN,
                    y: wa.y() + MARGIN,
                    right: true,
                }
            }
            None => Anchor {
                x: MARGIN,
                y: MARGIN,
                right: false,
            },
        }
    });
    ui.anchor.set(Some(anchor));
    ui.reported.set(Some(anchor));
    let (_, natural) = ui.win.preferred_size();
    ui.win.move_(anchor.left(natural.width), anchor.y);
}

fn contains(r: &gdk::Rectangle, x: i32, y: i32) -> bool {
    x >= r.x() && x < r.x() + r.width() && y >= r.y() && y < r.y() + r.height()
}

/// 大小变了（展开、数字变长）：按记下的位置重新摆，贴着的那条边不动；不让窗口跑出工作区。
/// 位置只从记下的算，不读窗口现在在哪：连着变几次时，窗口管理器可能还没挪完。
fn fit(ui: &Ui, width: i32, height: i32) {
    if ui.size.replace((width, height)) == (width, height) || !ui.x11 {
        return;
    }
    let Some(a) = ui.anchor.get() else {
        return;
    };
    let mut x = a.left(width);
    let mut y = a.y;
    let edge = if a.right { a.x - 1 } else { a.x };
    if let Some(wa) = gdk::Display::default()
        .and_then(|d| d.monitor_at_point(edge, a.y))
        .map(|m| m.workarea())
    {
        x = x.clamp(wa.x(), (wa.x() + wa.width() - width).max(wa.x()));
        y = y.clamp(wa.y(), (wa.y() + wa.height() - height).max(wa.y()));
    }
    ui.win.move_(x, y);
}

/// 窗口挪了（拖动，或者窗口管理器挪的）：记下新位置，停下一会儿后告诉主进程。
/// 大小变了的那次不算：接下来 `fit` 会按记下的位置重新摆。
fn moved(ui: &Rc<Ui>, (x, y): (i32, i32), (w, h): (i32, i32)) {
    if (w, h) != ui.size.get() {
        return;
    }
    let Some(old) = ui.anchor.get() else {
        return;
    };
    if (old.left(w), old.y) == (x, y) {
        return;
    }
    ui.anchor.set(Some(anchor_at(x, y, w, h)));
    if let Some(id) = ui.move_timer.take() {
        id.remove();
    }
    // 拖动过程中会连续收到很多次，停下来才报告
    let u = Rc::clone(ui);
    let id = glib::timeout_add_local_once(MOVE_SETTLE, move || {
        // 已经触发了，记下的编号作废
        u.move_timer.take();
        let now = u.anchor.get();
        if now != u.reported.get() {
            u.reported.set(now);
            if let Some(a) = now {
                emit(&Event::Moved(a));
            }
        }
    });
    ui.move_timer.replace(Some(id));
}

/// 窗口在 (x, y)、大小 w×h 时怎么记：中心在所在屏幕的右半边就记右边缘。
fn anchor_at(x: i32, y: i32, w: i32, h: i32) -> Anchor {
    let (cx, cy) = (x + w / 2, y + h / 2);
    let right = gdk::Display::default()
        .and_then(|d| d.monitor_at_point(cx, cy))
        .is_some_and(|m| {
            let g = m.geometry();
            cx > g.x() + g.width() / 2
        });
    Anchor {
        x: if right { x + w } else { x },
        y,
        right,
    }
}

fn update(ui: &Ui, v: View) {
    if ui.view.borrow().as_ref() == Some(&v) {
        return;
    }
    ui.live.set(v.live);
    ui.dot.queue_draw();
    ui.head.set_markup(&head_markup(Some(&v)));
    fill_detail(&ui.detail, &v);
    ui.view.replace(Some(v));
}

fn esc(s: &str) -> glib::GString {
    glib::markup_escape_text(s)
}

fn fg(level: Level) -> String {
    match level {
        Level::Ok => String::new(),
        Level::Warn => format!(" foreground='{WARN}'"),
        Level::Crit => format!(" foreground='{CRIT}'"),
    }
}

/// 胶囊：今日费用 · 5h 额度 · 速率。数字用等宽数字，跳动时宽度不变。
fn head_markup(v: Option<&View>) -> String {
    let Some(v) = v else {
        return format!("<span foreground='{DIM}'>统计中…</span>");
    };
    let sep = format!("  <span foreground='{SEP}'>·</span>  ");
    let mut s = format!(
        "<span size='large' weight='bold'{}>{}</span>",
        fg(v.cost_level),
        esc(&v.cost)
    );
    if let Some(q) = &v.quota {
        s.push_str(&format!(
            "{sep}<span foreground='{DIM}'>5h</span> <span{}>{}</span>",
            fg(q.level),
            esc(&q.short)
        ));
    }
    if let Some(r) = &v.rate_short {
        s.push_str(&format!("{sep}<span foreground='{MID}'>{}</span>", esc(r)));
    }
    format!("<span font_features='tnum=1'>{s}</span>")
}

fn fill_detail(grid: &gtk::Grid, v: &View) {
    for c in grid.children() {
        grid.remove(&c);
    }
    let mut row = 0;
    text_row(grid, &mut row, "今日", &v.today);
    text_row(
        grid,
        &mut row,
        "速率",
        v.rate.as_deref().unwrap_or("近 5 分钟没有请求"),
    );
    if let Some(q) = &v.quota {
        meter_row(grid, &mut row, q);
    }
    for b in &v.budgets {
        meter_row(grid, &mut row, b);
    }
    for c in grid.children() {
        c.show_all();
    }
}

fn name_label(text: &str) -> gtk::Label {
    let l = gtk::Label::new(Some(text));
    l.set_xalign(0.0);
    l.set_valign(gtk::Align::Start);
    l.style_context().add_class("tp-dim");
    l
}

fn value_label(text: &str, level: Level) -> gtk::Label {
    let l = gtk::Label::new(None);
    l.set_markup(&format!(
        "<span font_features='tnum=1'{}>{}</span>",
        fg(level),
        esc(text)
    ));
    l.set_xalign(0.0);
    l.set_ellipsize(pango::EllipsizeMode::End);
    l.set_max_width_chars(34);
    l
}

fn text_row(grid: &gtk::Grid, row: &mut i32, name: &str, text: &str) {
    grid.attach(&name_label(name), 0, *row, 1, 1);
    grid.attach(&value_label(text, Level::Ok), 1, *row, 1, 1);
    *row += 1;
}

fn meter_row(grid: &gtk::Grid, row: &mut i32, m: &Meter) {
    grid.attach(&name_label(&m.label), 0, *row, 1, 1);
    let col = gtk::Box::new(gtk::Orientation::Vertical, 0);
    col.pack_start(&value_label(&m.text, m.level), false, false, 0);
    if let Some(f) = m.fraction {
        let bar = gtk::ProgressBar::new();
        bar.set_fraction(f);
        match m.level {
            Level::Warn => bar.style_context().add_class("warn"),
            Level::Crit => bar.style_context().add_class("crit"),
            Level::Ok => {}
        }
        col.pack_start(&bar, false, false, 0);
    }
    grid.attach(&col, 1, *row, 1, 1);
    *row += 1;
}
