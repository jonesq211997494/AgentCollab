// agent 的显示名和分类色。颜色按固定顺序分配给 agent，不随数量或排名变化。

export interface AgentMeta {
  name: string;
  /** CSS 颜色（引用主题变量） */
  color: string;
}

const AGENTS: Record<string, AgentMeta> = {
  "claude-code": { name: "Claude Code", color: "var(--a1)" },
  codex: { name: "Codex", color: "var(--a2)" },
  gemini: { name: "Gemini CLI", color: "var(--a3)" },
  opencode: { name: "OpenCode", color: "var(--a4)" },
  /** 经 TokenPulse 的 API 代理转发的请求 */
  api: { name: "API 代理", color: "var(--a5)" },
  /** 其他程序通过 OpenTelemetry 发来的用量（第 6 种来源，用中性色，不再加新色相） */
  otel: { name: "OpenTelemetry", color: "var(--text3)" },
};

const ORDER = Object.keys(AGENTS);

export function agentMeta(id: string): AgentMeta {
  return AGENTS[id] ?? { name: id, color: "var(--text3)" };
}

/** 按固定顺序排序（未知 agent 排最后） */
export function sortAgents(ids: Iterable<string>): string[] {
  const rank = (id: string) => {
    const i = ORDER.indexOf(id);
    return i < 0 ? ORDER.length : i;
  };
  return [...new Set(ids)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
