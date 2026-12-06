// 界面内的提醒浮层：后端推来新提醒时显示在右下角，点一下跳到额度页。系统通知由后端另外发。

import { useEffect } from "react";
import type { Alert } from "../lib/types";
import { useUi } from "../stores/ui";
import { IconX } from "./Icons";
import { LevelIcon } from "./ui";

const SHOW_MS = 12_000;

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-5 bottom-5 z-40 flex w-[340px] max-w-[calc(100vw-40px)] flex-col gap-2.5"
    >
      {toasts.map((t) => (
        <Toast key={t.id} a={t} />
      ))}
    </div>
  );
}

function Toast({ a }: { a: Alert }) {
  const dismiss = useUi((s) => s.dismissToast);
  const setPage = useUi((s) => s.setPage);
  useEffect(() => {
    const id = setTimeout(() => dismiss(a.id), SHOW_MS);
    return () => clearTimeout(id);
  }, [a.id, dismiss]);
  return (
    <div
      role="status"
      className="fade-in pointer-events-auto flex items-start gap-3 rounded-xl border border-line2 bg-panel py-3 pr-2 pl-3.5"
      style={{ boxShadow: "var(--pop)" }}
    >
      <LevelIcon level={a.level} size={16} />
      <button
        type="button"
        className="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-fg"
        onClick={() => {
          setPage("quota");
          dismiss(a.id);
        }}
        title="查看额度与提醒"
      >
        <span className="block text-[13px] font-semibold">{a.title}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-fg2">{a.body}</span>
      </button>
      <button type="button" className="tp-btn ghost icon sm shrink-0" style={{ width: 28, height: 28 }} aria-label="关闭提醒" onClick={() => dismiss(a.id)}>
        <IconX />
      </button>
    </div>
  );
}
