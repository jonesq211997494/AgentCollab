// 首次启动的导入界面、没有数据时的引导、增量导入时的提示条。

import { useEffect, useState, type ReactNode } from "react";
import { fmtBytes, fmtInt, fmtPct } from "../lib/format";
import type { AppStatus } from "../lib/types";
import { IconLock, IconWarn } from "./Icons";
import { Logo } from "./Sidebar";

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="fade-in flex min-h-full items-center justify-center p-8">
      <div className="card flex w-full max-w-[560px] flex-col gap-5 p-8">{children}</div>
    </div>
  );
}

function Privacy({ dbPath }: { dbPath: string }) {
  return (
    <div className="flex items-start gap-2 rounded-[10px] border border-line bg-bg px-3 py-2.5 text-xs leading-relaxed text-fg3">
      <IconLock className="mt-0.5 shrink-0" />
      <span>
        只读取用量字段（token 数、模型、时间、项目目录），不读对话内容；数据只存在本机
        <code className="ml-1 break-all font-mono text-[11px] text-fg2">{dbPath}</code>
      </span>
    </div>
  );
}

/** 首次导入：数据库还是空的 */
export function ImportScreen({ st }: { st: AppStatus }) {
  const done = st.phase === "ready";
  const p = done ? null : st.progress;
  const pct = done ? 1 : p && p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : 0;
  const label = done
    ? `导入完成：${fmtInt(st.imported?.files ?? 0)} 个文件，${fmtInt(st.imported?.newEvents ?? 0)} 次请求`
    : p
      ? `已读 ${fmtInt(p.filesDone)} / ${fmtInt(p.filesTotal)} 个文件`
      : "正在查找日志文件…";
  return (
    <Shell>
      <div className="flex items-center gap-3">
        <Logo size={40} />
        <div>
          <h1 className="m-0 text-lg font-semibold">正在导入历史用量</h1>
          <p className="m-0 text-[13px] text-fg3">首次启动要把本机的日志读一遍，之后只读新增的内容</p>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between text-[13px]">
          <span className="text-fg2">{label}</span>
          <span className="num text-xl font-semibold">{p || done ? fmtPct(pct, 0) : ""}</span>
        </div>
        <span
          className="bar-track"
          style={{ height: 8 }}
          role="progressbar"
          aria-label="导入进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={p || done ? Math.round(pct * 100) : undefined}
        >
          <span
            className={p || done ? "bar-fill" : "bar-fill skeleton"}
            style={{
              width: p || done ? `${pct * 100}%` : "100%",
              background: p || done ? "var(--accent)" : undefined,
              transition: "width .2s linear",
            }}
          />
        </span>
        {p && (
          <span className="num text-xs text-fg3">
            {fmtBytes(p.bytesDone)} / {fmtBytes(p.bytesTotal)}
          </span>
        )}
      </div>
      {st.roots.length > 0 && (
        <div className="text-xs text-fg3">
          日志目录：
          {st.roots.map((r) => (
            <code key={r} className="ml-1 font-mono text-[11px] text-fg2">
              {r}
            </code>
          ))}
        </div>
      )}
      <Privacy dbPath={st.dbPath} />
    </Shell>
  );
}

/** 导入完了但没有任何数据 */
export function EmptyScreen({ st }: { st: AppStatus }) {
  const noRoots = st.roots.length === 0;
  return (
    <Shell>
      <div className="flex items-center gap-3">
        <Logo size={40} />
        <div>
          <h1 className="m-0 text-lg font-semibold">{noRoots ? "没有找到 Claude Code 的日志目录" : "还没有用量记录"}</h1>
          <p className="m-0 text-[13px] text-fg3">
            {noRoots ? "默认读取 ~/.claude/projects" : "开始使用 Claude Code 后，这里会实时显示 token 用量"}
          </p>
        </div>
      </div>
      {st.phase === "error" && st.error && (
        <div className="flex items-start gap-2 rounded-[10px] border border-line px-3 py-2.5 text-[13px]">
          <IconWarn size={16} style={{ color: "var(--serious)", flex: "none", marginTop: 2 }} />
          <span className="text-fg2">采集出错：{st.error}</span>
        </div>
      )}
      {noRoots ? (
        <div className="flex flex-col gap-2 text-[13px] leading-relaxed text-fg2">
          <p className="m-0">如果 Claude Code 的配置目录不在默认位置，可以在启动 AgentCollab 时用环境变量指定日志目录（多个目录之间 Linux、macOS 用 : 隔开，Windows 用 ; 隔开）：</p>
          <code className="rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs text-fg">
            AGENT_COLLAB_MONITOR_ROOTS=/path/to/.claude/projects
          </code>
          <p className="m-0 text-fg3">也可以先安装并使用一次 Claude Code，再重新启动 AgentCollab。</p>
        </div>
      ) : (
        <div className="text-[13px] text-fg2">
          正在监听：
          {st.roots.map((r) => (
            <code key={r} className="ml-1 font-mono text-xs text-fg">
              {r}
            </code>
          ))}
        </div>
      )}
      <Privacy dbPath={st.dbPath} />
    </Shell>
  );
}

/** 已有数据时的增量导入（补齐上次关闭后的内容）：超过 0.6 秒才显示，避免一闪而过 */
export function ImportBanner({ st }: { st: AppStatus }) {
  const importing = st.phase === "importing" || st.phase === "starting";
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!importing) {
      setShow(false);
      return;
    }
    const id = setTimeout(() => setShow(true), 600);
    return () => clearTimeout(id);
  }, [importing]);
  if (st.phase === "error") {
    return (
      <div className="card flex items-start gap-2.5 px-4 py-3 text-[13px]">
        <IconWarn size={16} style={{ color: "var(--serious)", flex: "none", marginTop: 2 }} />
        <span>
          <strong className="font-semibold">采集已停止，</strong>
          <span className="text-fg2">下面是停止前的数据。原因：{st.error}</span>
        </span>
      </div>
    );
  }
  if (!importing || !show) return null;
  const p = st.progress;
  const pct = p && p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : 0;
  return (
    <div className="card fade-in flex items-center gap-4 px-4 py-3 text-[13px]">
      <span className="shrink-0 text-fg2">正在补齐上次关闭后写入的记录</span>
      <span className="bar-track flex-1" style={{ height: 6 }}>
        <span className="bar-fill" style={{ width: `${pct * 100}%`, background: "var(--accent)" }} />
      </span>
      <span className="num w-10 shrink-0 text-right font-medium">{fmtPct(pct, 0)}</span>
    </div>
  );
}
