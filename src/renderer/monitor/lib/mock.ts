// 浏览器预览用的合成数据（不在 Tauri 里运行时才会加载）。项目名、标题、数字全部是编造的。
//
// 地址栏参数：
//   ?mock=import  模拟首次启动的导入过程
//   ?mock=empty   模拟没有找到日志目录
//   ?mock=multi   混入其他 agent 的会话（检查多 agent 时的图例和筛选），并带上 Codex 的官方额度
//   ?quota=limited|idle|none  额度页的几种状态：已触顶 / 没有进行中的窗口 / 没有触顶记录
//   ?alert=1      启动几秒后推一条额度提醒（检查界面内的提醒浮层）

import type {
  Alert,
  Analytics,
  AppStatus,
  Bucket,
  Budget,
  BudgetPeriod,
  BudgetView,
  DayRow,
  EventDto,
  HourCell,
  Live,
  LocalService,
  ModelPriceRow,
  ModelPrices,
  OfficialQuota,
  OtelStats,
  Overview,
  PriceDto,
  PriceOverride,
  ProxyStats,
  QuotaCap,
  QuotaState,
  QuotaStatus,
  QuotaWindow,
  RequestBar,
  ServicePort,
  SessionBrief,
  SessionDetail,
  Settings,
  Share,
  Sources,
  Sums,
  ThreadRow,
  TokenDto,
  UpstreamPreset,
} from "./types";

interface Ev {
  key: string;
  ts: number;
  agent: string;
  sessionId: string;
  subagentId: string | null;
  project: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

interface Meta {
  id: string;
  agent: string;
  project: string;
  title: string | null;
}

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
const MODE = params.get("mock") ?? "";

// ── 确定性的伪随机数 ──
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261130);
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const between = (a: number, b: number) => a + rand() * (b - a);

const PROJECTS = [
  "/home/demo/code/aurora-api",
  "/home/demo/code/pixel-notes",
  "/home/demo/work/billing-service",
  "/home/demo/lab/rust-indexer",
  "/home/demo/code/site-redesign",
  "/home/demo/work/mobile-app",
  "/home/demo/lab/data-pipeline",
];
const TITLES = [
  "重构支付回调的重试逻辑",
  "首页加载性能优化",
  "补充订单模块的单元测试",
  "迁移到新的日志格式",
  "修复暗色模式下的对比度问题",
  "排查导出任务的内存泄漏",
  "给 CLI 加上 --json 输出",
  "整理数据库迁移脚本",
  "实现增量同步",
  "升级依赖并修复编译错误",
  "补写 README 和使用说明",
  "接入新的鉴权中间件",
];
const MAIN_MODELS = ["claude-opus-4-8", "claude-sonnet-4-6", "claude-opus-4-5-20251101", "claude-sonnet-4-5-20250929"];
const SUB_MODELS = ["claude-haiku-4-5-20251001", "claude-sonnet-4-6"];

// 每百万 token 的价格（仅用于合成费用）：输入、输出、缓存读、缓存写
const RATES: Record<string, [number, number, number, number]> = {
  opus: [5, 25, 0.5, 6.25],
  sonnet: [3, 15, 0.3, 3.75],
  haiku: [1, 5, 0.1, 1.25],
  gpt: [1.25, 10, 0.125, 0],
  gemini: [1.25, 10, 0.31, 0],
};

function rates(model: string) {
  const fam = Object.keys(RATES).find((k) => model.includes(k)) ?? "sonnet";
  return RATES[fam]!;
}

function contextWindow(model: string): number | null {
  if (/opus-4-[5]|sonnet-4-5|haiku-4-5|claude-3/.test(model)) return 200_000;
  if (/claude-/.test(model)) return 1_000_000;
  if (/gpt/.test(model)) return 400_000;
  if (/gemini/.test(model)) return 1_000_000;
  return null;
}

// ── 生成数据 ──
const events: Ev[] = [];
const metas = new Map<string, Meta>();
let seq = 0;

function uuid(): string {
  const h = () => Math.floor(rand() * 0x10000).toString(16).padStart(4, "0");
  return `${h()}${h()}-${h()}-4${h().slice(1)}-a${h().slice(1)}-${h()}${h()}${h()}`;
}

function push(e: Omit<Ev, "key" | "cost">): Ev {
  const [ri, ro, rcr, rcw] = rates(e.model);
  const cost = (e.input * ri + e.output * ro + e.cacheRead * rcr + e.cacheWrite * rcw) / 1e6;
  const ev = { ...e, key: `mock:${++seq}`, cost };
  events.push(ev);
  return ev;
}

interface Sim {
  meta: Meta;
  model: string;
  ctx: number;
  t: number;
}

/** 主线程一次请求；上下文快满时模拟自动压缩 */
function step(s: Sim, ts: number): Ev {
  const win = contextWindow(s.model) ?? 200_000;
  const growth = between(900, 6500);
  const ev = push({
    ts,
    agent: s.meta.agent,
    sessionId: s.meta.id,
    subagentId: null,
    project: s.meta.project,
    model: s.model,
    input: Math.round(rand() < 0.15 ? between(1200, 4000) : between(3, 400)),
    output: Math.round(between(80, 2600)),
    cacheRead: Math.round(s.ctx),
    cacheWrite: Math.round(growth),
  });
  s.ctx += growth + ev.output * 0.6;
  if (s.ctx > win * 0.86) s.ctx = between(26_000, 38_000);
  return ev;
}

/** 一段子代理运行 */
function subRun(s: Sim, start: number, until: number): number {
  const sub = `agent-${uuid().slice(0, 8)}`;
  const model = pick(SUB_MODELS);
  let ctx = between(9000, 16000);
  let t = start;
  const n = Math.floor(between(3, 12));
  for (let i = 0; i < n && t < until; i++) {
    t += between(3, 25) * 1000;
    const growth = between(500, 4000);
    push({
      ts: t,
      agent: s.meta.agent,
      sessionId: s.meta.id,
      subagentId: sub,
      project: s.meta.project,
      model,
      input: Math.round(between(3, 300)),
      output: Math.round(between(60, 1600)),
      cacheRead: Math.round(ctx),
      cacheWrite: Math.round(growth),
    });
    ctx += growth;
  }
  return t;
}

function newSession(agent: string, model: string, start: number): Sim {
  const meta: Meta = {
    id: uuid(),
    agent,
    project: pick(PROJECTS),
    title: rand() < 0.88 ? pick(TITLES) : null,
  };
  metas.set(meta.id, meta);
  return { meta, model, ctx: between(16_000, 26_000), t: start };
}

function genHistory(now: number) {
  const multi = MODE === "multi";
  for (let d = 30; d >= 0; d--) {
    const n = d === 0 ? 3 : Math.floor(between(0, 4));
    for (let k = 0; k < n; k++) {
      const dayStart = new Date(now - d * DAY);
      dayStart.setHours(0, 0, 0, 0);
      const start = dayStart.getTime() + between(8.5, 22) * HOUR;
      if (start > now - 40 * MIN) continue;
      let agent = "claude-code";
      let model = pick(MAIN_MODELS);
      if (multi && rand() < 0.35) {
        agent = rand() < 0.6 ? "codex" : "gemini";
        model = agent === "codex" ? "gpt-5.1-codex" : "gemini-2.5-pro";
      }
      const s = newSession(agent, model, start);
      const reqs = Math.floor(between(12, 110));
      let t = start;
      for (let i = 0; i < reqs; i++) {
        t += rand() < 0.08 ? between(3, 12) * MIN : between(6, 80) * 1000;
        if (t > now - 35 * MIN) break;
        step(s, t);
        if (agent === "claude-code" && rand() < 0.05) t = subRun(s, t, now - 35 * MIN);
      }
    }
  }
}

// 正在进行的会话：模拟实时写入
const running: Sim[] = [];

function genLive(now: number) {
  const plan: [number, string, number][] = [
    // 开始于多少分钟前、模型、最近一次请求在多少秒前
    [86, "claude-opus-4-8", 20],
    [41, "claude-sonnet-4-5-20250929", 50],
    [23, "claude-opus-4-5-20251101", 100],
    [140, "claude-sonnet-4-6", 13 * 60],
  ];
  plan.forEach(([startMin, model, lastSec], i) => {
    const s = newSession("claude-code", model, now - startMin * MIN);
    const end = now - lastSec * 1000;
    let t = s.t;
    while (t < end) {
      t = Math.min(end, t + between(15, 120) * 1000);
      step(s, t);
      if (rand() < 0.04) t = subRun(s, t, end);
    }
    s.t = t;
    if (i < 3) running.push(s);
  });
  if (MODE === "multi") {
    const s = newSession("codex", "gpt-5.1-codex", now - 30 * MIN);
    let t = s.t;
    while (t < now - 40_000) {
      t += between(20, 90) * 1000;
      step(s, t);
    }
    running.push(s);
  }
}

const T0 = Date.now();
if (MODE !== "empty") {
  genHistory(T0);
  genLive(T0);
}
events.sort((a, b) => a.ts - b.ts);

// ── 状态和事件 ──
type Listener = (p: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

export function subscribe(name: string, cb: Listener): () => void {
  let set = listeners.get(name);
  if (!set) listeners.set(name, (set = new Set()));
  set.add(cb);
  return () => set!.delete(cb);
}

function emit(name: string, payload: unknown) {
  listeners.get(name)?.forEach((cb) => cb(payload));
}

const totalBytes = 2_400_000_000;
const status: AppStatus = {
  phase: MODE === "import" ? "importing" : "ready",
  progress: MODE === "import" ? { filesTotal: 2140, filesDone: 0, bytesTotal: totalBytes, bytesDone: 0 } : null,
  paused: false,
  error: null,
  readErrors: 0,
  dbPath: "/home/demo/.local/share/tokenpulse/usage.db",
  roots: MODE === "empty" ? [] : ["/home/demo/.claude/projects"],
  pricingVersion: "2026-11-mock",
  imported: null,
  version: "1.0.0",
  floatRunning: false,
  floatError: null,
};
let imported = MODE !== "import";

if (MODE === "import") {
  const started = Date.now();
  const timer = setInterval(() => {
    const p = Math.min(1, (Date.now() - started) / 4200);
    status.progress = {
      filesTotal: 2140,
      filesDone: Math.round(2140 * p),
      bytesTotal: totalBytes,
      bytesDone: Math.round(totalBytes * p),
    };
    if (p >= 1) {
      clearInterval(timer);
      imported = true;
      status.phase = "ready";
      status.progress = null;
      status.imported = {
        files: 2140,
        filesRead: 2140,
        bytes: totalBytes,
        newEvents: events.length,
        updatedEvents: 0,
        elapsedMs: 4200,
      };
      emit("tp://usage", []);
    }
    emit("tp://status", { ...status });
  }, 150);
}

// 实时写入：每隔几秒给一个运行中的会话加一次请求
function tick() {
  if (!status.paused && imported && running.length > 0) {
    const s = pick(running);
    const now = Date.now();
    const fresh: Ev[] = [step(s, now)];
    if (rand() < 0.25) {
      const sub = events.filter((e) => e.sessionId === s.meta.id && e.subagentId).at(-1);
      if (sub) {
        fresh.push(
          push({ ...sub, ts: now + 1, input: 120, output: Math.round(between(80, 900)), cacheWrite: 900 }),
        );
      }
    }
    emit(
      "tp://usage",
      fresh.map((e) => ({ ...toEvent(e), change: "new" as const })),
    );
  }
  setTimeout(tick, between(2200, 5200));
}
if (MODE !== "empty") setTimeout(tick, 1800);

// ── 查询 ──
function tok(input: number, output: number, cacheRead: number, cacheWrite: number): TokenDto {
  return {
    input,
    output,
    reasoning: 0,
    cacheRead,
    cacheWrite,
    webSearch: 0,
    total: input + output + cacheRead + cacheWrite,
  };
}

function toEvent(e: Ev): EventDto {
  return {
    key: e.key,
    ts: e.ts,
    agent: e.agent,
    sessionId: e.sessionId,
    subagentId: e.subagentId,
    project: e.project,
    model: e.model,
    tokens: tok(e.input, e.output, e.cacheRead, e.cacheWrite),
    cost: e.cost,
  };
}

function visible(): Ev[] {
  return imported ? events : [];
}

function sumOf(list: Ev[]): Sums {
  let i = 0,
    o = 0,
    cr = 0,
    cw = 0,
    cost = 0;
  const sessions = new Set<string>();
  for (const e of list) {
    i += e.input;
    o += e.output;
    cr += e.cacheRead;
    cw += e.cacheWrite;
    cost += e.cost;
    sessions.add(e.sessionId);
  }
  return { requests: list.length, sessions: sessions.size, tokens: tok(i, o, cr, cw), cost, missingPrice: 0 };
}

const inRange = (from: number, to: number) => (e: Ev) => e.ts >= from && e.ts < to;

function buckets(from: number, width: number, to: number): Bucket[] {
  const groups = new Map<string, Ev[]>();
  for (const e of visible()) {
    if (e.ts < from || e.ts >= to) continue;
    const b = Math.floor((e.ts - from) / width);
    const k = `${b}|${e.agent}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
  }
  return [...groups.entries()]
    .map(([k, list]) => {
      const [b, agent] = k.split("|");
      const s = sumOf(list);
      return { start: from + Number(b) * width, agent: agent!, requests: s.requests, tokens: s.tokens, cost: s.cost };
    })
    .sort((a, b) => a.start - b.start || a.agent.localeCompare(b.agent));
}

function shares(list: Ev[], key: (e: Ev) => string): Share[] {
  const groups = new Map<string, Ev[]>();
  for (const e of list) (groups.get(key(e)) ?? groups.set(key(e), []).get(key(e))!).push(e);
  return [...groups.entries()]
    .map(([k, l]) => {
      const s = sumOf(l);
      return { key: k, requests: s.requests, tokens: s.tokens, cost: s.cost, missingPrice: 0 };
    })
    .sort((a, b) => b.cost - a.cost || b.requests - a.requests);
}

function brief(id: string, list: Ev[]): SessionBrief {
  const meta = metas.get(id)!;
  const all = visible().filter((e) => e.sessionId === id);
  const main = all.filter((e) => !e.subagentId);
  const last = main.at(-1);
  const s = sumOf(list);
  const byTok = shares(list, (e) => e.model).sort((a, b) => b.tokens.total - a.tokens.total);
  return {
    sessionId: id,
    agent: meta.agent,
    project: meta.project,
    title: meta.title,
    model: last?.model ?? byTok[0]?.key ?? null,
    models: byTok.map((m) => m.key),
    firstTs: list[0]!.ts,
    lastTs: list.at(-1)!.ts,
    requests: s.requests,
    tokens: s.tokens,
    cost: s.cost,
    missingPrice: 0,
    subagents: new Set(list.map((e) => e.subagentId).filter(Boolean)).size,
    context: last ? last.input + last.cacheRead + last.cacheWrite : null,
    contextWindow: last ? contextWindow(last.model) : null,
  };
}

function groupBySession(list: Ev[]): Map<string, Ev[]> {
  const m = new Map<string, Ev[]>();
  for (const e of list) (m.get(e.sessionId) ?? m.set(e.sessionId, []).get(e.sessionId)!).push(e);
  return m;
}

/** 某时间之后有请求的会话，汇总整个会话 */
function activeSince(since: number): SessionBrief[] {
  const ids = new Set(visible().filter((e) => e.ts >= since).map((e) => e.sessionId));
  const all = groupBySession(visible().filter((e) => ids.has(e.sessionId)));
  return [...all.entries()].map(([id, l]) => brief(id, l)).sort((a, b) => b.lastTs - a.lastTs);
}

function overview(): Overview {
  const now = Date.now();
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const dayStart = day.getTime();
  const minuteStart = now - (now % MIN) - 59 * MIN;
  const today = visible().filter(inRange(dayStart, now + 1));
  const byModel = shares(today, (e) => e.model);
  return {
    now,
    dayStart,
    firstTs: visible()[0]?.ts ?? null,
    today: sumOf(today),
    yesterday: sumOf(visible().filter(inRange(dayStart - DAY, now + 1 - DAY))),
    hourly: buckets(dayStart, HOUR, now + 1),
    minuteStart,
    minutes: buckets(minuteStart, MIN, now + 1),
    last3m: sumOf(visible().filter(inRange(now - 3 * MIN, now + 1))),
    byAgent: shares(today, (e) => e.agent),
    byModel,
    cacheSaved: byModel.reduce((acc, m) => {
      const [ri, , rcr] = rates(m.key);
      return acc + (m.tokens.cacheRead * (ri - rcr)) / 1e6;
    }, 0),
    active: activeSince(now - 30 * MIN),
    recent: visible().slice(-30).reverse().map(toEvent),
  };
}

function live(): Live {
  const now = Date.now();
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const sessions = activeSince(now - 3 * HOUR)
    .slice(0, 24)
    .map((b) => ({
      ...b,
      recent: visible()
        .filter((e) => e.sessionId === b.sessionId)
        .slice(-40)
        .map(
          (e): RequestBar => ({
            ts: e.ts,
            tokens: e.input + e.output + e.cacheRead + e.cacheWrite,
            output: e.output,
            cost: e.cost,
            subagent: e.subagentId != null,
          }),
        ),
    }));
  return {
    now,
    last3m: sumOf(visible().filter(inRange(now - 3 * MIN, now + 1))),
    minute: sumOf(visible().filter(inRange(now - (now % MIN), now + 1))),
    today: sumOf(visible().filter(inRange(day.getTime(), now + 1))),
    sessions,
    events: visible().slice(-200).reverse().map(toEvent),
  };
}

function sessionList(since: number | null): SessionBrief[] {
  const list = visible().filter((e) => since == null || e.ts >= since);
  return [...groupBySession(list).entries()].map(([id, l]) => brief(id, l)).sort((a, b) => b.lastTs - a.lastTs);
}

function detail(id: string): SessionDetail | null {
  const list = visible().filter((e) => e.sessionId === id);
  if (list.length === 0) return null;
  const threads = new Map<string, Ev[]>();
  for (const e of list) {
    const k = e.subagentId ?? "";
    (threads.get(k) ?? threads.set(k, []).get(k)!).push(e);
  }
  return {
    ...brief(id, list),
    byModel: shares(list, (e) => e.model),
    threads: [...threads.entries()]
      .map(([k, l]): ThreadRow => {
        const s = sumOf(l);
        return {
          subagentId: k || null,
          requests: s.requests,
          tokens: s.tokens,
          cost: s.cost,
          firstTs: l[0]!.ts,
          lastTs: l.at(-1)!.ts,
        };
      })
      .sort((a, b) => Number(a.subagentId != null) - Number(b.subagentId != null) || a.firstTs - b.firstTs),
    requestRows: list.map((e) => ({
      ts: e.ts,
      model: e.model,
      subagentId: e.subagentId,
      tokens: tok(e.input, e.output, e.cacheRead, e.cacheWrite),
      cost: e.cost,
    })),
  };
}

// ── 额度（合成）：当前窗口的用量来自上面的合成请求，历史窗口和上限样本是编造的 ──
const QUOTA_MODE = params.get("quota") ?? "";
const WIN_MS = 5 * HOUR;
const floorTo = (ms: number, step: number) => ms - (ms % step);
const winStart = floorTo(T0 - (QUOTA_MODE === "limited" ? 250 : 130) * MIN, 10 * MIN);

const settings: Settings = {
  notify: true,
  quotaLeadMin: 30,
  quotaConservative: true,
  quotaCapUsd: null,
  notifyLimited: true,
  notifyReset: true,
  trayTitle: "cost",
  plan: "max5",
  currency: "USD",
  cnyRate: 7.2,
  // ?svc=on：本地服务全开（截图用）；?svc=busy：再加上 OTLP 端口被占用
  otlpEnabled: params.has("svc"),
  otlpPort: 4318,
  apiEnabled: params.has("svc"),
  proxyEnabled: params.has("svc"),
  httpPort: 8787,
  upstreams: params.has("svc") ? [{ id: "lab", baseUrl: "https://llm.lab.example", includeUsage: true }] : [],
  floatEnabled: false,
  floatPos: null,
  floatExpanded: false,
  floatOpacity: 0.92,
  priceOverrides: [],
  budgetRepeatPct: 50,
};
let autostartOn = false;
let closeToTrayOn = false;

function claudeIn(from: number, to: number): Ev[] {
  return visible().filter((e) => e.agent === "claude-code" && e.ts >= from && e.ts < to);
}
const costOf = (list: Ev[]) => list.reduce((a, e) => a + e.cost, 0);

// 上限的量级跟着合成数据走：让当前窗口开始时用到 6 成左右
let capBase: number | null = null;
function baseCap(): number {
  capBase ??= Math.max(5, Math.round(costOf(claudeIn(winStart, T0 + 1)) / 0.6));
  return capBase;
}

const SAMPLE_FACTORS = [1.0, 0.62, 1.12, 0.8, 1.35, 0.9, 1.04, 0.74, 1.18];
let pastCache: QuotaWindow[] | null = null;
function pastWindows(): QuotaWindow[] {
  if (pastCache) return pastCache;
  const cap = baseCap();
  const r = mulberry32(77);
  const out: QuotaWindow[] = [];
  let end = winStart - 2 * HOUR;
  let k = 0;
  for (let i = 0; i < 13; i++) {
    const start = floorTo(end - WIN_MS, 10 * MIN);
    const hit = QUOTA_MODE !== "none" && i % 3 !== 1 && k < SAMPLE_FACTORS.length;
    if (hit) {
      const used = Math.round(cap * SAMPLE_FACTORS[k++]! * 100) / 100;
      out.push({
        start,
        end: start + WIN_MS,
        anchored: true,
        hitAt: start + Math.round((2.2 + r() * 2.5) * HOUR),
        requests: Math.round(used / 0.11),
        used,
        usedAtHit: used,
      });
    } else {
      const used = Math.round(cap * (0.12 + r() * 0.55) * 100) / 100;
      out.push({ start, end: start + WIN_MS, anchored: false, hitAt: null, requests: Math.round(used / 0.11), used, usedAtHit: null });
    }
    end = start - Math.round((3 + r() * 16) * HOUR);
  }
  pastCache = out;
  return out;
}

function estimateOf(xs: number[]): QuotaCap | null {
  if (xs.length === 0) return null;
  const v = [...xs].sort((a, b) => a - b);
  const p = (q: number) => v[Math.floor(q * (v.length - 1))]!;
  return { samples: v.length, median: p(0.5), low: p(0.25), high: p(0.75), min: v[0]!, max: v[v.length - 1]! };
}

function etaOf(now: number, end: number, used: number, rate: number, cap: number): number | null {
  if (used >= cap || rate <= 0) return null;
  const t = now + ((cap - used) / rate) * MIN;
  return t < end ? Math.round(t) : null;
}

function quotaStatus(): QuotaStatus {
  const now = Date.now();
  const past = pastWindows();
  const est = estimateOf(past.flatMap((w) => (w.usedAtHit != null ? [w.usedAtHit] : [])));
  const manual = settings.quotaCapUsd;
  const cap = manual ?? est?.median ?? null;
  const alertCap = manual ?? (est ? (settings.quotaConservative ? est.low : est.median) : null);
  let state: QuotaState = "idle";
  let window: QuotaWindow | null = null;
  let curve: [number, number][] = [];
  let rate = 0;
  if (QUOTA_MODE === "limited") {
    const hitAt = floorTo(T0 - 25 * MIN, MIN);
    const used = Math.round((cap ?? baseCap()) * 0.93 * 100) / 100;
    // 合成的累计曲线：每 3 分钟一个点，到触顶为止
    const r = mulberry32(5);
    const steps: [number, number][] = [];
    let acc = 0;
    for (let t = winStart + 2 * MIN; t <= hitAt; t += 3 * MIN) {
      acc += r() < 0.18 ? 0 : 0.4 + r();
      steps.push([t, acc]);
    }
    curve = steps.map(([t, v]) => [t, (v / acc) * used]);
    window = { start: winStart, end: winStart + WIN_MS, anchored: true, hitAt, requests: 418, used, usedAtHit: used };
    state = "limited";
  } else if (QUOTA_MODE !== "idle") {
    const evs = claudeIn(winStart, now + 1);
    let acc = 0;
    for (const e of evs) {
      acc += e.cost;
      const m = floorTo(e.ts, MIN);
      const last = curve[curve.length - 1];
      if (last && last[0] === m) last[1] = acc;
      else curve.push([m, acc]);
    }
    rate = costOf(claudeIn(now - 20 * MIN, now + 1)) / 20;
    window = { start: winStart, end: winStart + WIN_MS, anchored: false, hitAt: null, requests: evs.length, used: acc, usedAtHit: null };
    state = "active";
  }
  const w = window;
  const active = state === "active" && w != null;
  const history = w ? [w, ...past] : past;
  return {
    now,
    state,
    window: w,
    cap,
    capSource: manual != null ? "manual" : est ? "estimate" : "none",
    estimate: est,
    alertCap,
    usedPct: w && cap != null ? (state === "limited" ? Math.max(w.used, cap) / cap : w.used / cap) : null,
    rate,
    eta: active && cap != null ? etaOf(now, w.end, w.used, rate, cap) : null,
    overCap: active && cap != null && w.used >= cap,
    etaAlert: active && alertCap != null ? etaOf(now, w.end, w.used, rate, alertCap) : null,
    curve,
    history,
    weekUsed: history.filter((x) => x.start > now - 7 * DAY).reduce((a, x) => a + x.used, 0),
    weekHits: history.filter((x) => x.hitAt != null && x.hitAt > now - 7 * DAY).length,
  };
}

function officialQuotas(): OfficialQuota[] {
  if (MODE !== "multi") return [];
  return [
    { agent: "codex", limit: "five_hour", ts: T0 - 4 * MIN, usedPct: 0.42, resetsAt: T0 + 133 * MIN, windowMin: 300 },
    { agent: "codex", limit: "seven_day", ts: T0 - 4 * MIN, usedPct: 0.18, resetsAt: T0 + 3 * DAY + 5 * HOUR, windowMin: 10080 },
    { agent: "claude-code", limit: "seven_day", ts: T0 - 2 * MIN, usedPct: 0.34, resetsAt: T0 + 2 * DAY + 3 * HOUR, windowMin: 10080 },
  ];
}

// ── 提醒记录（合成） ──
const usd = (x: number) => `$${x.toFixed(2)}`;
const hm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const alertList: Alert[] = (() => {
  const cap = 30;
  const items: Omit<Alert, "id">[] = [
    { key: "budget:1:d:50", ts: T0 - 38 * MIN, kind: "budget", level: "info", title: "今日预算已用一半", body: `今日已花 ${usd(20.4)}，预算 ${usd(40)}。` },
    {
      key: "quota:w1:reset",
      ts: T0 - 23 * HOUR,
      kind: "quota",
      level: "info",
      title: "Claude 额度已重置",
      body: "新的 5 小时窗口开始了，可以继续用。",
    },
    {
      key: "quota:w1:limited",
      ts: T0 - 23.8 * HOUR,
      kind: "quota",
      level: "critical",
      title: "Claude 额度已用完",
      body: `5 小时窗口的额度用完了，${hm(T0 - 23 * HOUR)} 重置（还要等 48 分）。`,
    },
    {
      key: "quota:w1:soon",
      ts: T0 - 24.6 * HOUR,
      kind: "quota",
      level: "warning",
      title: "Claude 额度可能快用完了",
      body: `5 小时窗口已用 ${usd(cap * 0.71)}（估计上限 ${usd(cap * 0.8)}–${usd(cap)}）。按近 20 分钟的速度，最早约 ${hm(T0 - 24 * HOUR)} 用完。窗口 ${hm(T0 - 23 * HOUR)} 重置。`,
    },
    {
      key: "budget:2:m:80",
      ts: T0 - 3 * DAY,
      kind: "budget",
      level: "warning",
      title: "Claude Code 本月预算已用 80%",
      body: `本月已花 ${usd(486.2)}，预算 ${usd(600)}。`,
    },
  ];
  return items.map((a, i) => ({ id: 100 - i, ...a }));
})();

if (params.get("alert") === "1") {
  setTimeout(() => {
    const a: Alert = {
      id: 101,
      key: "quota:mock:soon",
      ts: Date.now(),
      kind: "quota",
      level: "warning",
      title: "Claude 额度可能快用完了",
      body: `5 小时窗口已用 ${usd(24.1)}（估计上限 ${usd(24)}–${usd(30)}）。按近 20 分钟的速度，最早约 ${hm(Date.now() + 26 * MIN)} 用完。窗口 ${hm(winStart + WIN_MS)} 重置。`,
    };
    alertList.unshift(a);
    emit("tp://alert", a);
  }, 4000);
}

// ── 预算（合成，存在内存里） ──
let budgetSeq = 3;
let budgetList: Budget[] = [
  { id: 1, period: "day", scope: "all", scopeValue: null, amountUsd: 40, enabled: true },
  { id: 2, period: "month", scope: "agent", scopeValue: "claude-code", amountUsd: 600, enabled: true },
];

function periodStart(now: number, period: BudgetPeriod): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (period === "week") d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (period === "month") d.setDate(1);
  return d.getTime();
}

function budgetViews(): BudgetView[] {
  const now = Date.now();
  return budgetList.map((b) => {
    const ps = periodStart(now, b.period);
    const spent = costOf(
      visible().filter(
        (e) => e.ts >= ps && (b.scope === "all" || (b.scope === "agent" ? e.agent === b.scopeValue : e.project === b.scopeValue)),
      ),
    );
    return { ...b, periodStart: ps, spent };
  });
}

function saveBudget(b: Budget): BudgetView[] {
  if (!(b.amountUsd > 0)) throw new Error("预算金额要大于 0");
  if (b.scope !== "all" && !b.scopeValue) throw new Error("没有选择 agent 或项目");
  const clean: Budget = { ...b, scopeValue: b.scope === "all" ? null : b.scopeValue };
  if (b.id == null) budgetList.push({ ...clean, id: budgetSeq++ });
  else budgetList = budgetList.map((x) => (x.id === b.id ? clean : x));
  return budgetViews();
}

function sanitize(s: Settings): Settings {
  return {
    ...s,
    quotaLeadMin: Math.min(180, Math.max(5, Math.round(s.quotaLeadMin))),
    quotaCapUsd: s.quotaCapUsd != null && s.quotaCapUsd > 0 ? s.quotaCapUsd : null,
    cnyRate: s.cnyRate > 0 ? s.cnyRate : 7.2,
    currency: s.currency === "CNY" ? "CNY" : "USD",
    trayTitle: ["cost", "quota", "none"].includes(s.trayTitle) ? s.trayTitle : "cost",
    otlpPort: s.otlpPort >= 1024 && s.otlpPort <= 65535 ? s.otlpPort : 4318,
    httpPort: s.httpPort >= 1024 && s.httpPort <= 65535 && s.httpPort !== s.otlpPort ? s.httpPort : 8787,
    budgetRepeatPct: Math.min(1000, Math.max(0, Math.round(Number(s.budgetRepeatPct) || 0))),
  };
}

// ── 本地服务（合成）：内置上游同后端 server::proxy::PRESETS；统计数字是编造的 ──
const PRESETS: UpstreamPreset[] = [
  { id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", includeUsage: false },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com", includeUsage: true },
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com", includeUsage: true },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", includeUsage: true },
  { id: "moonshot", name: "Moonshot（Kimi）", baseUrl: "https://api.moonshot.cn", includeUsage: false },
  { id: "zhipu", name: "智谱 BigModel", baseUrl: "https://open.bigmodel.cn/api/paas", includeUsage: false },
  { id: "dashscope", name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode", includeUsage: true },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api", includeUsage: false },
];

function localService(): LocalService {
  const s = settings;
  const t = Date.now();
  const busy = params.get("svc") === "busy";
  const port = (enabled: boolean, p: number, taken = false): ServicePort => ({
    enabled,
    port: p,
    listening: enabled && !taken,
    error: enabled && taken ? `端口 ${p} 已被别的程序占用，换一个端口试试` : null,
  });
  const otel: OtelStats = s.otlpEnabled && !busy
    ? {
        requests: 46,
        rejected: 0,
        items: 212,
        used: 61,
        merged: 57,
        skipped: 0,
        lastAt: t - 4_000,
        services: [{ name: "claude-code", lastAt: t - 4_000, used: 61 }],
        lastError: null,
      }
    : { requests: 0, rejected: 0, items: 0, used: 0, merged: 0, skipped: 0, lastAt: null, services: [], lastError: null };
  const proxied: ProxyStats = s.proxyEnabled
    ? {
        requests: 128,
        recorded: 119,
        merged: 0,
        noUsage: 6,
        skipped: 2,
        failed: 1,
        lastAt: t - 26_000,
        clients: [
          { name: "nightly-eval", lastAt: t - 26_000, used: 97 },
          { name: "OpenAI/Python", lastAt: t - 3_600_000, used: 22 },
        ],
        lastError: "上游 deepseek 返回 401 Unauthorized",
      }
    : { requests: 0, recorded: 0, merged: 0, noUsage: 0, skipped: 0, failed: 0, lastAt: null, clients: [], lastError: null };
  const on = s.otlpEnabled || s.apiEnabled || s.proxyEnabled;
  return {
    status: on
      ? {
          otlp: port(s.otlpEnabled, s.otlpPort, busy),
          http: port(s.apiEnabled || s.proxyEnabled, s.httpPort),
          api: s.apiEnabled,
          proxy: s.proxyEnabled,
          otel,
          proxied,
          writeError: null,
        }
      : null,
    error: null,
    presets: PRESETS,
  };
}

// ── 分析 ──
const pad2 = (n: number) => String(n).padStart(2, "0");
function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function analytics(since: number | null): Analytics {
  const now = Date.now();
  const list = visible().filter((e) => since == null || e.ts >= since);
  const dayGroups = new Map<string, Ev[]>();
  const heatGroups = new Map<string, Ev[]>();
  for (const e of list) {
    const dk = `${dayKey(e.ts)}|${e.agent}`;
    (dayGroups.get(dk) ?? dayGroups.set(dk, []).get(dk)!).push(e);
    const d = new Date(e.ts);
    const hk = `${d.getDay()}|${d.getHours()}`;
    (heatGroups.get(hk) ?? heatGroups.set(hk, []).get(hk)!).push(e);
  }
  const days: DayRow[] = [...dayGroups.entries()]
    .map(([k, l]) => {
      const [day, agent] = k.split("|");
      const sm = sumOf(l);
      return { day: day!, agent: agent!, requests: sm.requests, tokens: sm.tokens, cost: sm.cost };
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.agent.localeCompare(b.agent));
  const heat: HourCell[] = [...heatGroups.entries()].map(([k, l]) => {
    const [wd, h] = k.split("|").map(Number);
    const sm = sumOf(l);
    return { weekday: wd!, hour: h!, requests: sm.requests, tokens: sm.tokens, cost: sm.cost };
  });
  const byModel = shares(list, (e) => e.model);
  return {
    from: since ?? list[0]?.ts ?? now,
    to: now,
    totals: sumOf(list),
    days,
    heat,
    byAgent: shares(list, (e) => e.agent),
    byModel,
    byProject: shares(list, (e) => e.project),
    cacheSaved: byModel.reduce((acc, m) => {
      const [ri, , rcr] = rates(m.key);
      return acc + (m.tokens.cacheRead * (ri - rcr)) / 1e6;
    }, 0),
  };
}

// ── 模型价格（合成）：内置价格同 src-tauri/pricing/models.json 里这几个模型；"lab-coder-v2" 是编造的缺价模型 ──
const TABLE_VERSION = "2026-11-mock";
const dto = (input: number, output: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number): PriceDto => ({
  input,
  output,
  cacheRead,
  cacheWrite5m,
  cacheWrite1h,
});
const PRICE_TABLE: Record<string, { price: PriceDto; tiered?: boolean }> = {
  "claude-opus-4-8": { price: dto(5, 25, 0.5, 6.25, 10) },
  "claude-opus-4-5": { price: dto(5, 25, 0.5, 6.25, 10) },
  "claude-sonnet-4-6": { price: dto(3, 15, 0.3, 3.75, 6) },
  "claude-sonnet-4-5": { price: dto(3, 15, 0.3, 3.75, 6) },
  "claude-haiku-4-5": { price: dto(1, 5, 0.1, 1.25, 2) },
  "gpt-5.1": { price: dto(1.25, 10, 0.125, 1.25, 1.25) },
  "gemini-2.5-pro": { price: dto(1.25, 10, 0.125, 1.25, 1.25), tiered: true },
};
const PRICE_ALIASES: Record<string, string> = { "gpt-5.1-codex": "gpt-5.1" };
const tableLookup = (key: string) => PRICE_TABLE[key] ?? PRICE_TABLE[PRICE_ALIASES[key] ?? ""] ?? null;

/** 同后端 pricing::normalize_model：小写，去掉平台前缀、日期后缀等 */
function normalizeModel(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.split("[")[0]!;
  s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(/^(?:(?:global|us|eu|apac|jp|au)\.)?anthropic\./, "");
  s = s.split("@")[0]!;
  s = s.replace(/-v\d+:.*$/, "");
  s = s.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  if (s.startsWith("claude-")) s = s.replaceAll(".", "-");
  return s.replace(/-\d{8}$/, "");
}

let pricedWith: PriceOverride[] = [];
let repricingUntil = 0;
const priceLabel = () =>
  settings.priceOverrides.length ? `${TABLE_VERSION} + ${settings.priceOverrides.length} 项手动价格` : TABLE_VERSION;
status.pricingVersion = priceLabel();

function modelPrices(): ModelPrices {
  const priceOf = ({ model: _model, ...p }: PriceOverride): PriceDto => p;
  const by = new Map<string, ModelPriceRow>();
  const row = (key: string) => {
    let r = by.get(key);
    if (!r) {
      const manual = settings.priceOverrides.find((o) => o.model === key);
      const table = tableLookup(key);
      r = {
        model: key,
        names: [],
        requests: 0,
        unpriced: 0,
        lastTs: null,
        origin: manual ? "manual" : table ? "builtin" : "missing",
        price: manual ? priceOf(manual) : (table?.price ?? null),
        builtin: table?.price ?? null,
        tiered: table?.tiered ?? false,
      };
      by.set(key, r);
    }
    return r;
  };
  const add = (name: string, requests: number, lastTs: number) => {
    const r = row(normalizeModel(name));
    r.requests += requests;
    r.lastTs = Math.max(r.lastTs ?? 0, lastTs);
    if (name !== r.model && !r.names.includes(name) && r.names.length < 5) r.names.push(name);
  };
  for (const e of visible()) add(e.model, 1, e.ts);
  if (MODE === "multi") add("Lab-Coder-V2", 37, T0 - 3 * HOUR);
  for (const o of settings.priceOverrides) row(o.model);
  // 还没重算完的请求按旧口径算：缺价的数目要等重算完才变
  for (const r of by.values()) {
    const priced = pricedWith.some((o) => o.model === r.model) || tableLookup(r.model) != null;
    r.unpriced = priced ? 0 : r.requests;
  }
  const rows = [...by.values()].sort(
    (a, b) => Number(b.unpriced > 0) - Number(a.unpriced > 0) || b.requests - a.requests || a.model.localeCompare(b.model),
  );
  return {
    label: priceLabel(),
    tableVersion: TABLE_VERSION,
    source: "浏览器预览的合成数据：内置价格取自 Anthropic、OpenAI、Google 的官方价格页",
    rows,
    repricing: Date.now() < repricingUntil,
  };
}

/** 同后端 PriceOverride::checked */
function checkedPrice(p: PriceOverride): PriceOverride {
  const model = normalizeModel(String(p.model ?? ""));
  if (!model || [...model].length > 128) throw new Error("模型名不能为空，也不能超过 128 个字符");
  const nums = [p.input, p.output, p.cacheRead, p.cacheWrite5m, p.cacheWrite1h];
  if (!nums.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 10_000)) {
    throw new Error(`${model} 的单价要在 0 到 10000 美元 / 百万 token 之间`);
  }
  return { ...p, model };
}

/** 改了手动价格：换口径，过一会儿"重算完"，推一次全量刷新（同 app::pricing::change） */
function changePrices(list: PriceOverride[]) {
  settings.priceOverrides = list;
  status.pricingVersion = priceLabel();
  emit("tp://status", { ...status });
  emit("tp://settings", null);
  repricingUntil = Date.now() + 1_500;
  setTimeout(() => {
    pricedWith = [...settings.priceOverrides];
    emit("tp://usage", []);
  }, 1_550);
}

// ── 数据源 ──
function sources(): Sources {
  const list = visible();
  const of = (agent: string) => list.filter((e) => e.agent === agent);
  const src = (id: string, name: string, verified: boolean, candidates: string[], root: string, files: number, note: string) => {
    const evs = of(id);
    const found = evs.length > 0;
    return {
      id,
      name,
      verified,
      candidates,
      roots: found ? [root] : [],
      files: found ? files : 0,
      events: evs.length,
      firstTs: evs[0]?.ts ?? null,
      lastTs: evs.at(-1)?.ts ?? null,
      note,
    };
  };
  return {
    agents: [
      src("claude-code", "Claude Code", true, ["~/.claude/projects", "~/.config/claude/projects"], "/home/demo/.claude/projects", 214, ""),
      src("codex", "Codex", false, ["~/.codex/sessions"], "/home/demo/.codex/sessions", 18, ""),
      src("gemini", "Gemini CLI", false, ["~/.gemini/tmp"], "/home/demo/.gemini/tmp", 9, ""),
      src("opencode", "OpenCode", false, ["~/.local/share/opencode/storage"], "/home/demo/.local/share/opencode/storage", 0, "只支持旧版的 JSON 存储；新版改存 SQLite，暂不支持"),
    ],
    db: {
      path: status.dbPath,
      sizeBytes: 48_300_000,
      events: list.length,
      sessions: new Set(list.map((e) => e.sessionId)).size,
      quotaEvents: 37,
      firstTs: list[0]?.ts ?? null,
      lastTs: list.at(-1)?.ts ?? null,
      schemaVersion: "2",
      pricingVersion: status.pricingVersion,
    },
  };
}

export async function handle(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  // 模拟一点 IPC 延迟
  await new Promise((r) => setTimeout(r, 40));
  switch (cmd) {
    case "overview":
      return overview();
    case "live":
      return live();
    case "sessions":
      return sessionList((args?.since as number | null) ?? null);
    case "session_detail":
      return detail(String(args?.sessionId ?? ""));
    case "status":
      return { ...status };
    case "set_paused":
      status.paused = Boolean(args?.paused);
      emit("tp://status", { ...status });
      return { ...status };
    case "quit_app":
      return null;
    case "quota_status":
      return quotaStatus();
    case "official_quotas":
      return officialQuotas();
    case "alert_log":
      return alertList.slice(0, Number(args?.limit ?? 100));
    case "budgets":
      return budgetViews();
    case "save_budget":
      return saveBudget(args?.budget as Budget);
    case "delete_budget":
      budgetList = budgetList.filter((b) => b.id !== Number(args?.id));
      return budgetViews();
    case "budget_options": {
      const last = new Map<string, number>();
      for (const e of visible()) last.set(e.project, e.ts);
      return {
        agents: [...new Set(visible().map((e) => e.agent))],
        projects: [...last.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p),
      };
    }
    case "get_settings":
      return { ...settings };
    case "save_settings": {
      // 悬浮窗的位置等、手动价格以后端为准（同 app::save_settings）
      const { floatPos, floatExpanded, floatOpacity, priceOverrides } = settings;
      Object.assign(settings, sanitize(args?.settings as Settings), { floatPos, floatExpanded, floatOpacity, priceOverrides });
      setTimeout(() => emit("tp://server", null), 120);
      if (status.floatRunning !== settings.floatEnabled) {
        status.floatRunning = settings.floatEnabled;
        emit("tp://status", { ...status });
      }
      return { ...settings };
    }
    case "local_service":
      return localService();
    case "autostart":
      return autostartOn;
    case "set_autostart":
      autostartOn = Boolean(args?.enabled);
      return autostartOn;
    case "host_info":
      return { platform: "desktop", closeToTray: closeToTrayOn, toggleFloatCommand: "agent-collab --toggle-float" };
    case "set_close_to_tray":
      closeToTrayOn = Boolean(args?.enabled);
      return { platform: "desktop", closeToTray: closeToTrayOn, toggleFloatCommand: "agent-collab --toggle-float" };
    case "analytics":
      return analytics((args?.since as number | null) ?? null);
    case "sources":
      return sources();
    case "model_prices":
      return modelPrices();
    case "save_price_override": {
      const price = checkedPrice(args?.price as PriceOverride);
      const prev = typeof args?.previous === "string" ? normalizeModel(args.previous) : null;
      const keep = settings.priceOverrides.filter((o) => o.model !== price.model && o.model !== prev);
      if (keep.length >= 200) throw new Error("手动价格最多 200 项");
      changePrices([...keep, price]);
      return modelPrices();
    }
    case "delete_price_override": {
      const key = normalizeModel(String(args?.model ?? ""));
      changePrices(settings.priceOverrides.filter((o) => o.model !== key));
      return modelPrices();
    }
    case "export_usage": {
      // 浏览器预览里没有保存对话框：假装选了下载目录，行数取分析页同一范围的合成数据（按天汇总按 天 × agent 粗算）
      await new Promise((r) => setTimeout(r, 600));
      const kind = String(args?.kind ?? "daily");
      const format = String(args?.format ?? "csv");
      const a = analytics(typeof args?.since === "number" ? args.since : null);
      const rows = kind === "requests" ? a.totals.requests : kind === "sessions" ? a.totals.sessions : a.days.length;
      const day = new Date().toISOString().slice(0, 10);
      return { path: `/home/demo/下载/tokenpulse-${kind}-${day}.${format}`, rows, bytes: rows * (kind === "requests" ? 310 : 190) };
    }
    case "reveal_export":
      return null;
    default:
      throw new Error(`未知命令 ${cmd}`);
  }
}
