import type { AgentId, ModeId, PermissionLevel } from './types';

export interface RoleDef {
  key: string;
  label: string;
  description: string;
  min: number;
  max: number;
  /** 默认分配的 agent，数组长度即默认人数 */
  defaultAgents: AgentId[];
  defaultPermission: PermissionLevel;
  /** 为 true 时权限固定（如讨论类角色只读） */
  permissionFixed?: boolean;
}

export interface OptionDef {
  key: string;
  label: string;
  help?: string;
  type: 'number' | 'boolean' | 'text';
  default: string | number | boolean;
  min?: number;
  max?: number;
  placeholder?: string;
  required?: boolean;
}

export interface ModeDef {
  id: ModeId;
  name: string;
  short: string;
  description: string;
  category: 'build' | 'think';
  /** 是否会修改代码 */
  writes: boolean;
  /** git 依赖：required 必须是 git 仓库；preferred 有 git 时用 worktree 隔离 */
  git: 'required' | 'preferred' | 'none';
  /** lucide 图标名 */
  icon: string;
  roles: RoleDef[];
  options: OptionDef[];
  taskLabel: string;
  taskPlaceholder: string;
  /** 设计来源/参考 */
  inspiredBy: string;
}

/** 所有模式通用的选项 */
export const COMMON_OPTIONS: OptionDef[] = [
  {
    key: 'failover',
    label: '失败时自动换 agent 接手',
    help: '某个 agent 调用失败（未登录、限流、崩溃等）时，自动改由另一个可用的 agent 完成该步骤',
    type: 'boolean',
    default: true,
  },
];

export const MODES: ModeDef[] = [
  {
    id: 'pipeline',
    name: '流水线',
    short: '规划 → 实现 → 评审，评审不过就打回重做',
    description:
      '按角色分工的经典流程：规划者先出实施计划（可由你确认），实现者按计划改代码，评审者检查改动并给出结构化结论。没通过就带着问题清单回到实现者，直到通过或达到最大轮数。可设置验证命令（如 npm test）作为硬性关卡。',
    category: 'build',
    writes: true,
    git: 'preferred',
    icon: 'Workflow',
    roles: [
      { key: 'planner', label: '规划者', description: '分析需求和代码，输出实施计划', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'read' },
      { key: 'implementer', label: '实现者', description: '按计划修改代码，根据评审意见修复', min: 1, max: 1, defaultAgents: ['codex'], defaultPermission: 'edit' },
      { key: 'reviewer', label: '评审者', description: '审查改动，决定通过或打回（多个评审者需全部通过）', min: 1, max: 3, defaultAgents: ['gemini'], defaultPermission: 'read', permissionFixed: true },
    ],
    options: [
      { key: 'maxRounds', label: '最大轮数', type: 'number', default: 3, min: 1, max: 10 },
      { key: 'approvePlan', label: '实现前由我确认计划', type: 'boolean', default: true },
      { key: 'checkCommand', label: '验证命令', type: 'text', default: '', placeholder: '例如 npm test（可留空）', help: '每轮实现后自动运行，失败即视为未通过' },
    ],
    taskLabel: '要完成的开发任务',
    taskPlaceholder: '例如：给用户模块增加邮箱验证功能，并补充单元测试',
    inspiredBy: 'MetaGPT / ChatDev 的 SOP 角色流水线；带上限的修复循环',
  },
  {
    id: 'lead',
    name: '主控分派',
    short: '主控拆解任务，子任务按依赖并行分派给多个 agent',
    description:
      '主控 agent 把任务拆成带依赖关系的子任务，按依赖顺序并行分派给工作者。在 git 仓库中，每个子任务在独立的 worktree 里完成，再合并到集成分支，冲突由主控解决；最后主控做整体验收，由你决定是否合并回当前分支。非 git 目录会按顺序在原目录执行。',
    category: 'build',
    writes: true,
    git: 'preferred',
    icon: 'Network',
    roles: [
      { key: 'lead', label: '主控', description: '拆解任务、解决合并冲突、整体验收', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'edit' },
      { key: 'worker', label: '工作者', description: '领取并完成子任务', min: 1, max: 5, defaultAgents: ['codex', 'gemini'], defaultPermission: 'edit' },
    ],
    options: [
      { key: 'maxSubtasks', label: '最多子任务数', type: 'number', default: 4, min: 2, max: 8 },
      { key: 'approvePlan', label: '分派前由我确认拆解方案', type: 'boolean', default: true },
      { key: 'checkCommand', label: '验证命令', type: 'text', default: '', placeholder: '例如 npm test（可留空）', help: '全部子任务合并后运行，失败时主控会尝试修复一次' },
    ],
    taskLabel: '要完成的开发任务',
    taskPlaceholder: '例如：实现一个带登录、文章列表和评论的博客后端 API',
    inspiredBy: 'Orchestrator-Worker / Magentic-One；DAG 任务分解 + worktree 隔离 + 顺序合并',
  },
  {
    id: 'roundtable',
    name: '圆桌讨论',
    short: '多个 agent 轮流发言、互相质疑，主持人判断是否达成共识',
    description:
      '适合技术选型、方案设计、问题排查思路等开放问题。成员依次发言，每个人都能看到之前的全部发言并回应；每轮结束后主持人判断是否已形成共识，最后输出结论、理由与仍存在的分歧。所有成员只读代码，不会改动文件。',
    category: 'think',
    writes: false,
    git: 'none',
    icon: 'MessagesSquare',
    roles: [
      { key: 'member', label: '讨论成员', description: '围绕议题发表观点并回应他人', min: 2, max: 6, defaultAgents: ['claude', 'codex', 'gemini'], defaultPermission: 'read', permissionFixed: true },
      { key: 'moderator', label: '主持人', description: '判断共识、总结结论', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'read', permissionFixed: true },
    ],
    options: [
      { key: 'rounds', label: '最多轮数', type: 'number', default: 3, min: 1, max: 8 },
      { key: 'stopOnConsensus', label: '达成共识后提前结束', type: 'boolean', default: true },
      { key: 'parallel', label: '同一轮成员同时发言', type: 'boolean', default: false, help: '更快，但同一轮内看不到彼此的发言' },
    ],
    taskLabel: '讨论议题',
    taskPlaceholder: '例如：这个项目的状态管理应该用 Redux、Zustand 还是 React Query？请结合现有代码讨论',
    inspiredBy: 'AutoGen GroupChat；多智能体辩论（Du et al. 2023）的多轮互评',
  },
  {
    id: 'arena',
    name: '并行竞赛 + 互评',
    short: '各自独立实现同一任务，匿名互评打分后选出最佳',
    description:
      '每个参赛 agent 在独立的 git worktree 中实现同一个任务，互不干扰。完成后可选运行验证命令，再由参赛者匿名评审其他人的方案并打分（看不到作者、顺序随机），汇总排名后由你决定合并哪个方案。',
    category: 'build',
    writes: true,
    git: 'required',
    icon: 'Trophy',
    roles: [
      { key: 'contestant', label: '参赛者', description: '独立实现任务，并匿名评审他人方案', min: 2, max: 5, defaultAgents: ['claude', 'codex', 'gemini'], defaultPermission: 'edit' },
    ],
    options: [
      { key: 'checkCommand', label: '验证命令', type: 'text', default: '', placeholder: '例如 npm test（可留空）', help: '在每个方案的 worktree 中分别运行，结果提供给评审参考' },
    ],
    taskLabel: '要完成的开发任务',
    taskPlaceholder: '例如：重写 src/utils/date.ts，让它支持时区并保持现有 API 不变',
    inspiredBy: 'Best-of-N / Arena；Alchemist Coder 的 worktree 竞赛；匿名交叉评审',
  },
  {
    id: 'council',
    name: '委员会',
    short: '独立作答 → 匿名互评排名 → 主席综合出最终答案',
    description:
      '每位委员先独立回答，再匿名评审其他人的答案并排名（Borda 计分），最后由主席综合全部答案与评审意见，给出一份最好的最终答案。适合需要高可靠度的技术问答、方案取舍、代码解读。只读，不会改动文件。',
    category: 'think',
    writes: false,
    git: 'none',
    icon: 'Landmark',
    roles: [
      { key: 'member', label: '委员', description: '独立作答并匿名评审他人答案', min: 2, max: 6, defaultAgents: ['claude', 'codex', 'gemini'], defaultPermission: 'read', permissionFixed: true },
      { key: 'chair', label: '主席', description: '综合所有答案与评审，给出最终答案', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'read', permissionFixed: true },
    ],
    options: [{ key: 'peerReview', label: '启用匿名互评', type: 'boolean', default: true }],
    taskLabel: '问题',
    taskPlaceholder: '例如：解释这个仓库的请求处理流程，并指出最可能的性能瓶颈',
    inspiredBy: 'LLM Council（独立作答—匿名排名—主席综合）；Mixture-of-Agents',
  },
  {
    id: 'debate',
    name: '辩论 + 裁判',
    short: '正反双方多轮交锋，裁判给出裁决与建议',
    description:
      '把一个有争议的问题交给正反两方：正方论证支持，反方专门挑战和反驳，多轮交锋后由裁判综合双方论点给出裁决与最终建议。对抗式讨论能有效暴露方案的盲点和风险。只读，不会改动文件。',
    category: 'think',
    writes: false,
    git: 'none',
    icon: 'Scale',
    roles: [
      { key: 'pro', label: '正方', description: '支持该主张/方案', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'read', permissionFixed: true },
      { key: 'con', label: '反方', description: '反对并挑战该主张/方案', min: 1, max: 1, defaultAgents: ['codex'], defaultPermission: 'read', permissionFixed: true },
      { key: 'judge', label: '裁判', description: '评判双方论证并给出建议', min: 1, max: 1, defaultAgents: ['gemini'], defaultPermission: 'read', permissionFixed: true },
    ],
    options: [{ key: 'rounds', label: '反驳轮数', type: 'number', default: 2, min: 1, max: 5 }],
    taskLabel: '辩题（主张或方案）',
    taskPlaceholder: '例如：我们应该把这个单体服务拆成微服务',
    inspiredBy: '多智能体辩论 + 裁判（Multi-Agent Debate with a judge）',
  },
  {
    id: 'tdd',
    name: '测试驱动结对',
    short: '一个写测试、一个写实现，测试命令通过才算完成',
    description:
      '测试者先根据需求编写测试（此时应当失败），实现者再写代码直到测试命令通过；最后测试者复核实现没有"作弊"（改弱测试、硬编码结果等）。以真实测试命令的退出码作为终止条件。',
    category: 'build',
    writes: true,
    git: 'preferred',
    icon: 'FlaskConical',
    roles: [
      { key: 'tester', label: '测试者', description: '编写测试并复核实现', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'edit' },
      { key: 'implementer', label: '实现者', description: '编写代码让测试通过', min: 1, max: 1, defaultAgents: ['codex'], defaultPermission: 'edit' },
    ],
    options: [
      { key: 'testCommand', label: '测试命令', type: 'text', default: '', required: true, placeholder: '例如 npm test 或 pytest -q' },
      { key: 'maxRounds', label: '最大实现轮数', type: 'number', default: 4, min: 1, max: 10 },
      { key: 'approveTests', label: '实现前由我确认测试', type: 'boolean', default: false },
    ],
    taskLabel: '功能需求',
    taskPlaceholder: '例如：实现 parseDuration("1h30m") 返回秒数，支持 h/m/s 组合与非法输入报错',
    inspiredBy: 'TDD 结对编程；以 shell 判定条件为终止的修复循环（zeroshot / GraphCode）',
  },
  {
    id: 'review',
    name: '多视角评审',
    short: '按正确性、安全、性能等视角并行审查，再汇总去重',
    description:
      '把代码审查按视角拆给多个 agent 并行进行（每人负责一个或多个视角），再由汇总者去重、排序、消解矛盾，输出一份按严重程度排列的评审报告。只读，不会改动文件。',
    category: 'think',
    writes: false,
    git: 'none',
    icon: 'ScanSearch',
    roles: [
      { key: 'reviewer', label: '评审者', description: '从分配的视角审查代码', min: 2, max: 6, defaultAgents: ['claude', 'codex', 'gemini'], defaultPermission: 'read', permissionFixed: true },
      { key: 'aggregator', label: '汇总者', description: '去重、排序并输出最终报告', min: 1, max: 1, defaultAgents: ['claude'], defaultPermission: 'read', permissionFixed: true },
    ],
    options: [
      { key: 'lenses', label: '评审视角', type: 'text', default: '正确性与边界条件, 安全, 性能, 可维护性', help: '用逗号分隔，会轮流分配给各评审者' },
      { key: 'diffOnly', label: '重点审查未提交的改动（git diff）', type: 'boolean', default: false },
    ],
    taskLabel: '评审范围与关注点',
    taskPlaceholder: '例如：审查 src/auth 目录下的登录与会话管理代码',
    inspiredBy: 'MCO 的分视角评审（perspectives / divide dimensions）；多人代码评审',
  },
];

export const MODE_MAP: Record<ModeId, ModeDef> = Object.fromEntries(MODES.map((m) => [m.id, m])) as Record<ModeId, ModeDef>;

export function defaultOptions(mode: ModeDef): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const o of [...mode.options, ...COMMON_OPTIONS]) out[o.key] = o.default;
  return out;
}
