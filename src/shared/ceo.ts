// CEO：替你管理整个公司（所有员工和项目组）、直接和你对接的那个人。后端和界面共用的常量和小工具。
// 你只跟 CEO 说要做什么；它决定交给哪个项目组、谁来做，人手不够就招人、拉人进组，做完了向你汇报。
import type { AgentId, CeoActionType, CeoConfig, CeoHirePolicy } from './types';

/** CEO 在事件里的参与者编号 */
export const CEO_PID = 'ceo';
/** 没起名字时的称呼 */
export const CEO_DEFAULT_NAME = 'CEO';

export const CEO_LIMITS = {
  name: 24,
  guidance: 2000,
  message: 20_000,
  /** 公司人数上限的范围和默认值 */
  minStaff: 1,
  maxStaff: 50,
  defaultStaff: 20,
};

/** 处理一件事（你的消息、项目组的结果、你批准了提议）时 CEO 最多想几步：查看了资料、有事没办成时接着想 */
export const CEO_MAX_STEPS = 4;
/** 一步里最多做几件事（多出来的不做，告诉它） */
export const CEO_MAX_ACTIONS = 8;

export const CEO_ACTION_LABEL: Record<CeoActionType, string> = {
  hire: '招聘',
  create_team: '组建项目组',
  add_to_team: '调人进组',
  remove_from_team: '调出项目组',
  assign: '安排任务',
  update_employee: '调整岗位',
  fire: '解聘',
  look: '查看',
};

export const CEO_HIRE_LABEL: Record<CeoHirePolicy, string> = {
  auto: '需要时直接招',
  ask: '招人前先问我',
};

export function defaultCeoConfig(agent: AgentId): CeoConfig {
  return { name: CEO_DEFAULT_NAME, agent, hire: 'auto', maxStaff: CEO_LIMITS.defaultStaff, report: true };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * 整理 CEO 的设置（不检查 agent 能不能用，那是后端的事）：名字、经营方针去掉多余的空白、不能太长；
 * 人数上限限制在范围内。不对时抛出说明。
 */
export function normalizeCeoConfig(v: unknown): CeoConfig {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<CeoConfig>;
  const name = oneLine(String(o.name ?? '')) || CEO_DEFAULT_NAME;
  if (name.length > CEO_LIMITS.name) throw new Error(`CEO 的称呼太长了（最多 ${CEO_LIMITS.name} 个字）`);
  if (/[@\n]/.test(name)) throw new Error('CEO 的称呼里不能有 @');
  const agent = typeof o.agent === 'string' ? o.agent.trim() : '';
  if (!agent) throw new Error('请选择 CEO 用哪个 agent 思考');
  const model = typeof o.model === 'string' ? o.model.trim().slice(0, 200) : '';
  const guidance = typeof o.guidance === 'string' ? o.guidance.trim() : '';
  if (guidance.length > CEO_LIMITS.guidance) throw new Error(`经营方针太长了（最多 ${CEO_LIMITS.guidance} 个字）`);
  const n = Math.round(Number(o.maxStaff));
  return {
    name,
    agent,
    ...(model ? { model } : {}),
    ...(guidance ? { guidance } : {}),
    hire: o.hire === 'ask' ? 'ask' : 'auto',
    maxStaff: Number.isFinite(n) ? Math.min(CEO_LIMITS.maxStaff, Math.max(CEO_LIMITS.minStaff, n)) : CEO_LIMITS.defaultStaff,
    report: o.report !== false,
  };
}
