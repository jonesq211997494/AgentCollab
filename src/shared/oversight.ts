// 规划师和监工：后端和界面共用的常量（参与者编号、称呼、默认值、各种状态的中文说法）。
import type { CriterionStatus, PlannerConfig, SupervisorConfig, SuperviseVerdict, TaskComplexity } from './types';

/** 规划师、监工在事件里的参与者编号 */
export const PLANNER_PID = 'planner';
export const SUPERVISOR_PID = 'supervisor';
export const PLANNER_NAME = '规划师';
export const SUPERVISOR_NAME = '监工';
/** 成员不能用的称呼（免得和规划师、监工、总结教训的记录员搞混） */
export const OVERSIGHT_NAMES = [PLANNER_NAME, 'planner', SUPERVISOR_NAME, 'supervisor', '记录员', 'recorder'];

export const FIX_ROUNDS = { default: 2, min: 0, max: 5 };
export const PEEK_MIN = { default: 10, min: 0, max: 120 };

export function defaultPlanner(agent: string): PlannerConfig {
  return { agent, approve: false, writeDocs: false };
}

export function defaultSupervisor(agent: string): SupervisorConfig {
  return { agent, fixRounds: FIX_ROUNDS.default, peekMin: PEEK_MIN.default };
}

export const COMPLEXITY_LABEL: Record<TaskComplexity, string> = {
  trivial: '问答',
  simple: '简单',
  standard: '中等',
  complex: '复杂',
};

/** 各复杂度下监督的力度（界面上的说明） */
export const COMPLEXITY_HELP: Record<TaskComplexity, string> = {
  trivial: '只是问问题或者聊天：不做计划，也不验收',
  simple: '一两步就能做完：做完验收一次',
  standard: '要几个人配合：每隔一步检查一次进展，做完验收',
  complex: '步骤多、改动大：计划先由监工审查，每一步都检查进展，做完验收',
};

export const VERDICT_LABEL: Record<SuperviseVerdict, string> = {
  on_track: '按计划进行',
  drifting: '有点跑偏',
  stalled: '停滞不前',
  blocked: '卡住了',
  done: '看起来都完成了',
  approved: '计划可行',
  revise: '计划要修改',
};

export const CRITERION_LABEL: Record<CriterionStatus, string> = {
  met: '满足',
  partial: '部分满足',
  unmet: '没满足',
  unknown: '还看不出',
};

/** 连续几次没有进展就重新规划（Magentic-One 的做法） */
export const STALL_LIMIT = 2;
/** 一个任务最多重新规划几次，再不行就问你 */
export const MAX_REPLANS = 2;
