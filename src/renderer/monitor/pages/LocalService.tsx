// 本地服务（M3）：OpenTelemetry 接收、API 代理、本地 API。默认全关，只监听 127.0.0.1。
// 状态每 3 秒刷新；服务重启（改开关、端口、上游）后后端发 tp://server，立即刷新。

import { useEffect, useState, type ReactNode } from "react";
import { IconCheck, IconChevron, IconCopy, IconLock, IconPlus, IconTrash, IconWarn } from "../components/Icons";
import { Card, Dot, ErrorNote, Seg, Switch } from "../components/ui";
import { copyText } from "../lib/clipboard";
import { fmtAgo, fmtInt } from "../lib/format";
import { useLocalService, useNow, useSaveSettings } from "../lib/hooks";
import type { OtelStats, ProxyStats, Seen, ServicePort, Settings, Upstream, UpstreamPreset } from "../lib/types";

const HOST = "127.0.0.1";

export function LocalServiceCard({ s }: { s: Settings }) {
  const svc = useLocalService();
  const save = useSaveSettings();
  const now = useNow(5_000);
  const set = (patch: Partial<Settings>) => save.mutate({ ...s, ...patch });
  const st = svc.data?.status ?? null;
  const failed = svc.data?.error != null;
  const otlp = runState(s.otlpEnabled, st?.otlp, st?.otlp.enabled ?? false, s.otlpPort, failed);
  const proxy = runState(s.proxyEnabled, st?.http, st?.proxy ?? false, s.httpPort, failed);
  const api = runState(s.apiEnabled, st?.http, st?.api ?? false, s.httpPort, failed);
  // 说明默认收起；开着却还没收到过数据时展开。点开关打开服务时也展开
  const [otelHelp, setOtelHelp] = useState<boolean | null>(null);
  const [upHelp, setUpHelp] = useState<boolean | null>(null);
  const [apiHelp, setApiHelp] = useState(false);
  const otelOpen = otelHelp ?? (otlp.live && st?.otel.requests === 0);
  const upOpen = upHelp ?? (proxy.live && st?.proxied.requests === 0);
  return (
    <Card className="flex flex-col px-5 pt-[18px] pb-1.5" aria-label="本地服务">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="m-0 text-sm font-semibold">本地服务</h3>
        <span className="inline-flex items-center gap-1.5 text-xs text-fg3">
          <IconLock size={12} />
          只监听 {HOST}，不接受网页发来的请求
        </span>
      </div>
      <p className="m-0 mt-0.5 text-xs leading-relaxed text-fg3">
        给没有本地日志、或者日志里缺记录的程序用：让它把用量报给 AgentCollab 的用量监控，或者经本机代理转发。默认全部关闭，开关立即生效
      </p>
      <div className="flex flex-col gap-2 pt-2.5 empty:hidden">
        {svc.error && <ErrorNote error={svc.error} prefix="读取服务状态失败" />}
        {svc.data?.error && <ErrorNote error={svc.data.error} prefix="本地服务没有启动" />}
        {st?.writeError && <ErrorNote error={st.writeError} prefix="写入数据库失败，正在重试" />}
        {save.error && <ErrorNote error={save.error} prefix="保存失败" />}
      </div>

      <Section
        title="OpenTelemetry 接收"
        tag={{ label: "未核对", title: "Claude Code 遥测的格式按官方文档实现，还没有用真实的上报数据核对过" }}
        desc="接收 Claude Code 等程序用 OTLP 上报的事件，只取 token 数、模型、时间和会话，其余字段直接丢弃"
        run={otlp}
        control={
          <Switch
            checked={s.otlpEnabled}
            onChange={(v) => {
              set({ otlpEnabled: v });
              if (v) setOtelHelp(true);
            }}
            label="OpenTelemetry 接收"
          />
        }
      >
        {otlp.live && st && <OtelFacts o={st.otel} now={now} />}
        {otlp.live && st?.otel.lastError && <Problem>最近一次拒收：{st.otel.lastError}</Problem>}
        {otlp.live && st && <SeenList label="来源" list={st.otel.services} now={now} />}
        <Disclosure label="接入 Claude Code" open={otelOpen} onToggle={() => setOtelHelp(!otelOpen)}>
          <OtelSetup port={s.otlpPort} />
        </Disclosure>
      </Section>

      <Section
        title="API 代理"
        tag={{ label: "未核对", title: "各家接口回复里的用量格式按公开文档实现，还没有用真实请求核对过" }}
        desc="把程序里的 API 地址换成本机代理，转发时顺便从回复里读出用量。不保存请求、回复和 API Key"
        run={proxy}
        control={
          <Switch
            checked={s.proxyEnabled}
            onChange={(v) => {
              set({ proxyEnabled: v });
              if (v) setUpHelp(true);
            }}
            label="API 代理"
          />
        }
      >
        {proxy.live && st && <ProxyFacts p={st.proxied} now={now} />}
        {proxy.live && st?.proxied.lastError && <Problem>最近一次失败：{st.proxied.lastError}</Problem>}
        {proxy.live && st && <SeenList label="客户端" list={st.proxied.clients} now={now} />}
        <Disclosure
          label={`上游地址（${(svc.data?.presets.length ?? 0) + s.upstreams.length} 个）`}
          open={upOpen}
          onToggle={() => setUpHelp(!upOpen)}
        >
          <Upstreams s={s} presets={svc.data?.presets ?? []} onChange={(upstreams) => set({ upstreams })} />
        </Disclosure>
      </Section>

      <Section
        title="本地 API"
        desc={`只读的 JSON 接口，给 GNOME 顶栏扩展和自己的脚本用。和 API 代理共用端口 ${s.httpPort}`}
        run={api}
        control={<Switch checked={s.apiEnabled} onChange={(v) => set({ apiEnabled: v })} label="本地 API" />}
      >
        <Disclosure label="接口列表" open={apiHelp} onToggle={() => setApiHelp(!apiHelp)}>
          <ApiHelp port={s.httpPort} />
        </Disclosure>
      </Section>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
        <div className="min-w-0 flex-[1_1_220px]">
          <div className="text-[13px] font-medium">端口</div>
          <div className="mt-0.5 text-xs leading-relaxed text-fg3">1024–65535，两个不能相同。改了之后服务自动重启</div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <PortInput
            prefix="OTLP"
            value={s.otlpPort}
            other={s.httpPort}
            onCommit={(otlpPort) => set({ otlpPort })}
          />
          <PortInput
            prefix="代理 / API"
            value={s.httpPort}
            other={s.otlpPort}
            onCommit={(httpPort) => set({ httpPort })}
          />
        </div>
      </div>
    </Card>
  );
}

// ── 运行状态 ──

interface Run {
  color: string;
  label: string;
  /** 正在监听 */
  live: boolean;
  error?: string;
}

/**
 * 一项服务现在的状态。设置刚改过、服务还没按新设置重启时（端口对不上）算"启动中"。
 * `served`：这项服务在当前运行的服务里开着（OTLP 看端口，代理和 API 看各自的开关）。
 */
function runState(on: boolean, port: ServicePort | undefined, served: boolean, want: number, failed: boolean): Run {
  const starting: Run = { color: "var(--text3)", label: "启动中…", live: false };
  if (!on) return { color: "var(--line2)", label: "已关闭", live: false };
  if (failed) return { color: "var(--crit)", label: "没有启动", live: false };
  if (!port || !served || port.port !== want) return starting;
  if (port.error) return { color: "var(--crit)", label: "没有启动", live: false, error: port.error };
  if (port.listening) return { color: "var(--good)", label: `监听中 ${HOST}:${port.port}`, live: true };
  return starting;
}

function Section({
  title,
  tag,
  desc,
  run,
  control,
  children,
}: {
  title: string;
  /** 标题旁的小标签，`title` 是鼠标停上去时的说明 */
  tag?: { label: string; title: string };
  desc: ReactNode;
  run: Run;
  control: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5 border-b border-line py-3.5" aria-label={title}>
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[13px] font-medium">{title}</span>
            {tag && (
              <span className="tag outline h-5 px-1.5 text-[11px]" title={tag.title}>
                {tag.label}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 text-xs text-fg2">
              <Dot color={run.color} size={7} />
              {run.label}
            </span>
          </div>
          <div className="mt-0.5 text-xs leading-relaxed text-fg3">{desc}</div>
        </div>
        <div className="flex shrink-0 items-center pt-0.5">{control}</div>
      </div>
      {run.error && <Problem>{run.error}</Problem>}
      {children}
    </section>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <span className="flex items-start gap-1.5 text-xs text-fg2">
      <IconWarn size={13} style={{ color: "var(--warn)", flex: "none", marginTop: 1 }} />
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}

/** 一行用「·」隔开的统计 */
function Facts({ items }: { items: ReactNode[] }) {
  return (
    <p className="num m-0 text-xs leading-relaxed text-fg3">
      {items.map((x, i) => (
        <span key={i}>
          {i > 0 && " · "}
          {x}
        </span>
      ))}
    </p>
  );
}

function N({ n }: { n: number }) {
  return <strong className="font-semibold text-fg2">{fmtInt(n)}</strong>;
}

function OtelFacts({ o, now }: { o: OtelStats; now: number }) {
  if (o.requests === 0 && o.rejected === 0) {
    return <p className="m-0 text-xs text-fg3">还没有收到上报。按下面的方法设置好，再重新打开 Claude Code</p>;
  }
  const items: ReactNode[] = [
    <>
      收到 <N n={o.requests} /> 次上报
    </>,
    <>
      认出 <N n={o.used} /> 次请求的用量
      {o.merged > 0 && (
        <span title="同一次请求日志里也有，以日志为准，不重复计算">（其中 {fmtInt(o.merged)} 次日志里已有）</span>
      )}
    </>,
  ];
  if (o.skipped > 0) {
    items.push(
      <span title="Gemini CLI、Codex 的遥测：已经在读它们的日志">
        忽略 <N n={o.skipped} /> 条
      </span>,
    );
  }
  if (o.rejected > 0) {
    items.push(
      <>
        拒收 <N n={o.rejected} /> 次
      </>,
    );
  }
  if (o.lastAt != null) items.push(<>最近 {fmtAgo(o.lastAt, now)}</>);
  return <Facts items={items} />;
}

function ProxyFacts({ p, now }: { p: ProxyStats; now: number }) {
  if (p.requests === 0) {
    return <p className="m-0 text-xs text-fg3">还没有转发过请求。把程序里的 API 地址换成下面的本机地址</p>;
  }
  const items: ReactNode[] = [
    <>
      转发 <N n={p.requests} /> 次
    </>,
    <>
      记下 <N n={p.recorded} /> 次
      {p.merged > 0 && (
        <span title="同一次请求日志里也有，以日志为准，不重复计算">（其中 {fmtInt(p.merged)} 次日志里已有）</span>
      )}
    </>,
  ];
  if (p.noUsage > 0) {
    items.push(
      <span title="回复里没有用量字段，比如列模型、查余额，或者流式请求没要用量">
        没有用量 <N n={p.noUsage} />
      </span>,
    );
  }
  if (p.skipped > 0) {
    items.push(
      <span title="Codex、Gemini CLI、OpenCode 等的请求：已经在读它们的日志，这里不再记">
        跳过 <N n={p.skipped} />
      </span>,
    );
  }
  if (p.failed > 0) {
    items.push(
      <>
        失败 <N n={p.failed} />
      </>,
    );
  }
  if (p.lastAt != null) items.push(<>最近 {fmtAgo(p.lastAt, now)}</>);
  return <Facts items={items} />;
}

/** 最近见过的服务名 / 客户端名，带认出的请求数 */
function SeenList({ label, list, now }: { label: string; list: Seen[]; now: number }) {
  if (list.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg3">
      <span className="mr-0.5">{label}</span>
      {list.map((x) => (
        <span
          key={x.name}
          className="tag solid h-[22px] gap-1.5 px-2 text-[11.5px]"
          title={`${x.name}：认出 ${fmtInt(x.used)} 次请求，最近一次 ${fmtAgo(x.lastAt, now)}`}
        >
          <span className="max-w-[200px] truncate">{x.name}</span>
          <span className="num text-fg3">{fmtInt(x.used)}</span>
        </span>
      ))}
    </div>
  );
}

// ── 展开的说明 ──

function Disclosure({
  label,
  open,
  onToggle,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        className="inline-flex w-fit items-center gap-1 text-xs font-medium text-accent underline-offset-2 hover:underline"
        aria-expanded={open}
        onClick={onToggle}
      >
        <IconChevron
          size={12}
          style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 0.15s" }}
        />
        {label}
      </button>
      {open && children}
    </div>
  );
}

function CopyButton({ text, label, className = "size-7" }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <button
      type="button"
      className={`tp-btn icon shrink-0 rounded-lg ${className}`}
      aria-label={label}
      title={copied ? "已复制" : label}
      onClick={() => void copyText(text).then(() => setCopied(true))}
    >
      {copied ? <IconCheck size={13} style={{ color: "var(--good)" }} /> : <IconCopy size={13} />}
    </button>
  );
}

function CodeBlock({ code, label }: { code: string; label: string }) {
  return (
    <div className="flex items-start gap-2 rounded-[10px] border border-line bg-bg py-2 pr-2 pl-3">
      <pre className="m-0 min-w-0 flex-1 overflow-x-auto py-0.5 font-mono text-[11.5px] leading-relaxed text-fg2">
        {code}
      </pre>
      <CopyButton text={code} label={label} />
    </div>
  );
}

function Notes({ items }: { items: ReactNode[] }) {
  return (
    <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-xs leading-relaxed text-fg3 marker:text-line2">
      {items.map((x, i) => (
        <li key={i}>{x}</li>
      ))}
    </ul>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[11.5px] text-fg2">{children}</code>;
}

// ── OpenTelemetry 接入 ──

const ENV_FORMS = [
  { value: "shell", label: "终端" },
  { value: "json", label: "settings.json" },
] as const satisfies readonly { value: string; label: string }[];

type EnvForm = (typeof ENV_FORMS)[number]["value"];

function otelEnv(port: number, form: EnvForm): string {
  const vars: [string, string][] = [
    ["CLAUDE_CODE_ENABLE_TELEMETRY", "1"],
    ["OTEL_LOGS_EXPORTER", "otlp"],
    ["OTEL_EXPORTER_OTLP_PROTOCOL", "http/json"],
    ["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", `http://${HOST}:${port}/v1/logs`],
  ];
  if (form === "shell") return vars.map(([k, v]) => `export ${k}=${v}`).join("\n");
  return JSON.stringify({ env: Object.fromEntries(vars) }, null, 2);
}

function OtelSetup({ port }: { port: number }) {
  const [form, setForm] = useState<EnvForm>("shell");
  return (
    <div className="flex flex-col gap-2.5 rounded-[10px] border border-line px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-fg2">
          {form === "shell" ? (
            <>
              在启动 Claude Code 的终端里执行，或者加到 <Code>~/.bashrc</Code>
            </>
          ) : (
            <>
              合并进 <Code>~/.claude/settings.json</Code> 的 <Code>env</Code>
            </>
          )}
        </span>
        <Seg small label="写法" value={form} options={ENV_FORMS} onChange={setForm} />
      </div>
      <CodeBlock code={otelEnv(port, form)} label="复制设置" />
      <Notes
        items={[
          "改完重新打开 Claude Code 才生效",
          "同一次请求日志里也有时以日志为准，不重复计算；日志里缺的请求由这里补上",
          <>
            提示词默认不会上报（别打开 <Code>OTEL_LOG_USER_PROMPTS</Code>）；即使收到，也只取用量字段
          </>,
          "只支持 OTLP/HTTP（JSON 或 protobuf），不支持 gRPC。其他程序按 GenAI 语义约定上报的用量记在「OpenTelemetry」名下，项目名取 service.name",
          "Gemini CLI、Codex 的遥测会忽略：已经在读它们的日志",
        ]}
      />
    </div>
  );
}

// ── 代理上游 ──

const ID_RE = /^[a-z0-9-]{1,32}$/;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** 和后端 Upstream::checked 一致的检查；返回问题，没问题返回 null */
function checkUpstream(id: string, url: string, taken: Set<string>): string | null {
  if (!ID_RE.test(id)) return "名称只能用小写字母、数字和 -，最多 32 个字符";
  if (id === "api") return "api 留给本地 API 了，换一个名称";
  if (taken.has(id)) return `已经有叫 ${id} 的上游了`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "地址不对，要像 https://api.example.com 这样";
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL_HOSTS.includes(u.hostname))) {
    return "要用 https；只有本机的服务可以用 http";
  }
  if (u.search || url.includes("?")) return "地址里不能带 ? 查询参数";
  if (u.username || u.password) return "地址里不能带账号密码";
  return null;
}

function Upstreams({
  s,
  presets,
  onChange,
}: {
  s: Settings;
  presets: UpstreamPreset[];
  onChange: (u: Upstream[]) => void;
}) {
  const base = `http://${HOST}:${s.httpPort}`;
  return (
    <div className="flex flex-col gap-2.5">
      <ul className="m-0 grid list-none grid-cols-[128px_auto_minmax(0,1fr)_auto] gap-x-3 rounded-[10px] border border-line p-0">
        {presets.map((u) => (
          <UpstreamRow key={u.id} name={u.name} u={u} base={base} />
        ))}
        {s.upstreams.map((u) => (
          <UpstreamRow
            key={u.id}
            name={u.id}
            u={u}
            base={base}
            onRemove={() => onChange(s.upstreams.filter((x) => x.id !== u.id))}
          />
        ))}
      </ul>
      <AddUpstream
        taken={new Set([...presets.map((p) => p.id), ...s.upstreams.map((u) => u.id)])}
        full={s.upstreams.length >= 32}
        onAdd={(u) => onChange([...s.upstreams, u])}
      />
      <p className="m-0 text-xs leading-relaxed text-fg3">
        把程序里原来的 API 地址开头换成上面的本机地址，后面的路径（比如 /v1）照抄。例如：
      </p>
      <CodeBlock
        code={`OPENAI_BASE_URL=${base}/openai/v1\nANTHROPIC_BASE_URL=${base}/anthropic`}
        label="复制示例"
      />
      <Notes
        items={[
          <>
            用量记在「API 代理」名下，项目名是客户端名。想区分不同脚本，在请求里加请求头{" "}
            <Code>X-TokenPulse-Client: 名字</Code>（转发前去掉）
          </>,
          "「补用量」：流式请求自动加上 stream_options.include_usage，不然这类接口的流式回复里没有用量",
          "Codex、Gemini CLI、OpenCode 的请求照常转发，但不再记一遍：已经在读它们的日志",
        ]}
      />
    </div>
  );
}

function UpstreamRow({ name, u, base, onRemove }: { name: string; u: Upstream; base: string; onRemove?: () => void }) {
  const local = `${base}/${u.id}`;
  return (
    <li className="col-span-4 grid grid-cols-subgrid items-center border-b border-line py-1.5 pr-1.5 pl-3 last:border-b-0">
      <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium">
        <span className="truncate" title={name}>
          {name}
        </span>
        {onRemove && <span className="tag outline h-[18px] shrink-0 px-1 text-[10.5px]">自定义</span>}
      </span>
      <span className="flex min-w-0 items-center gap-1">
        <code className="min-w-0 truncate font-mono text-[11.5px] text-fg">{local}</code>
        <CopyButton text={local} label={`复制 ${name} 的本机地址`} className="size-6" />
      </span>
      <span className="min-w-0 truncate text-[11.5px] text-fg3" title={`转发到 ${u.baseUrl}`}>
        → <span className="font-mono">{u.baseUrl}</span>
        {u.includeUsage && <span title="流式请求自动加上 stream_options.include_usage"> · 补用量</span>}
      </span>
      {onRemove ? (
        <button
          type="button"
          className="tp-btn ghost icon size-6 rounded-md"
          aria-label={`删除上游 ${name}`}
          title="删除"
          onClick={onRemove}
        >
          <IconTrash size={13} />
        </button>
      ) : (
        <span className="size-6" />
      )}
    </li>
  );
}

function AddUpstream({ taken, full, onAdd }: { taken: Set<string>; full: boolean; onAdd: (u: Upstream) => void }) {
  const [id, setId] = useState("");
  const [url, setUrl] = useState("");
  const [includeUsage, setIncludeUsage] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = () => {
    const cleanId = id.trim().toLowerCase();
    const cleanUrl = url.trim().replace(/\/+$/, "");
    const p = checkUpstream(cleanId, cleanUrl, taken);
    setProblem(p);
    if (p) return;
    onAdd({ id: cleanId, baseUrl: cleanUrl, includeUsage });
    setId("");
    setUrl("");
  };
  if (full) return <p className="m-0 text-xs text-fg3">自定义上游最多 32 个</p>;
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="tp-field w-[132px] font-mono text-[12px]"
          value={id}
          placeholder="名称，如 lab"
          aria-label="自定义上游名称"
          spellCheck={false}
          onChange={(e) => {
            setId(e.target.value);
            setProblem(null);
          }}
        />
        <input
          className="tp-field min-w-[220px] flex-1 font-mono text-[12px]"
          value={url}
          placeholder="转发到的地址 https://…"
          aria-label="自定义上游地址"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value);
            setProblem(null);
          }}
        />
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg2" title="OpenAI 兼容接口建议打开">
          <input
            type="checkbox"
            className="accent-[var(--accent)]"
            checked={includeUsage}
            onChange={(e) => setIncludeUsage(e.target.checked)}
          />
          补用量
        </label>
        <button type="submit" className="tp-btn sm" disabled={!id.trim() || !url.trim()}>
          <IconPlus size={13} />
          添加上游
        </button>
      </div>
      {problem && <Problem>{problem}</Problem>}
    </form>
  );
}

// ── 本地 API ──

const ENDPOINTS: [string, string][] = [
  ["/api/v1/summary", "今日用量、近 5 分钟速率、Claude 5 小时额度、预算进度"],
  ["/api/v1/quota", "Claude 5 小时窗口的完整估算"],
  ["/api/v1/live", "近 3 小时活跃的会话和最近的请求"],
  ["/api/v1/events?since=<毫秒>&limit=100", "某个时刻之后的请求，新的在前"],
  ["/api/v1/health", "版本和当前时间"],
];

function ApiHelp({ port }: { port: number }) {
  const base = `http://${HOST}:${port}`;
  return (
    <div className="flex flex-col gap-2.5">
      <CodeBlock code={`curl ${base}/api/v1/summary`} label="复制命令" />
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
        {ENDPOINTS.map(([path, what]) => (
          <div key={path} className="contents">
            <dt className="font-mono text-[11.5px] text-fg2">{path}</dt>
            <dd className="m-0 text-fg3">{what}</dd>
          </div>
        ))}
      </dl>
      <Notes
        items={["只接受 GET，金额都是美元。带 Origin 头的请求（网页里发的）一律拒绝", "仓库里的 gnome-extension 目录是顶栏扩展，读的就是 /api/v1/summary"]}
      />
    </div>
  );
}

// ── 端口 ──

/** 端口输入：失焦或回车时保存，不合理的值恢复原样 */
function PortInput({
  prefix,
  value,
  other,
  onCommit,
}: {
  prefix: string;
  value: number;
  other: number;
  onCommit: (v: number) => void;
}) {
  const shown = String(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const x = Number(text.trim());
    if (!Number.isInteger(x) || x < 1024 || x > 65535 || x === other) {
      setText(shown);
      return;
    }
    if (x !== value) onCommit(x);
  };
  return (
    <label className="tp-money">
      <span>{prefix}</span>
      <input
        inputMode="numeric"
        value={text}
        aria-label={`${prefix} 端口`}
        className="w-[72px]"
        onChange={(e) => setText(e.target.value.replace(/\D/g, "").slice(0, 5))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") setText(shown);
        }}
      />
    </label>
  );
}
