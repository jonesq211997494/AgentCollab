// 选 agent 的下拉框（项目组成员、汇报员、规划师、监工、员工、CEO 共用）：后面注明没添加、没装好、没登录；最后一项打开「添加 agent」
import { isNativeAgent } from '../../../shared/agents';
import type { AgentId } from '../../../shared/types';
import { isAddedAgent, openAddAgent, useStore } from '../store';
import { useAgentMeta } from './ui';

/** 「添加 agent…」那一项的值 */
export const ADD_AGENT = '__add_agent__';

/** agent 下拉框里的说明：没添加、没装好、没登录 */
export function useAgentSuffix(): (a: AgentId) => string {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  return (a) => {
    if (!isAddedAgent(settings, a)) return isNativeAgent(a) ? '（未添加）' : '（已删除）';
    const s = agents?.find((x) => x.id === a);
    if (!s) return '';
    if (!s.installed) return '（未安装）';
    if (s.loggedIn === false) return '（未登录）';
    return '';
  };
}

export function AgentSelect({
  value,
  choices,
  onChange,
  disabled,
}: {
  value: AgentId;
  choices: AgentId[];
  onChange: (a: AgentId) => void;
  disabled?: boolean;
}) {
  const meta = useAgentMeta();
  const suffix = useAgentSuffix();
  return (
    <select
      className="input select"
      value={value}
      disabled={disabled}
      onChange={(e) => {
        // 最后一项「添加 agent…」打开添加对话框，不改选择
        if (e.target.value === ADD_AGENT) openAddAgent('local');
        else onChange(e.target.value as AgentId);
      }}
    >
      {choices.map((a) => (
        <option key={a} value={a}>
          {meta(a).name}
          {suffix(a)}
        </option>
      ))}
      <option value={ADD_AGENT}>＋ 添加 agent…</option>
    </select>
  );
}
