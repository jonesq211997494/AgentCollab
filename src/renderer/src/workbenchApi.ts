// V1/V2/V3 通用工作台前端 API 封装：统一走 window.collab.call（桌面 IPC / 远程 WebSocket 通用）。
import type {
  AttachmentUpload,
  AutomationJob,
  AutomationJobInput,
  AutomationPreview,
  ReviewSnapshot,
  ReviewAction,
  AutomationRunRecord,
  BudgetStatus,
  CageNodeStatus,
  CheckpointRecord,
  DocSearchResult,
  ExportReportResult,
  ExtractedArtifact,
  GitDeliveryResult,
  InboxItem,
  PreviewUrlHint,
  RemoteServerConfig,
  RemoteServerStatus,
  SavedAttachment,
  SlashPromptTemplate,
  SummaryHandoffResult,
  TeamPresetId,
  WeComBotConfigPatch,
  WeComBotStatus,
  WeComSyncResult,
  WorkbenchGroupMeta,
  WorkspaceDiffResult,
  WorkspaceFileItem,
  WorkspaceRule,
} from '../../shared/workbench';
import type { Employee } from '../../shared/types';
import { bridge } from './api';

type RawCaller = (method: string, ...args: unknown[]) => Promise<unknown>;

async function invoke<T>(method: string, ...args: unknown[]): Promise<T> {
  if (!bridge) throw new Error('未连接到后端服务');
  const fn = bridge.call as unknown as RawCaller;
  return (await fn(method, ...args)) as T;
}

// ---- V1: Diff / Checkpoint / 富输入 / 导出与摘要 ----

export const wbListCheckpoints = (groupId: string) => invoke<CheckpointRecord[]>('wbListCheckpoints', groupId);
export const wbCreateCheckpoint = (groupId: string, label: string, turnId?: string) =>
  invoke<CheckpointRecord>('wbCreateCheckpoint', groupId, label, turnId);
export const wbGetDiff = (groupId: string, baseCheckpointId?: string) =>
  invoke<WorkspaceDiffResult>('wbGetDiff', groupId, baseCheckpointId);
export const wbRevertCheckpoint = (groupId: string, checkpointId: string) =>
  invoke<{ ok: boolean; restoredRef: string; backupCheckpointId: string }>('wbRevertCheckpoint', groupId, checkpointId);
export const wbCommitChanges = (groupId: string, message: string) =>
  invoke<GitDeliveryResult>('wbCommitChanges', groupId, message);
export const wbCreatePr = (groupId: string, opts: { title: string; body?: string; draft?: boolean }) =>
  invoke<GitDeliveryResult>('wbCreatePr', groupId, opts);
export const wbListFiles = (cwd: string, query?: string, limit?: number) =>
  invoke<WorkspaceFileItem[]>('wbListFiles', cwd, query, limit);
export const wbListSlashPrompts = (cwd?: string) => invoke<SlashPromptTemplate[]>('wbListSlashPrompts', cwd);
export const wbSaveAttachment = (groupId: string, upload: AttachmentUpload) =>
  invoke<SavedAttachment>('wbSaveAttachment', groupId, upload);
export const wbExportReport = (groupId: string, format: 'markdown' | 'html', saveToDisk?: boolean) =>
  invoke<ExportReportResult>('wbExportReport', groupId, format, saveToDisk);
export const wbBuildSummaryHandoff = (groupId: string) => invoke<SummaryHandoffResult>('wbBuildSummaryHandoff', groupId);
export const wbOpenExternalApp = (cwd: string, app: 'explorer' | 'vscode' | 'cursor' | 'terminal') =>
  invoke<{ ok: boolean; message?: string }>('wbOpenExternalApp', cwd, app);

// ---- V2: 规则 / 预算 / 护栏 / Artifacts / Cage / 团队预设 ----

export const wbGetGroupMeta = (groupId: string) => invoke<WorkbenchGroupMeta>('wbGetGroupMeta', groupId);
export const wbSaveGroupMeta = (groupId: string, patch: Partial<WorkbenchGroupMeta>) =>
  invoke<WorkbenchGroupMeta>('wbSaveGroupMeta', groupId, patch);
export const wbGetBudgetStatus = (groupId: string) => invoke<BudgetStatus>('wbGetBudgetStatus', groupId);
export const wbListRules = (cwd: string, activePaths?: string[]) => invoke<WorkspaceRule[]>('wbListRules', cwd, activePaths);
export const wbSaveRule = (
  cwd: string,
  input: { name: string; description: string; globs: string[]; alwaysApply: boolean; body: string },
) => invoke<WorkspaceRule>('wbSaveRule', cwd, input);
export const wbDeleteRule = (cwd: string, name: string) => invoke<void>('wbDeleteRule', cwd, name);
export const wbGetArtifacts = (groupId: string) =>
  invoke<{ artifacts: ExtractedArtifact[]; previewUrls: PreviewUrlHint[] }>('wbGetArtifacts', groupId);
export const wbSaveArtifact = (groupId: string, artifact: ExtractedArtifact, filename?: string) =>
  invoke<{ path: string }>('wbSaveArtifact', groupId, artifact, filename);
export const wbGetCageStatus = (cwd?: string, live?: boolean, force?: boolean) =>
  invoke<CageNodeStatus>('wbGetCageStatus', cwd, live, force);
export const wbOpenCageView = (view: 'collab' | 'accounts' | 'storage', projectDir?: string) =>
  invoke<{ ok: boolean; url: string; error?: string }>('wbOpenCageView', view, projectDir);
export const wbHireTeamPreset = (presetId: TeamPresetId) => invoke<Employee[]>('wbHireTeamPreset', presetId);

// ---- V3: 本地文献检索 / 定时巡检 / 远程控制面 / 统一收件箱 ----

export const wbSearchDocs = (cwd: string, query: string, opts?: { limit?: number; extFilter?: string[] }) =>
  invoke<DocSearchResult>('wbSearchDocs', cwd, query, opts);
export const wbListAutomations = () => invoke<AutomationJob[]>('wbListAutomations');
export const wbCreateAutomation = (input: AutomationJobInput) => invoke<AutomationJob>('wbCreateAutomation', input);
export const wbUpdateAutomation = (id: string, patch: Partial<AutomationJobInput>) =>
  invoke<AutomationJob>('wbUpdateAutomation', id, patch);
export const wbDeleteAutomation = (id: string) => invoke<void>('wbDeleteAutomation', id);
export const wbRunAutomationNow = (id: string) => invoke<AutomationRunRecord>('wbRunAutomationNow', id);
export const wbListAutomationRuns = (limit?: number) => invoke<AutomationRunRecord[]>('wbListAutomationRuns', limit);
export const wbPreviewAutomationRun = (runId: string) => invoke<AutomationPreview>('wbPreviewAutomationRun', runId);
export const wbDecideAutomationRun = (runId: string, decision: ReviewAction, expected: ReviewSnapshot) =>
  invoke<AutomationRunRecord>('wbDecideAutomationRun', runId, decision, expected);
export const wbGetRemoteStatus = () => invoke<RemoteServerStatus>('wbGetRemoteStatus');
export const wbStartRemote = (override?: Partial<RemoteServerConfig>) => invoke<RemoteServerStatus>('wbStartRemote', override);
export const wbStopRemote = () => invoke<RemoteServerStatus>('wbStopRemote');
export const wbRotateRemoteToken = () => invoke<RemoteServerStatus>('wbRotateRemoteToken');
export const wbGetWeComStatus = () => invoke<WeComBotStatus>('wbGetWeComStatus');
export const wbSaveWeComConfig = (patch: WeComBotConfigPatch) => invoke<WeComBotStatus>('wbSaveWeComConfig', patch);
export const wbStartWeCom = () => invoke<WeComBotStatus>('wbStartWeCom');
export const wbStopWeCom = () => invoke<WeComBotStatus>('wbStopWeCom');
export const wbBindWeComChat = (chatId: string, groupId: string | null) => invoke<WeComBotStatus>('wbBindWeComChat', chatId, groupId);
export const wbTestWeComPush = (chatId?: string, text?: string) => invoke<{ ok: boolean; error?: string }>('wbTestWeComPush', chatId, text);
export const wbSyncWeComGroups = (opts?: { groupId?: string; replayHistory?: boolean }) =>
  invoke<WeComSyncResult>('wbSyncWeComGroups', opts);
export const wbReplayWeComHistory = (groupId: string, opts?: { chatId?: string; count?: number }) =>
  invoke<{ ok: boolean; count: number; error?: string }>('wbReplayWeComHistory', groupId, opts);
export const wbGetWeComEgressIp = (viaCageSsh?: boolean) =>
  invoke<{ ok: boolean; ip?: string; source: 'cage-config' | 'cage-ssh' | 'direct'; error?: string }>('wbGetWeComEgressIp', viaCageSsh);
export const wbListInbox = () => invoke<InboxItem[]>('wbListInbox');
