//! 采集器：发现日志文件、增量读取、交给适配器解析，再整批写库。
//!
//! 增量读取（docs/方案-v1.md §4.2）：
//! - 每个文件记一个游标：设备号 + inode + 大小 + 修改时间 + 已消费位置 + 开头 4 KB 的指纹
//! - 只消费完整的行，末尾的半行留到下次（agent 可能正写到一半）
//! - 文件被替换（inode 变了）、变短了、或开头指纹变了，就从头重读；事件按去重键合并，不会重复计数
//! - 只读到 stat 时的大小，读的过程中新追加的内容留给下一轮
//! - 整个是一个 JSON 文档、会被原地改写的文件（OpenCode 的消息、Gemini CLI 的旧版会话），
//!   大小或修改时间一变就整个重读
//! - 多个文件并行读取（最多 8 个线程），解析结果按文件顺序在一个事务里写库
//! - `tail` 每次全量检查时也重新找一遍数据目录：运行中新装的 agent 不用重启就能发现（M3）

use std::collections::HashSet;
use std::fs::{File, Metadata};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use notify::event::{AccessKind, AccessMode};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::Serialize;

use crate::adapters::{AdapterInfo, AgentAdapter, FileCtx, Record, SourceRoot};
use crate::pipeline::pricing::Pricing;
use crate::store::{ApplyStats, Cursor, Store};
use crate::util::{fnv1a, now_ms};

/// 文件指纹覆盖的开头字节数
const HEAD_LEN: u64 = 4096;
/// 每次 read 的块大小
const CHUNK: usize = 8 << 20;
/// 整个读的 JSON 文件最大多少字节（再大的跳过，免得占用太多内存）
const WHOLE_FILE_MAX: u64 = 64 << 20;
/// 修改时间离现在不到这么久（毫秒）的整文件 JSON，下一轮再读一次
const FRESH_MS: i64 = 2_000;
/// `tail` 模式下全量检查的间隔（兜底：监听丢了事件、新建的目录还没来得及监听）
const FULL_CHECK: Duration = Duration::from_secs(10);

pub struct Collector {
    adapters: Vec<Box<dyn AgentAdapter>>,
    /// (适配器下标, 数据目录)；`tail` 运行中发现新目录时会追加
    roots: RwLock<Vec<(usize, SourceRoot)>>,
}

/// 一个文件这次读出来的内容和新的读取进度。
pub struct FileBatch {
    pub path: String,
    pub agent: &'static str,
    pub records: Vec<Record>,
    pub cursor: Cursor,
    /// 文件被整体改写，这次是从头重读的
    pub reset: bool,
    pub bytes: u64,
    pub lines: u64,
}

#[derive(Debug, Default)]
pub struct ScanReport {
    /// 找到的日志文件数
    pub files: usize,
    /// 有新内容、实际读取的文件数
    pub files_read: usize,
    /// 被整体改写、从头重读的文件数
    pub resets: usize,
    pub bytes: u64,
    pub lines: u64,
    pub elapsed: Duration,
    pub stats: ApplyStats,
    /// 读取失败的文件：(路径, 原因)
    pub errors: Vec<(String, String)>,
    /// `tail` 在这次扫描前新发现的数据目录
    pub new_roots: Vec<SourceRoot>,
    /// 有值时这份报告只说一件事：`tail` 按新的价格把已入库的请求重新计价了，改了多少条。
    /// 这样的报告不含扫描结果（其余字段都是空的），重新计价一完成就发，暂停采集时也发
    pub repriced: Option<usize>,
}

/// 读取进度：首次导入时给界面显示。`*_total` 是这次要读的文件数和字节数（只算新内容）。
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub files_total: usize,
    pub files_done: usize,
    pub bytes_total: u64,
    pub bytes_done: u64,
}

/// 读取进度回调；会在读取线程里调用，所以要求 `Sync`。
pub type ProgressFn<'a> = &'a (dyn Fn(Progress) + Sync);

/// `tail` 的控制开关：界面上的"暂停采集"、退出和重新计价。
#[derive(Debug, Default)]
pub struct TailControl {
    /// 暂停时文件变化只记下来不读；恢复后全量检查一次，补上暂停期间写入的内容
    pub paused: AtomicBool,
    /// 置位后 `tail` 在半秒内返回
    pub stop: AtomicBool,
    /// 要求过几次重新计价；`reprice_done` 追上它之前算"正在重算"
    reprice_wanted: AtomicU64,
    reprice_done: AtomicU64,
}

impl TailControl {
    /// 请 `tail` 在半秒内按当前的价格把已入库的请求重新计价（改了手动价格时用）。
    /// 要先换好价格再调用：`tail` 重算时用的是调用这个函数之后它读到的价格
    pub fn request_reprice(&self) {
        self.reprice_wanted.fetch_add(1, Ordering::AcqRel);
    }

    /// 要求的重新计价还没做完
    pub fn repricing(&self) -> bool {
        self.reprice_done.load(Ordering::Acquire) != self.reprice_wanted.load(Ordering::Acquire)
    }
}

struct Job {
    adapter: usize,
    path: PathBuf,
    key: String,
    size: u64,
    /// 修改时间（Unix 毫秒，取不到为 0）
    mtime: i64,
    dev: u64,
    inode: u64,
    /// 适配器给的初始上下文（从头读时用）
    ctx0: FileCtx,
    /// 上次的读取进度（文件身份没变时）
    resume: Option<Cursor>,
    /// 有读取进度，但文件已被替换或变短
    replaced: bool,
}

impl Collector {
    pub fn new(adapters: Vec<Box<dyn AgentAdapter>>) -> Self {
        let roots = adapters
            .iter()
            .enumerate()
            .flat_map(|(i, a)| a.discover().into_iter().map(move |r| (i, r)))
            .collect();
        Self {
            adapters,
            roots: RwLock::new(roots),
        }
    }

    fn roots_read(&self) -> std::sync::RwLockReadGuard<'_, Vec<(usize, SourceRoot)>> {
        // 持锁的线程 panic 了也继续用：里面只是目录列表
        self.roots.read().unwrap_or_else(|e| e.into_inner())
    }

    /// 正在使用的数据目录。
    pub fn roots(&self) -> Vec<SourceRoot> {
        self.roots_read().iter().map(|(_, r)| r.clone()).collect()
    }

    /// 重新找一遍各 agent 的数据目录，返回新出现的（已经加进来了）。
    pub fn rediscover(&self) -> Vec<SourceRoot> {
        let found: Vec<(usize, SourceRoot)> = self
            .adapters
            .iter()
            .enumerate()
            .flat_map(|(i, a)| a.discover().into_iter().map(move |r| (i, r)))
            .collect();
        let mut roots = self.roots.write().unwrap_or_else(|e| e.into_inner());
        let mut new = Vec::new();
        for (i, r) in found {
            if !roots.iter().any(|(_, x)| x.path == r.path) {
                new.push(r.clone());
                roots.push((i, r));
            }
        }
        new
    }

    /// 每个适配器：(ID, 说明, 正在使用的数据目录)。数据源页用。
    pub fn adapters(&self) -> Vec<(&'static str, AdapterInfo, Vec<PathBuf>)> {
        self.adapters
            .iter()
            .enumerate()
            .map(|(i, a)| {
                let roots = self
                    .roots_read()
                    .iter()
                    .filter(|(ai, _)| *ai == i)
                    .map(|(_, r)| r.path.clone())
                    .collect();
                (a.id(), a.info(), roots)
            })
            .collect()
    }

    /// 增量扫描。`only` 给出时只看这些文件（`tail` 收到文件变化时用）。
    /// `collect` 为真时在报告里带上每条新增 / 更新的事件。
    pub fn scan(
        &self,
        store: &mut Store,
        pricing: &Pricing,
        only: Option<&HashSet<PathBuf>>,
        collect: bool,
    ) -> Result<ScanReport> {
        self.scan_with_progress(store, pricing, only, collect, None)
    }

    /// 同 [`Collector::scan`]，读取过程中每读完一个文件调用一次 `progress`。
    pub fn scan_with_progress(
        &self,
        store: &mut Store,
        pricing: &Pricing,
        only: Option<&HashSet<PathBuf>>,
        collect: bool,
        progress: Option<ProgressFn<'_>>,
    ) -> Result<ScanReport> {
        let t0 = Instant::now();
        let mut rep = ScanReport::default();
        let mut cursors = store.load_cursors()?;
        let mut jobs = Vec::new();
        for (adapter, path, ctx0) in self.candidates(only) {
            let meta = match std::fs::metadata(&path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => continue,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => {
                    rep.errors.push((path.display().to_string(), e.to_string()));
                    continue;
                }
            };
            rep.files += 1;
            let size = meta.len();
            let mtime = mtime_ms(&meta);
            let (dev, inode) = file_id(&meta);
            let key = path.to_string_lossy().into_owned();
            let (resume, replaced) = match cursors.remove(&key) {
                None => (None, false),
                Some(c) if c.dev == dev && c.inode == inode && size >= c.offset => {
                    // 大小和修改时间都没变：没有新内容（原地改写、大小不变的 JSON 文件靠修改时间发现）
                    if size == c.size && mtime == c.mtime {
                        continue;
                    }
                    (Some(c), false)
                }
                Some(_) => (None, true),
            };
            jobs.push(Job {
                adapter,
                path,
                key,
                size,
                mtime,
                dev,
                inode,
                ctx0,
                resume,
                replaced,
            });
        }

        let results = self.run_jobs(&jobs, progress);
        let mut batches = Vec::with_capacity(results.len());
        for (job, r) in jobs.iter().zip(results) {
            match r {
                Ok(b) => batches.push(b),
                Err(e) => rep.errors.push((job.key.clone(), format!("{e:#}"))),
            }
        }
        rep.files_read = batches.len();
        rep.resets = batches.iter().filter(|b| b.reset).count();
        rep.bytes = batches.iter().map(|b| b.bytes).sum();
        rep.lines = batches.iter().map(|b| b.lines).sum();
        rep.stats = store.apply(&batches, pricing, collect)?;
        rep.elapsed = t0.elapsed();
        Ok(rep)
    }

    /// 持续监听：文件有变化就增量扫描这些文件，另外每 10 秒全量检查一次（同时找新的数据目录）。
    /// 监听注册好之后调用 `on_ready`；每次扫描后把结果交给 `on_scan`（单次扫描出错不退出）；
    /// `ctl.stop` 置位后返回。`pricing` 每次扫描前取一次，价格可以在运行中换。
    pub fn tail(
        &self,
        store: &mut Store,
        pricing: impl Fn() -> Arc<Pricing>,
        ctl: &TailControl,
        on_ready: impl FnOnce(),
        mut on_scan: impl FnMut(Result<&ScanReport, &anyhow::Error>),
    ) -> Result<()> {
        let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
        let mut watcher = notify::recommended_watcher(tx).context("创建文件监听失败")?;
        for root in self.roots() {
            watcher
                .watch(&root.path, RecursiveMode::Recursive)
                .with_context(|| format!("监听 {} 失败", root.path.display()))?;
        }
        on_ready();
        let mut pending: HashSet<PathBuf> = HashSet::new();
        // 先全量检查一次：补上调用方上次扫描之后、监听生效之前写入的内容
        let mut rescan = true;
        let mut last_full = Instant::now();
        // 报告给调用方之前攒着：这次扫描失败的话下次成功时再报
        let mut new_roots: Vec<SourceRoot> = Vec::new();
        loop {
            if ctl.stop.load(Ordering::Relaxed) {
                return Ok(());
            }
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(ev) => {
                    rescan |= add_paths(&mut pending, ev);
                    while let Ok(ev) = rx.try_recv() {
                        rescan |= add_paths(&mut pending, ev);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => anyhow::bail!("文件监听意外断开"),
            }
            // 暂停采集时也照样重新计价：那只是改库里已有的数。和扫描在同一个线程里做，不会互相覆盖
            let wanted = ctl.reprice_wanted.load(Ordering::Acquire);
            if wanted != ctl.reprice_done.load(Ordering::Acquire) {
                let res = store.reprice(&pricing());
                // 失败也算做过了，免得界面一直显示"正在重算"；下次启动时会再算一次
                ctl.reprice_done.store(wanted, Ordering::Release);
                match res {
                    Ok(n) => on_scan(Ok(&ScanReport {
                        repriced: Some(n),
                        ..ScanReport::default()
                    })),
                    Err(e) => on_scan(Err(&e.context("重新计价失败"))),
                }
            }
            if ctl.paused.load(Ordering::Relaxed) {
                pending.clear();
                rescan = true;
                continue;
            }
            let full = rescan || last_full.elapsed() >= FULL_CHECK;
            if !full && pending.is_empty() {
                continue;
            }
            let only = std::mem::take(&mut pending);
            let result = if full {
                rescan = false;
                last_full = Instant::now();
                for root in self.rediscover() {
                    // 监听失败也没关系：每 10 秒的全量检查照样能读到
                    if let Err(e) = watcher.watch(&root.path, RecursiveMode::Recursive) {
                        eprintln!("监听 {} 失败：{e}", root.path.display());
                    }
                    new_roots.push(root);
                }
                self.scan(store, &pricing(), None, true)
            } else {
                self.scan(store, &pricing(), Some(&only), true)
            };
            match result {
                Ok(mut rep) => {
                    rep.new_roots = std::mem::take(&mut new_roots);
                    on_scan(Ok(&rep));
                }
                Err(e) => on_scan(Err(&e)),
            }
        }
    }

    /// 要检查的日志文件：(适配器下标, 路径, 初始上下文)，按路径排序、去重。
    fn candidates(&self, only: Option<&HashSet<PathBuf>>) -> Vec<(usize, PathBuf, FileCtx)> {
        let mut out = Vec::new();
        let mut seen: HashSet<PathBuf> = HashSet::new();
        for (ai, root) in self.roots_read().iter() {
            let adapter = &self.adapters[*ai];
            let mut paths: Vec<PathBuf> = match only {
                None => {
                    let mut v = Vec::new();
                    walk(&root.path, &mut v);
                    v
                }
                Some(set) => set
                    .iter()
                    .filter(|p| p.starts_with(&root.path))
                    .cloned()
                    .collect(),
            };
            paths.sort();
            for p in paths {
                if seen.contains(&p) {
                    continue;
                }
                if let Some(ctx) = adapter.classify(&root.path, &p) {
                    seen.insert(p.clone());
                    out.push((*ai, p, ctx));
                }
            }
        }
        out
    }

    /// 并行读取；结果和 `jobs` 一一对应、顺序相同。
    fn run_jobs(&self, jobs: &[Job], progress: Option<ProgressFn<'_>>) -> Vec<Result<FileBatch>> {
        let bytes_total = jobs
            .iter()
            .map(|j| j.size - j.resume.as_ref().map_or(0, |c| c.offset.min(j.size)))
            .sum();
        let files_done = AtomicUsize::new(0);
        let bytes_done = AtomicU64::new(0);
        let read = |job: &Job| {
            let r = read_job(self.adapters[job.adapter].as_ref(), job);
            if let Some(report) = progress {
                let planned = job.size - job.resume.as_ref().map_or(0, |c| c.offset.min(job.size));
                let bytes = r.as_ref().map_or(planned, |b| b.bytes);
                report(Progress {
                    files_total: jobs.len(),
                    files_done: files_done.fetch_add(1, Ordering::Relaxed) + 1,
                    bytes_total,
                    bytes_done: bytes_done.fetch_add(bytes, Ordering::Relaxed) + bytes,
                });
            }
            r
        };
        let workers = std::thread::available_parallelism()
            .map_or(4, |n| n.get())
            .clamp(1, 8)
            .min(jobs.len());
        if workers <= 1 {
            return jobs.iter().map(read).collect();
        }
        let next = AtomicUsize::new(0);
        let slots: Vec<Mutex<Option<Result<FileBatch>>>> =
            jobs.iter().map(|_| Mutex::new(None)).collect();
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(job) = jobs.get(i) else { break };
                    let r = read(job);
                    *slots[i].lock().unwrap_or_else(|e| e.into_inner()) = Some(r);
                });
            }
        });
        slots
            .into_iter()
            .map(|m| {
                m.into_inner()
                    .unwrap_or_else(|e| e.into_inner())
                    .unwrap_or_else(|| Err(anyhow!("读取线程异常退出")))
            })
            .collect()
    }
}

fn read_job(adapter: &dyn AgentAdapter, job: &Job) -> Result<FileBatch> {
    if adapter.whole_file(&job.path) {
        return read_whole(adapter, job);
    }
    let mut f = File::open(&job.path).with_context(|| format!("打开 {} 失败", job.key))?;

    // 开头的指纹没变才从上次的位置接着读，否则说明文件被整体改写了
    let mut head = Vec::with_capacity(HEAD_LEN as usize);
    (&mut f)
        .take(job.size.min(HEAD_LEN))
        .read_to_end(&mut head)?;
    let (start, mut ctx, reset) = match &job.resume {
        Some(c)
            if c.head_len as usize <= head.len()
                && fnv1a(&head[..c.head_len as usize]) == c.head_hash =>
        {
            (c.offset, c.ctx.clone(), false)
        }
        Some(_) => (0, job.ctx0.clone(), true),
        None => (0, job.ctx0.clone(), job.replaced),
    };

    f.seek(SeekFrom::Start(start))?;
    let mut remaining = job.size.saturating_sub(start);
    let mut buf: Vec<u8> = Vec::new();
    let mut base = start; // buf[0] 在文件里的位置
    let mut records = Vec::new();
    let mut lines = 0u64;
    while remaining > 0 {
        let want = usize::try_from(remaining).unwrap_or(usize::MAX).min(CHUNK);
        let old = buf.len();
        buf.resize(old + want, 0);
        let n = f.read(&mut buf[old..])?;
        buf.truncate(old + n);
        if n == 0 {
            break; // 读的过程中文件变短了，下一轮再处理
        }
        remaining -= n as u64;
        let mut pos = 0;
        while let Some(i) = memchr::memchr(b'\n', &buf[pos..]) {
            let end = pos + i;
            let mut line = &buf[pos..end];
            if let Some(stripped) = line.strip_suffix(b"\r") {
                line = stripped;
            }
            if !line.is_empty() {
                adapter.parse_line(line, base + pos as u64, &mut ctx, &mut records);
                lines += 1;
            }
            pos = end + 1;
        }
        // 剩下的半行留在缓冲区开头，和下一块拼起来
        buf.drain(..pos);
        base += pos as u64;
    }

    Ok(FileBatch {
        path: job.key.clone(),
        agent: adapter.id(),
        records,
        cursor: Cursor {
            dev: job.dev,
            inode: job.inode,
            size: job.size,
            mtime: job.mtime,
            offset: base,
            head_len: head.len() as u64,
            head_hash: fnv1a(&head),
            ctx,
        },
        reset,
        bytes: job.size.saturating_sub(start),
        lines,
    })
}

/// 整个读一个 JSON 文档。每次都从头解析，上下文也从适配器给的初始值开始；
/// 里面的记录按去重键合并，重读不会重复计数。
fn read_whole(adapter: &dyn AgentAdapter, job: &Job) -> Result<FileBatch> {
    anyhow::ensure!(
        job.size <= WHOLE_FILE_MAX,
        "文件太大（{} 字节），跳过",
        job.size
    );
    let mut f = File::open(&job.path).with_context(|| format!("打开 {} 失败", job.key))?;
    let mut buf = Vec::with_capacity(job.size as usize);
    // 只读到 stat 时的大小；读的过程中被改写的话，下一轮修改时间不同会再读一次
    (&mut f).take(job.size).read_to_end(&mut buf)?;
    let mut ctx = job.ctx0.clone();
    let mut records = Vec::new();
    adapter.parse_file(&buf, &mut ctx, &mut records);
    let head = &buf[..buf.len().min(HEAD_LEN as usize)];
    // 刚改过的文件可能在同一个修改时间刻度里又被改写成同样大小，单看修改时间发现不了：
    // 修改时间记成 0，下一轮再读一次
    let fresh = (now_ms() - job.mtime).abs() < FRESH_MS;
    Ok(FileBatch {
        path: job.key.clone(),
        agent: adapter.id(),
        records,
        cursor: Cursor {
            dev: job.dev,
            inode: job.inode,
            size: job.size,
            mtime: if fresh { 0 } else { job.mtime },
            offset: buf.len() as u64,
            head_len: head.len() as u64,
            head_hash: fnv1a(head),
            ctx,
        },
        // 原地改写是这类文件的常态，不算"被整体改写"
        reset: false,
        bytes: buf.len() as u64,
        lines: 1,
    })
}

/// 记下有变化的日志文件。返回真表示需要全量检查（监听报错或事件队列溢出）。
fn add_paths(pending: &mut HashSet<PathBuf>, ev: notify::Result<notify::Event>) -> bool {
    let Ok(ev) = ev else { return true };
    if ev.need_rescan() {
        return true;
    }
    // 打开、读取类事件（包括我们自己读文件）不算变化；写完关闭算
    if let EventKind::Access(kind) = ev.kind {
        if kind != AccessKind::Close(AccessMode::Write) {
            return false;
        }
    }
    for p in ev.paths {
        if is_log_file(&p) {
            pending.insert(p);
        }
    }
    false
}

/// 可能是日志的文件：`.jsonl`，或者整个是 JSON 文档的 `.json`。具体是不是由适配器判断。
fn is_log_file(p: &Path) -> bool {
    p.extension().is_some_and(|x| x == "jsonl" || x == "json")
}

/// 递归列出目录下的 `.jsonl` / `.json` 文件（不跟随符号链接）。
fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_dir() {
            walk(&p, out);
        } else if ft.is_file() && is_log_file(&p) {
            out.push(p);
        }
    }
}

/// 修改时间（Unix 毫秒），取不到为 0。
fn mtime_ms(m: &Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

#[cfg(unix)]
fn file_id(m: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (m.dev(), m.ino())
}

/// 其他平台暂时不比较文件身份，只靠大小和开头指纹判断改写。
#[cfg(not(unix))]
fn file_id(_m: &Metadata) -> (u64, u64) {
    (0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::FileCtx;
    use crate::pipeline::pricing::PriceOverride;

    /// 只有一个候选目录、不认任何文件的适配器
    struct Fake(PathBuf);

    impl AgentAdapter for Fake {
        fn id(&self) -> &'static str {
            "fake"
        }
        fn info(&self) -> AdapterInfo {
            AdapterInfo {
                name: "Fake",
                verified: false,
                candidates: vec![self.0.clone()],
                note: "",
            }
        }
        fn classify(&self, _root: &Path, _path: &Path) -> Option<FileCtx> {
            None
        }
        fn parse_line(&self, _: &[u8], _: u64, _: &mut FileCtx, _: &mut Vec<Record>) {}
    }

    #[test]
    fn rediscover_picks_up_directories_created_later() {
        let dir =
            std::env::temp_dir().join(format!("tokenpulse-rediscover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let later = dir.join("sessions");
        let c = Collector::new(vec![Box::new(Fake(later.clone()))]);
        assert!(c.roots().is_empty());
        assert!(c.rediscover().is_empty());
        // agent 装好、第一次运行后目录才出现
        std::fs::create_dir_all(&later).unwrap();
        let found = c.rediscover();
        assert_eq!(found.len(), 1);
        assert_eq!(c.roots(), found);
        assert_eq!(c.adapters()[0].2.len(), 1);
        // 已经在用的不再报告
        assert!(c.rediscover().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 改了手动价格：暂停采集时也立刻重新计价，并单独报告一次；做完之前算"正在重算"
    #[test]
    fn tail_reprices_right_away_even_when_paused() {
        let dir = std::env::temp_dir().join(format!("tokenpulse-reprice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("sessions");
        std::fs::create_dir_all(&root).unwrap();
        let c = Collector::new(vec![Box::new(Fake(root))]);
        let mut store = Store::open(&dir.join("usage.db")).unwrap();
        let pricing = Arc::new(Pricing::builtin().with_overrides(&[PriceOverride {
            model: "made-up-model".into(),
            input: 1.0,
            output: 2.0,
            cache_read: 0.0,
            cache_write_5m: 0.0,
            cache_write_1h: 0.0,
        }]));
        let ctl = TailControl::default();
        ctl.paused.store(true, Ordering::Relaxed);
        assert!(!ctl.repricing());
        ctl.request_reprice();
        assert!(ctl.repricing());
        let mut reports = Vec::new();
        let started = Instant::now();
        c.tail(
            &mut store,
            || Arc::clone(&pricing),
            &ctl,
            || {},
            |res| {
                let rep = res.unwrap();
                reports.push((rep.repriced, rep.files));
                ctl.stop.store(true, Ordering::Relaxed);
            },
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(reports, vec![(Some(0), 0)]);
        assert!(!ctl.repricing());
        // 记下了按哪个口径算的，下次启动不用再算
        assert_eq!(store.ensure_priced(&pricing).unwrap(), None);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
