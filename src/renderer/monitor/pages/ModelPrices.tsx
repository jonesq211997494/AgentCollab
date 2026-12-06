// 模型价格（数据源与设置页）：用到的模型和单价，缺价的模型排在前面；可以填手动价格，代替内置价格或补上缺的。
// 改完后端会把已入库的请求按新价格重算，算完推一次全量刷新。

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { IconEdit, IconPlus, IconTrash, IconWarn } from "../components/Icons";
import { Card, Empty, ErrorNote, Skeleton } from "../components/ui";
import { fmtAgo, fmtInt } from "../lib/format";
import { useDeletePriceOverride, useModelPrices, useNow, useSavePriceOverride } from "../lib/hooks";
import type { ModelPriceRow, PriceDto, PriceOverride } from "../lib/types";
import { useUi } from "../stores/ui";

const CARD_ID = "model-prices";
/** 收起时显示几行（缺价的、手动的不算在内，总是显示） */
const FOLDED_ROWS = 8;
/** 同后端 PriceOverride::checked */
const PRICE_MAX = 10_000;

const FIELDS = [
  { key: "input", label: "输入", short: "输入" },
  { key: "output", label: "输出", short: "输出" },
  { key: "cacheRead", label: "缓存读", short: "缓存读" },
  { key: "cacheWrite5m", label: "缓存写（5 分钟）", short: "缓存写 5m" },
  { key: "cacheWrite1h", label: "缓存写（1 小时）", short: "缓存写 1h" },
] as const satisfies readonly { key: keyof PriceDto; label: string; short: string }[];

type FieldKey = (typeof FIELDS)[number]["key"];
/** 缓存写的两列在窄卡片里收起来，编辑时照样能填 */
const WIDE_ONLY: ReadonlySet<FieldKey> = new Set(["cacheWrite5m", "cacheWrite1h"]);

/** 单价：最多 4 位小数，不用千分位 */
function fmtRate(x: number): string {
  return x.toLocaleString("en-US", { maximumFractionDigits: 4, useGrouping: false });
}

/** 正在编辑哪一行：已有的模型，或者新加的（model 为空） */
type Editing = { model: string | null };

export function ModelPricesCard() {
  const q = useModelPrices();
  const now = useNow(60_000);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [all, setAll] = useState(false);
  const focus = useUi((s) => s.pricesFocus);
  // 从"缺价未计入"跳过来：滚到眼前
  useEffect(() => {
    if (!focus || !q.data) return;
    document.getElementById(CARD_ID)?.scrollIntoView({ block: "start", behavior: "smooth" });
    useUi.setState({ pricesFocus: false });
  }, [focus, q.data]);

  if (!q.data) {
    return (
      <>
        {q.error && <ErrorNote error={q.error} prefix="读取模型价格失败" />}
        <Skeleton className="h-[260px] rounded-[14px]" />
      </>
    );
  }
  const { rows, repricing, label, source } = q.data;
  const missing = rows.filter((r) => r.origin === "missing" && r.requests > 0);
  const unpriced = rows.reduce((a, r) => a + r.unpriced, 0);
  // 收起时：缺价的、手动的、正在编辑的总是显示，内置的按请求数补到 FOLDED_ROWS 行
  const pinned = (r: ModelPriceRow) => r.origin !== "builtin" || r.unpriced > 0 || r.model === editing?.model;
  let room = FOLDED_ROWS - rows.filter(pinned).length;
  const short = rows.filter((r) => pinned(r) || room-- > 0);
  const foldable = short.length < rows.length;
  const shown = all ? rows : short;
  const manual = rows.filter((r) => r.origin === "manual").length;

  return (
    <Card id={CARD_ID} className="flex scroll-mt-4 flex-col px-5 pt-[18px] pb-1.5" aria-label="模型价格">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="m-0 text-sm font-semibold">模型价格</h3>
        <span className="text-xs text-fg3" title={source}>
          价格表 {label}
        </span>
      </div>
      <p className="m-0 mt-0.5 text-xs leading-relaxed text-fg3">
        费用按价格表折算。表里没有的模型算不出费用；走第三方渠道、或者价格变了，可以填手动价格。改完已入库的请求会按新价格重算
      </p>

      <div className="flex flex-col gap-2 pt-2.5 empty:hidden">
        {q.error && <ErrorNote error={q.error} prefix="刷新失败" />}
        {repricing ? (
          <Note>
            <span className="live-dot inline-block size-[7px] rounded-full" style={{ background: "var(--accent)" }} />
            正在按新价格重算已入库的请求，算完各页的费用会一起更新
          </Note>
        ) : (
          missing.length > 0 && (
            <Note warn>
              {missing.length} 个模型不在价格表里，{fmtInt(unpriced)} 次请求的费用没算进去。填上价格后会补算
            </Note>
          )
        )}
      </div>

      {rows.length === 0 && !editing ? (
        <Empty className="py-6">还没有请求，也没有手动价格。</Empty>
      ) : (
        <div className="@container -mx-1 mt-2 overflow-x-auto px-1">
          <table className="w-full border-collapse text-[12.5px]">
            <thead>
              <tr className="border-b border-line text-left text-[11.5px] text-fg3">
                <th className="py-2 pr-3 font-normal">模型</th>
                <th className="py-2 pr-3 text-right font-normal">请求</th>
                <th className="py-2 pr-3 font-normal">价格</th>
                {FIELDS.map((f) => (
                  <th key={f.key} className={`py-2 pr-3 text-right font-normal whitespace-nowrap ${WIDE_ONLY.has(f.key) ? "@max-3xl:hidden" : ""}`}>
                    {f.short}
                  </th>
                ))}
                <th className="py-2 font-normal">
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <PriceRow
                  key={r.model}
                  r={r}
                  now={now}
                  editing={editing?.model === r.model}
                  onEdit={() => setEditing({ model: r.model })}
                  onDone={() => setEditing(null)}
                />
              ))}
              {editing && editing.model == null && (
                <tr>
                  <td colSpan={FIELDS.length + 4} className="py-1">
                    <PriceForm row={null} taken={new Set(rows.map((r) => r.model))} onDone={() => setEditing(null)} />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line py-3">
        <span className="text-xs leading-relaxed text-fg3">
          单位：美元 / 百万 token；分档计价的显示最低一档。{manual > 0 && `有 ${manual} 项手动价格。`}
          {foldable && !all && (
            <button type="button" className="ml-1 text-accent underline-offset-2 hover:underline" onClick={() => setAll(true)}>
              显示全部 {rows.length} 个模型
            </button>
          )}
          {foldable && all && (
            <button type="button" className="ml-1 text-accent underline-offset-2 hover:underline" onClick={() => setAll(false)}>
              收起
            </button>
          )}
        </span>
        {!editing && (
          <button type="button" className="tp-btn sm" onClick={() => setEditing({ model: null })}>
            <IconPlus size={13} />
            添加模型价格
          </button>
        )}
      </div>
    </Card>
  );
}

function Note({ children, warn }: { children: ReactNode; warn?: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded-[10px] border border-line bg-bg px-3 py-2.5 text-xs text-fg2">
      {warn && <IconWarn size={14} style={{ color: "var(--warn)", flex: "none" }} />}
      {children}
    </div>
  );
}

/** 价格从哪来：内置 / 手动 / 缺价。颜色总配文字 */
function Origin({ r }: { r: ModelPriceRow }) {
  if (r.origin === "missing") {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] whitespace-nowrap text-fg2">
        <IconWarn size={12} style={{ color: "var(--warn)", flex: "none" }} />
        缺价
      </span>
    );
  }
  if (r.origin === "manual") {
    return (
      <span className="tag solid h-5 px-1.5 text-[11px]" style={{ color: "var(--accent)" }} title="手动填的价格，代替内置价格表">
        手动
      </span>
    );
  }
  return (
    <span
      className="tag outline h-5 px-1.5 text-[11px]"
      title={r.tiered ? "内置价格表里的官方价格；按单次请求的输入量分档计价，这里显示最低一档" : "内置价格表里的官方价格"}
    >
      {r.tiered ? "内置 · 分档" : "内置"}
    </span>
  );
}

function PriceRow({
  r,
  now,
  editing,
  onEdit,
  onDone,
}: {
  r: ModelPriceRow;
  now: number;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
}) {
  const del = useDeletePriceOverride();
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const id = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(id);
  }, [confirm]);
  const names = r.names.length > 0 ? `日志里写作 ${r.names.join("、")}` : undefined;
  return (
    <>
      <tr className="border-b border-line last:border-b-0">
        <td className="max-w-[260px] py-2 pr-3">
          <code className="block truncate font-mono text-[12px] text-fg" title={names ? `${r.model}（${names}）` : r.model}>
            {r.model}
          </code>
        </td>
        <td className="num py-2 pr-3 text-right text-fg2" title={r.lastTs != null ? `最近一次：${fmtAgo(r.lastTs, now)}` : "还没有请求"}>
          {r.requests > 0 ? fmtInt(r.requests) : "—"}
        </td>
        <td className="py-2 pr-3">
          <Origin r={r} />
        </td>
        {FIELDS.map((f) => {
          const v = r.price?.[f.key];
          const builtin = r.origin === "manual" && r.builtin ? `内置价格 ${fmtRate(r.builtin[f.key])}` : undefined;
          return (
            <td
              key={f.key}
              className={`num py-2 pr-3 text-right ${v == null ? "text-fg3" : "text-fg2"} ${WIDE_ONLY.has(f.key) ? "@max-3xl:hidden" : ""}`}
              title={builtin}
            >
              {v == null ? "—" : fmtRate(v)}
            </td>
          );
        })}
        <td className="py-1.5 text-right whitespace-nowrap">
          {r.origin === "missing" ? (
            <button type="button" className="tp-btn sm h-7 px-2.5" onClick={onEdit} disabled={editing}>
              填价格
            </button>
          ) : (
            <span className="inline-flex items-center gap-0.5">
              <button
                type="button"
                className="tp-btn ghost icon size-7 rounded-md"
                aria-label={`改 ${r.model} 的价格`}
                title="改价格"
                onClick={onEdit}
                disabled={editing}
              >
                <IconEdit size={13} />
              </button>
              {r.origin === "manual" &&
                (r.builtin ? (
                  <button
                    type="button"
                    className="tp-btn ghost sm h-7 px-2 text-[11.5px]"
                    title="删掉手动价格，改回内置价格表里的价格"
                    onClick={() => del.mutate(r.model)}
                    disabled={del.isPending}
                  >
                    恢复内置
                  </button>
                ) : confirm ? (
                  <button
                    type="button"
                    className="tp-btn sm h-7 px-2 text-[11.5px]"
                    style={{ color: "var(--crit)" }}
                    onClick={() => del.mutate(r.model)}
                    disabled={del.isPending}
                  >
                    确认删除
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tp-btn ghost icon size-7 rounded-md"
                    aria-label={`删除 ${r.model} 的手动价格`}
                    title="删除手动价格（这个模型会回到缺价）"
                    onClick={() => setConfirm(true)}
                  >
                    <IconTrash size={13} />
                  </button>
                ))}
            </span>
          )}
        </td>
      </tr>
      {del.error && (
        <tr>
          <td colSpan={FIELDS.length + 4} className="pb-2">
            <ErrorNote error={del.error} prefix="操作失败" />
          </td>
        </tr>
      )}
      {editing && (
        <tr>
          <td colSpan={FIELDS.length + 4} className="py-1">
            <PriceForm row={r} taken={new Set()} onDone={onDone} />
          </td>
        </tr>
      )}
    </>
  );
}

/** 输入框里的文字 → 单价；空着返回 null，填错返回 NaN */
function parseRate(text: string): number | null {
  const t = text.trim();
  if (t === "") return null;
  const x = Number(t);
  return Number.isFinite(x) && x >= 0 && x <= PRICE_MAX ? x : Number.NaN;
}

/**
 * 填价格：`row` 为空时是新加一个模型。输入、输出必填；缓存价不填按输入价算（宁可算多，
 * 不把缓存命中的 token 当成免费的）。已有价格的模型先填上现在的价格，方便在它的基础上改。
 */
function PriceForm({ row, taken, onDone }: { row: ModelPriceRow | null; taken: Set<string>; onDone: () => void }) {
  const save = useSavePriceOverride();
  const [model, setModel] = useState("");
  const [text, setText] = useState<Record<FieldKey, string>>(() => {
    const p = row?.price;
    return {
      input: p ? String(p.input) : "",
      output: p ? String(p.output) : "",
      cacheRead: p ? String(p.cacheRead) : "",
      cacheWrite5m: p ? String(p.cacheWrite5m) : "",
      cacheWrite1h: p ? String(p.cacheWrite1h) : "",
    };
  });
  const [problem, setProblem] = useState<string | null>(null);
  const name = row?.model ?? model.trim();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name) return setProblem("先填模型名，要和日志或请求里的一致（大小写、日期后缀不要紧）");
    if (!row && taken.has(name.toLowerCase())) {
      return setProblem(`${name.toLowerCase()} 已经在上面的列表里了，点那一行的按钮改价格`);
    }
    const v = Object.fromEntries(FIELDS.map((f) => [f.key, parseRate(text[f.key])])) as Record<FieldKey, number | null>;
    const bad = FIELDS.find((f) => Number.isNaN(v[f.key]));
    if (bad) return setProblem(`${bad.label}的单价要填 0 到 ${PRICE_MAX} 之间的数`);
    if (v.input == null || v.output == null) return setProblem("输入和输出的单价必须填");
    const price: PriceOverride = {
      model: name,
      input: v.input,
      output: v.output,
      cacheRead: v.cacheRead ?? v.input,
      cacheWrite5m: v.cacheWrite5m ?? v.input,
      cacheWrite1h: v.cacheWrite1h ?? v.input,
    };
    setProblem(null);
    save.mutate({ price, previous: null }, { onSuccess: onDone });
  };

  const builtin = row?.builtin;
  return (
    <form
      onSubmit={submit}
      className="fade-in my-1 flex flex-col gap-3 rounded-xl border border-line2 bg-bg p-4"
      aria-label={row ? `填写 ${row.model} 的价格` : "添加模型价格"}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {row ? (
          <span className="text-[13px] font-medium">
            <code className="font-mono text-[12.5px]">{row.model}</code> 的手动价格
          </span>
        ) : (
          <input
            className="tp-field w-[280px] max-w-full font-mono text-[12px]"
            value={model}
            placeholder="模型名，和日志或请求里的一致"
            aria-label="模型名"
            spellCheck={false}
            autoFocus
            onChange={(e) => {
              setModel(e.target.value);
              setProblem(null);
            }}
          />
        )}
        <span className="text-xs text-fg3">美元 / 百万 token</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-x-3 gap-y-2.5">
        {FIELDS.map((f, i) => (
          <label key={f.key} className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-fg3">
              {f.label}
              {i < 2 && <span className="text-fg2"> *</span>}
            </span>
            <span className="tp-money w-full">
              <span>$</span>
              <input
                inputMode="decimal"
                className="min-w-0 flex-1"
                value={text[f.key]}
                placeholder={i < 2 ? "必填" : "同输入价"}
                aria-label={`${f.label}单价`}
                autoFocus={row != null && i === 0}
                onChange={(e) => {
                  setText((t) => ({ ...t, [f.key]: e.target.value }));
                  setProblem(null);
                }}
              />
            </span>
          </label>
        ))}
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs leading-relaxed text-fg3">
        <li>缓存价不填按输入价算。OpenAI 兼容的接口没有缓存写入费，缓存写填输入价就行</li>
        {builtin && (
          <li className="num">
            内置价格：输入 {fmtRate(builtin.input)} · 输出 {fmtRate(builtin.output)} · 缓存读 {fmtRate(builtin.cacheRead)} · 缓存写{" "}
            {fmtRate(builtin.cacheWrite5m)} / {fmtRate(builtin.cacheWrite1h)}
            {row?.tiered && "（最低一档；手动价格不分档，所有请求都按这里的价格算）"}
          </li>
        )}
      </ul>
      {problem && (
        <span className="flex items-start gap-1.5 text-xs text-fg2">
          <IconWarn size={13} style={{ color: "var(--warn)", flex: "none", marginTop: 1 }} />
          {problem}
        </span>
      )}
      {save.error && <ErrorNote error={save.error} prefix="保存失败" />}
      <div className="flex justify-end gap-2">
        <button type="button" className="tp-btn sm" onClick={onDone}>
          取消
        </button>
        <button type="submit" className="tp-btn sm primary" disabled={save.isPending}>
          保存并重算
        </button>
      </div>
    </form>
  );
}
