// 导出用量（M3）：分析页右上角的按钮和对话框。时间范围跟分析页一致，保存位置用系统的对话框选。

import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { IconCheck, IconDownload, IconFolder, IconX } from "../components/Icons";
import { ErrorNote, Seg } from "../components/ui";
import { api, host } from "../lib/api";
import { fmtBytes, fmtInt } from "../lib/format";
import type { ExportDone, ExportFormat, ExportKind } from "../lib/types";
import { rangeSince, type Range } from "../stores/ui";

const KINDS: readonly { value: ExportKind; label: string; desc: string }[] = [
  { value: "daily", label: "按天汇总", desc: "每天 × agent × 模型一行，适合做报表" },
  { value: "sessions", label: "按会话", desc: "每个会话一行：起止时间、请求数、token、费用" },
  { value: "requests", label: "每次请求", desc: "明细，每次模型请求一行" },
];

const FORMATS = [
  { value: "csv", label: "CSV" },
  { value: "json", label: "JSON" },
] as const satisfies readonly { value: ExportFormat; label: string }[];

export function ExportButton({ range, rangeLabel }: { range: Range; rangeLabel: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="tp-btn sm ml-auto" onClick={() => setOpen(true)}>
        <IconDownload size={15} />
        导出
      </button>
      {open && <ExportDialog range={range} rangeLabel={rangeLabel} onClose={() => setOpen(false)} />}
    </>
  );
}

function ExportDialog({ range, rangeLabel, onClose }: { range: Range; rangeLabel: string; onClose: () => void }) {
  const [kind, setKind] = useState<ExportKind>("daily");
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ExportDone | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [revealError, setRevealError] = useState<unknown>(null);
  const first = useRef<HTMLButtonElement>(null);

  // 打开时焦点放到对话框里；Esc 关闭（导出中不关：保存对话框还开着）
  useEffect(() => {
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      // 起点和分析页的查询算法一样（本地零点）
      const res = await api.exportUsage(kind, format, rangeSince(range, Date.now()));
      if (res) setDone(res);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const reveal = async () => {
    setRevealError(null);
    try {
      await api.revealExport();
    } catch (e) {
      setRevealError(e);
    }
  };

  return (
    <div
      className="fixed inset-0 z-30 flex items-start justify-center px-4 pt-24 pb-4"
      style={{ background: "var(--scrim)" }}
      onMouseDown={() => !busy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-title"
        className="fade-in flex w-full max-w-[460px] flex-col gap-4 rounded-2xl border border-line2 bg-panel px-5 pt-[18px] pb-5"
        style={{ boxShadow: "var(--pop)" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 id="export-title" className="m-0 text-[15px] font-semibold">
              导出用量
            </h3>
            <p className="mt-1 mb-0 text-xs text-fg3">时间范围：{rangeLabel}（和分析页一致）</p>
          </div>
          <button type="button" className="tp-btn ghost icon -mt-1 -mr-1.5 size-8" aria-label="关闭" disabled={busy} onClick={onClose}>
            <IconX size={16} />
          </button>
        </div>

        {done ? (
          <Done done={done} onReveal={() => void reveal()} revealError={revealError} onClose={onClose} />
        ) : (
          <>
            <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
              <legend className="mb-1.5 p-0 text-xs font-medium text-fg2">内容</legend>
              {KINDS.map((k) => (
                <label
                  key={k.value}
                  className={clsx(
                    "flex cursor-pointer items-start gap-2.5 rounded-[10px] border px-3 py-2.5",
                    kind === k.value ? "border-accent bg-wash" : "border-line hover:border-line2",
                  )}
                >
                  <input
                    type="radio"
                    name="export-kind"
                    className="mt-[3px] accent-[var(--accent)]"
                    checked={kind === k.value}
                    onChange={() => setKind(k.value)}
                  />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium">{k.label}</span>
                    <span className="mt-0.5 block text-xs text-fg3">{k.desc}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-fg2">格式</span>
              <Seg label="导出格式" value={format} options={FORMATS} onChange={setFormat} small />
              <span className="text-xs text-fg3">{format === "csv" ? "Excel、WPS 可直接打开" : "对象数组，方便程序读取"}</span>
            </div>
            <p className="m-0 text-xs leading-relaxed text-fg3">
              只包含用量数字和时间、会话 ID、项目路径、模型，不含会话标题和对话内容。费用列是美元（cost_usd），货币选了人民币时另有一列
              cost_cny。
            </p>
            {error != null && <ErrorNote error={error} prefix="导出失败" />}
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="tp-btn" disabled={busy} onClick={onClose}>
                取消
              </button>
              <button ref={first} type="button" className="tp-btn primary" disabled={busy} onClick={() => void run()}>
                <IconDownload size={15} />
                {busy ? "导出中…" : "选择保存位置…"}
              </button>
            </div>
            {!host && <p className="m-0 -mt-1 text-right text-[11px] text-fg3">预览页面里只是模拟，不会真的保存文件</p>}
            {host?.platform === "web" && (
              <p className="m-0 -mt-1 text-right text-[11px] text-fg3">网页调试模式下不能导出文件，请在桌面版里操作</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Done({
  done,
  onReveal,
  revealError,
  onClose,
}: {
  done: ExportDone;
  onReveal: () => void;
  revealError: unknown;
  onClose: () => void;
}) {
  return (
    <>
      <div className="flex items-start gap-2.5 rounded-[10px] border border-line bg-bg px-3 py-3">
        <IconCheck size={16} style={{ color: "var(--good)", flex: "none", marginTop: 1 }} />
        <div className="min-w-0">
          <p className="m-0 text-[13px] font-medium">
            已导出 {fmtInt(done.rows)} 行 · {fmtBytes(done.bytes)}
          </p>
          <code className="mt-1 block font-mono text-[11.5px] leading-relaxed break-all text-fg2">{done.path}</code>
        </div>
      </div>
      {revealError != null && <ErrorNote error={revealError} prefix="打不开文件夹" />}
      <div className="flex justify-end gap-2">
        <button type="button" className="tp-btn" onClick={onReveal}>
          <IconFolder size={15} />
          在文件夹中显示
        </button>
        <button type="button" className="tp-btn primary" onClick={onClose}>
          完成
        </button>
      </div>
    </>
  );
}
