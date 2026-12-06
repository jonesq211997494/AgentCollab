// 数据源与设置：各 agent 的日志在哪、读了多少；数据库信息；显示、后台运行、启动、通知等偏好。

import { useEffect, useState, type ReactNode } from "react";
import { IconCheck, IconCopy, IconDatabase, IconFolder, IconLock, IconWarn } from "../components/Icons";
import { PageHeader } from "../components/PageHeader";
import { Card, Dot, ErrorNote, Seg, SettingRow, Skeleton, Switch } from "../components/ui";
import { agentMeta } from "../lib/agents";
import { host } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { fmtAgo, fmtBytes, fmtInt, fmtWhen } from "../lib/format";
import {
  useAutostart,
  useHostInfo,
  useNow,
  useSaveSettings,
  useSetAutostart,
  useSetCloseToTray,
  useSettings,
  useSources,
  useStatus,
} from "../lib/hooks";
import type { AgentSource, DbInfo, Settings } from "../lib/types";
import { useUi, type Theme } from "../stores/ui";
import { LocalServiceCard } from "./LocalService";
import { ModelPricesCard } from "./ModelPrices";

export function SourcesPage() {
  const now = useNow(30_000);
  const sources = useSources();
  const settings = useSettings();
  const agents = sources.data?.agents;
  const found = agents?.filter((a) => a.roots.length > 0).length ?? 0;
  return (
    <>
      <PageHeader
        title="数据源与设置"
        sub={agents ? `找到 ${found} / ${agents.length} 种 agent 的日志 · 只读用量，不读对话内容` : "加载中"}
      />
      {sources.error && <ErrorNote error={sources.error} />}
      {agents ? <AgentList agents={agents} now={now} /> : <Skeleton className="h-[300px] rounded-[14px]" />}
      <ModelPricesCard />
      {settings.data ? <LocalServiceCard s={settings.data} /> : <Skeleton className="h-[260px] rounded-[14px]" />}
      <div className="flex flex-wrap items-start gap-4">
        {settings.error && <ErrorNote error={settings.error} />}
        {settings.data ? (
          <Preferences s={settings.data} />
        ) : (
          <Skeleton className="h-[420px] min-w-0 flex-[1_1_440px] rounded-[14px]" />
        )}
        {sources.data ? (
          <DbCard db={sources.data.db} now={now} />
        ) : (
          <Skeleton className="h-[420px] min-w-0 flex-[1_1_340px] rounded-[14px]" />
        )}
      </div>
    </>
  );
}

// ── 日志来源 ──

function AgentList({ agents, now }: { agents: AgentSource[]; now: number }) {
  return (
    <Card className="flex flex-col px-5 pt-[18px] pb-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="m-0 text-sm font-semibold">日志来源</h3>
        <span className="inline-flex items-center gap-1.5 text-xs text-fg3">
          <IconLock size={12} />
          只读取 token 数、模型、时间和项目路径，数据只存在本机
        </span>
      </div>
      <ul className="m-0 mt-1.5 list-none p-0">
        {agents.map((a) => (
          <AgentRow key={a.id} a={a} now={now} />
        ))}
      </ul>
      {agents.some((a) => !a.verified) && (
        <p className="m-0 border-t border-line py-3 text-xs leading-relaxed text-fg3">
          「未核对」的格式是按各 agent 公开的源码实现的，还没有用真实日志核对过，数字可能有出入。
          新装的 agent 不用重启 AgentCollab，十秒左右会自动发现。
        </p>
      )}
    </Card>
  );
}

function AgentRow({ a, now }: { a: AgentSource; now: number }) {
  const found = a.roots.length > 0;
  const paths = found ? a.roots : a.candidates;
  return (
    <li className="flex flex-col gap-1.5 border-b border-line py-3.5 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="inline-flex min-w-0 items-center gap-2 text-[13px] font-medium">
          <Dot color={agentMeta(a.id).color} />
          {a.name}
          {a.verified ? (
            <span className="tag solid h-5 px-1.5 text-[11px]" title="日志格式已经用真实日志核对过">
              已核对
            </span>
          ) : (
            <span className="tag outline h-5 px-1.5 text-[11px]" title="按公开源码实现，还没有用真实日志核对过，数字可能有出入">
              未核对
            </span>
          )}
        </span>
        <SourceState a={a} />
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <span className="flex min-w-0 flex-[1_1_260px] items-start gap-1.5 text-xs text-fg3">
          <IconFolder size={13} style={{ flex: "none", marginTop: 1 }} />
          <span className="min-w-0">
            {!found && "找过 "}
            {paths.map((p, i) => (
              <span key={p}>
                {i > 0 && <span className="text-fg3">、</span>}
                <code className={`break-all font-mono text-[11.5px] ${found ? "text-fg2" : ""}`}>{p}</code>
              </span>
            ))}
            {paths.length === 0 && "（没有候选目录）"}
          </span>
        </span>
        {found && (
          <span className="num shrink-0 text-xs text-fg3">
            <strong className="font-semibold text-fg2">{fmtInt(a.files)}</strong> 个文件 ·{" "}
            <strong className="font-semibold text-fg2">{fmtInt(a.events)}</strong> 次请求
            {a.lastTs != null && <> · 最近一次 {fmtAgo(a.lastTs, now)}</>}
          </span>
        )}
      </div>
      {a.note && (
        <span className="flex items-start gap-1.5 text-xs text-fg3">
          <IconWarn size={13} style={{ color: "var(--warn)", flex: "none", marginTop: 1 }} />
          {a.note}
        </span>
      )}
    </li>
  );
}

/** 状态：读取中 / 找到目录但还没有记录 / 没找到。颜色总配文字 */
function SourceState({ a }: { a: AgentSource }) {
  let color: string;
  let label: string;
  if (a.roots.length === 0) {
    color = "var(--line2)";
    label = "没有找到日志";
  } else if (a.events === 0) {
    color = "var(--text3)";
    label = "已找到目录，暂无记录";
  } else {
    color = "var(--good)";
    label = "正在读取";
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-fg2">
      <Dot color={color} size={7} />
      {label}
    </span>
  );
}

// ── 偏好 ──

const CURRENCY_OPTIONS = [
  { value: "USD", label: "美元 $" },
  { value: "CNY", label: "人民币 ¥" },
] as const satisfies readonly { value: Settings["currency"]; label: string }[];

const THEME_OPTIONS = [
  { value: "dark", label: "深色" },
  { value: "light", label: "浅色" },
  { value: "system", label: "跟随系统" },
] as const satisfies readonly { value: Theme; label: string }[];

function Preferences({ s }: { s: Settings }) {
  const save = useSaveSettings();
  const set = (patch: Partial<Settings>) => save.mutate({ ...s, ...patch });
  const theme = useUi((st) => st.theme);
  const setTheme = useUi((st) => st.setTheme);
  const setPage = useUi((st) => st.setPage);
  return (
    <Card className="flex min-w-0 flex-[1_1_440px] flex-col px-5 pt-[18px] pb-2">
      <h3 className="m-0 text-sm font-semibold">偏好设置</h3>
      <p className="mt-0.5 text-xs text-fg3">修改后立即生效</p>
      <div className="mt-1">
        <SettingRow label="货币" desc="价格表按美元计；选人民币时按下面的汇率换算">
          <Seg small label="货币" value={s.currency} options={CURRENCY_OPTIONS} onChange={(v) => set({ currency: v })} />
        </SettingRow>
        {s.currency === "CNY" && (
          <SettingRow label="汇率" desc="1 美元折合多少人民币">
            <RateInput value={s.cnyRate} onCommit={(v) => set({ cnyRate: v })} />
          </SettingRow>
        )}
        <SettingRow
          label="主题"
          desc={host ? "和 AgentCollab 的主题是同一个设置，整个程序一起换。跟随系统：随系统的深浅色自动切换" : "跟随系统：随系统的深浅色设置自动切换"}
        >
          <Seg small label="主题" value={theme} options={THEME_OPTIONS} onChange={setTheme} />
        </SettingRow>
        <BackgroundRow />
        <FloatRow s={s} onChange={(v) => set({ floatEnabled: v })} />
        <AutostartRow />
        <SettingRow
          label="系统通知"
          desc={
            <>
              额度和预算提醒发系统通知；关掉后只在窗口里提示。提醒规则在{" "}
              <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => setPage("quota")}>
                额度与提醒
              </button>{" "}
              页设置
            </>
          }
        >
          <Switch checked={s.notify} onChange={(v) => set({ notify: v })} label="系统通知" />
        </SettingRow>
      </div>
      {save.error && (
        <div className="pb-3">
          <ErrorNote error={save.error} prefix="保存失败" />
        </div>
      )}
    </Card>
  );
}

/**
 * 关闭窗口后留在托盘里继续运行。这是 AgentCollab 整个程序的设置（协作和用量监控共用一个窗口），
 * 托盘菜单里有今日用量、额度、悬浮窗开关和退出。
 */
function BackgroundRow() {
  const info = useHostInfo();
  const setOn = useSetCloseToTray();
  const web = info.data?.platform === "web";
  let desc = "关闭窗口后留在托盘里：用量采集、提醒、悬浮窗和正在进行的协作都继续，从托盘菜单退出。部分 Linux 桌面要装 AppIndicator 扩展才显示托盘图标";
  if (info.error) desc = "读取后台运行设置失败";
  else if (web) desc = "关闭窗口后留在托盘里继续运行（网页调试模式下没有托盘，请在桌面版里设置）";
  return (
    <>
      <SettingRow label="后台运行" desc={desc}>
        <Switch
          checked={info.data?.closeToTray ?? false}
          disabled={info.data == null || web || setOn.isPending}
          onChange={(v) => setOn.mutate(v)}
          label="后台运行"
        />
      </SettingRow>
      {setOn.error && (
        <div className="pb-3">
          <ErrorNote error={setOn.error} prefix="设置失败" />
        </div>
      )}
    </>
  );
}

/** 悬浮窗：原生小窗，不在网页里，所以单独预览这个页面时看不到 */
function FloatRow({ s, onChange }: { s: Settings; onChange: (v: boolean) => void }) {
  const error = useStatus().data?.floatError;
  const cmd = useHostInfo().data?.toggleFloatCommand;
  return (
    <SettingRow
      label="悬浮窗"
      desc={
        <>
          屏幕角落的小窗：今日费用、Claude 5 小时额度和速率，单击展开看预算。拖动移动，右键调不透明度。
          {cmd && "把下面的命令设成系统快捷键，就能随时开关悬浮窗："}
          {!host && "（预览页面里看不到）"}
          {cmd && <CommandLine text={cmd} />}
          {error && (
            <span className="mt-1 flex items-start gap-1.5 text-fg2">
              <IconWarn size={13} style={{ color: "var(--warn)", flex: "none", marginTop: 1 }} />
              {error}
            </span>
          )}
        </>
      }
    >
      <Switch checked={s.floatEnabled} onChange={onChange} label="悬浮窗" />
    </SettingRow>
  );
}

/** 一行可以复制的命令 */
function CommandLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <span className="mt-1.5 flex items-start gap-2 rounded-[10px] border border-line bg-bg py-1.5 pr-1.5 pl-2.5">
      <code className="min-w-0 flex-1 font-mono text-[11px] leading-relaxed break-all text-fg2">{text}</code>
      <button
        type="button"
        className="tp-btn icon size-6 shrink-0 rounded-md"
        onClick={() => void copy()}
        aria-label="复制命令"
        title="复制命令"
      >
        {copied ? <IconCheck size={13} style={{ color: "var(--good)" }} /> : <IconCopy size={13} />}
      </button>
    </span>
  );
}

function AutostartRow() {
  const auto = useAutostart();
  const setAuto = useSetAutostart();
  const web = host?.platform === "web";
  let desc = "登录系统后自动在后台启动 AgentCollab（托盘图标），不弹出窗口";
  if (auto.error) desc = "读取开机自启状态失败";
  else if (web) desc = `${desc}（网页调试模式下不能设置）`;
  else if (!host) desc = `${desc}（预览页面里只是模拟）`;
  return (
    <>
      <SettingRow label="开机自启" desc={desc}>
        <Switch
          checked={auto.data ?? false}
          disabled={auto.data == null || web || setAuto.isPending}
          onChange={(v) => setAuto.mutate(v)}
          label="开机自启"
        />
      </SettingRow>
      {setAuto.error && (
        <div className="pb-3">
          <ErrorNote error={setAuto.error} prefix="设置失败" />
        </div>
      )}
    </>
  );
}

/** 汇率输入：失焦或回车时保存，不合理的值恢复原样 */
function RateInput({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const shown = String(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const x = Number(text.trim());
    if (!Number.isFinite(x) || x <= 0 || x >= 100) {
      setText(shown);
      return;
    }
    const r = Math.round(x * 10_000) / 10_000;
    if (r !== value) onCommit(r);
    else setText(shown);
  };
  return (
    <label className="tp-money">
      <span>$1 = ¥</span>
      <input
        inputMode="decimal"
        value={text}
        aria-label="汇率"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") setText(shown);
        }}
      />
    </label>
  );
}

// ── 数据库 ──

function DbCard({ db, now }: { db: DbInfo; now: number }) {
  const { data: st } = useStatus();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyText(db.path);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <Card className="flex min-w-0 flex-[1_1_340px] flex-col gap-3 px-5 py-[18px]">
      <div className="flex items-center gap-2">
        <IconDatabase size={15} style={{ color: "var(--text3)" }} />
        <h3 className="m-0 text-sm font-semibold">本机数据库</h3>
      </div>
      <div className="flex items-start gap-2 rounded-[10px] border border-line bg-bg px-3 py-2.5">
        <code className="min-w-0 flex-1 font-mono text-[11.5px] leading-relaxed break-all text-fg2">{db.path}</code>
        <button type="button" className="tp-btn icon -my-1 size-7 shrink-0 rounded-lg" onClick={copy} aria-label="复制路径" title="复制路径">
          {copied ? <IconCheck size={14} style={{ color: "var(--good)" }} /> : <IconCopy size={14} />}
        </button>
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-3">
        <Fact label="占用空间" value={fmtBytes(db.sizeBytes)} />
        <Fact label="请求" value={fmtInt(db.events)} />
        <Fact label="会话" value={fmtInt(db.sessions)} />
        <Fact label="额度记录" value={fmtInt(db.quotaEvents)} />
        <Fact label="最早的请求" value={db.firstTs != null ? fmtWhen(db.firstTs, now) : "—"} />
        <Fact label="最近的请求" value={db.lastTs != null ? fmtWhen(db.lastTs, now) : "—"} />
        <Fact label="价格表" value={db.pricingVersion} />
        <Fact label="结构版本" value={db.schemaVersion || "—"} />
      </dl>
      <p className="m-0 border-t border-line pt-3 text-xs leading-relaxed text-fg3">
        统计只保存在这个文件里，不上传。agent 清理旧日志（Claude Code 默认保留 30 天）不影响已经导入的记录；
        删掉这个文件则会清空统计，下次启动时按现存的日志重新导入。
        {st && <span className="mt-1.5 block">用量监控核心：TokenPulse v{st.version}</span>}
      </p>
    </Card>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg3">{label}</dt>
      <dd className="num m-0 mt-0.5 truncate text-[13px] font-medium">{value}</dd>
    </div>
  );
}
