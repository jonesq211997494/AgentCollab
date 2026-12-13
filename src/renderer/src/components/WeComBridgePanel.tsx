// 「设置 → 远程与微信」核心面板：企业微信智能机器人（WebSocket 长连接）双向桥接配置、项目组自动同步、实时状态、会话绑定与指令速查。
import {
  BookOpen,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  FolderSync,
  Globe,
  Info,
  KeyRound,
  Link2,
  MessageSquare,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  WeComAppSyncConfigPatch,
  WeComAppSyncStatus,
  WeComBotConfigPatch,
  WeComBotStatus,
  WeComGroupSyncItem,
  WeComPushMode,
  WeComSyncResult,
} from '../../../shared/workbench';
import { bridge, cleanError } from '../api';
import { askConfirm, toast, useStore } from '../store';
import {
  wbBindWeComChat,
  wbGetWeComEgressIp,
  wbGetWeComStatus,
  wbReplayWeComHistory,
  wbSaveWeComConfig,
  wbStartWeCom,
  wbStopWeCom,
  wbSyncWeComGroups,
  wbTestWeComPush,
} from '../workbenchApi';
import { Spinner, Toggle, fmtTime, relTime } from './ui';

const DEFAULT_WECOM_WS_URL = 'wss://openws.work.weixin.qq.com';
const DEFAULT_WECOM_API_BASE_URL = 'https://qyapi.weixin.qq.com';
const DEFAULT_REPLAY_HISTORY_COUNT = 8;

const DEFAULT_APP_SYNC: WeComAppSyncStatus = {
  enabled: false,
  corpId: '',
  hasAppSecret: false,
  memberUserIds: [],
  autoCreateOnGroupChange: true,
  replayHistoryCount: DEFAULT_REPLAY_HISTORY_COUNT,
  viaCageSsh: false,
  apiBaseUrl: DEFAULT_WECOM_API_BASE_URL,
  syncedGroups: {},
};

const SYNC_ACTION_BADGE: Record<WeComGroupSyncItem['action'], { label: string; cls: string }> = {
  created: { label: '已建群', cls: 'ok' },
  updated: { label: '已改名', cls: 'cx-standard' },
  adopted: { label: '已接管', cls: 'ok' },
  catalog: { label: '已推卡片', cls: 'cx-complex' },
  skipped: { label: '已跳过', cls: 'cx-simple' },
  failed: { label: '失败', cls: 'bad' },
};

interface DisplayChat {
  chatId: string;
  chatType: 'single' | 'group' | 'unknown';
  label?: string;
  lastUserId?: string;
  lastSeenAt: number;
  boundGroupId: string;
}

const SLASH_COMMANDS: { cmd: string; desc: string }[] = [
  { cmd: '/groups', desc: '列出全部 AgentCollab 项目组及编号，并自动登记当前会话' },
  { cmd: '/bind 1', desc: '将当前群聊或私聊绑定到第 1 个项目组（也支持直接写项目组名）' },
  { cmd: '/sync', desc: '同步项目组目录卡片 / 触发企微群同步' },
  { cmd: '/history [N]', desc: '回放当前项目组最近 N 条历史对话' },
  { cmd: '/status', desc: '查看当前项目组运行状态、排队消息及 Claude Cage 实时配额' },
  { cmd: '/approve <token>', desc: '仅审批专用模式：先核对本机计划，再按通知回复一次性编号。' },
  { cmd: '/stop', desc: '停止当前项目组正在执行的任务并清空排队' },
  { cmd: '/report', desc: '请项目组汇报员立即生成一份最新进展汇报' },
  { cmd: '@成员名 指令', desc: '仅向指定 AI 员工发消息追问；不带 / 直接说话则派发给全组协同处理' },
];

function parseIdList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，;\n\r]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function clampReplayCount(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(String(val ?? '').trim());
  if (!Number.isFinite(n)) return DEFAULT_REPLAY_HISTORY_COUNT;
  return Math.max(0, Math.min(30, Math.round(n)));
}

function parseReplayCountText(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  return clampReplayCount(Number(trimmed));
}

function resolveAppSync(status?: WeComBotStatus): WeComAppSyncStatus {
  const a = status?.appSync;
  if (!a) return DEFAULT_APP_SYNC;
  return {
    enabled: Boolean(a.enabled),
    corpId: a.corpId ?? '',
    hasAppSecret: Boolean(a.hasAppSecret),
    appSecretMasked: a.appSecretMasked,
    ownerUserId: a.ownerUserId,
    memberUserIds: Array.isArray(a.memberUserIds) ? a.memberUserIds : [],
    autoCreateOnGroupChange: a.autoCreateOnGroupChange ?? true,
    replayHistoryCount: clampReplayCount(a.replayHistoryCount ?? DEFAULT_REPLAY_HISTORY_COUNT),
    viaCageSsh: Boolean(a.viaCageSsh),
    apiBaseUrl: a.apiBaseUrl || DEFAULT_WECOM_API_BASE_URL,
    groupNamePrefix: a.groupNamePrefix,
    syncedGroups: a.syncedGroups ?? {},
    cageVpsIp: a.cageVpsIp,
    lastSyncAt: a.lastSyncAt,
    lastSyncError: a.lastSyncError,
  };
}

export function WeComBridgePanel({ refreshSignal }: { refreshSignal?: number }) {
  const groups = useStore((s) => s.groups);
  const [status, setStatus] = useState<WeComBotStatus>();
  const [loading, setLoading] = useState(true);

  // 表单字段
  const [botId, setBotId] = useState('');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [wsUrl, setWsUrl] = useState(DEFAULT_WECOM_WS_URL);
  const [enabled, setEnabled] = useState(false);
  const [defaultGroupId, setDefaultGroupId] = useState('');
  const [pushMode, setPushMode] = useState<WeComPushMode>('summary');
  const [pushTurns, setPushTurns] = useState(true);
  const [pushAsks, setPushAsks] = useState(true);
  const [pushTaskStatus, setPushTaskStatus] = useState(true);
  const [autoPushCatalog, setAutoPushCatalog] = useState(true);
  const [allowedUserIdsText, setAllowedUserIdsText] = useState('');
  const [approvalChatIdsText, setApprovalChatIdsText] = useState('');
  const approvalChatIds = useMemo(() => parseIdList(approvalChatIdsText), [approvalChatIdsText]);

  // 自动同步 & 自建应用（方案 A）表单字段
  const [appSyncEnabled, setAppSyncEnabled] = useState(false);
  const [appCorpId, setAppCorpId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [showAppSecret, setShowAppSecret] = useState(false);
  const [appOwnerUserId, setAppOwnerUserId] = useState('');
  const [appMemberUserIdsText, setAppMemberUserIdsText] = useState('');
  const [appAutoCreate, setAppAutoCreate] = useState(true);
  const [replayHistoryCountText, setReplayHistoryCountText] = useState(String(DEFAULT_REPLAY_HISTORY_COUNT));
  const [appViaCageSsh, setAppViaCageSsh] = useState(false);
  const [appApiBaseUrl, setAppApiBaseUrl] = useState(DEFAULT_WECOM_API_BASE_URL);
  const [appGroupNamePrefix, setAppGroupNamePrefix] = useState('');

  // 操作态
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [clearingSecret, setClearingSecret] = useState(false);
  const [clearingAppSecret, setClearingAppSecret] = useState(false);
  const [testingChat, setTestingChat] = useState<string | null>(null);
  const [bindingChat, setBindingChat] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingGroupId, setSyncingGroupId] = useState<string | null>(null);
  const [replayingGroupId, setReplayingGroupId] = useState<string | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<WeComSyncResult | null>(null);
  const [detectingIp, setDetectingIp] = useState(false);
  const [egressIp, setEgressIp] = useState('');
  const [egressIpSource, setEgressIpSource] = useState<'cage-config' | 'cage-ssh' | 'direct' | null>(null);
  const [copiedIp, setCopiedIp] = useState(false);

  // 手动添加会话绑定
  const [manualChatId, setManualChatId] = useState('');
  const [manualGroupId, setManualGroupId] = useState('');
  const [manualBinding, setManualBinding] = useState(false);

  // 折叠指南
  const [guideOpen, setGuideOpen] = useState(false);

  const hydratedRef = useRef(false);
  const dirtyRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const applyStatusToForm = useCallback((s: WeComBotStatus, resetSecret = false) => {
    const a = resolveAppSync(s);
    setBotId(s.botId ?? '');
    if (resetSecret) {
      setSecret('');
      setAppSecret('');
    }
    setWsUrl(s.wsUrl || DEFAULT_WECOM_WS_URL);
    setEnabled(Boolean(s.enabled));
    setDefaultGroupId(s.defaultGroupId ?? '');
    setPushMode(s.pushMode === 'full' ? 'full' : 'summary');
    setPushTurns(Boolean(s.pushTurns));
    setPushAsks(Boolean(s.pushAsks));
    setPushTaskStatus(Boolean(s.pushTaskStatus));
    setAutoPushCatalog(s.autoPushCatalog ?? true);
    setAllowedUserIdsText((s.allowedUserIds ?? []).join(', '));
    setApprovalChatIdsText((s.approvalChatIds ?? []).join(', '));
    setAppSyncEnabled(a.enabled);
    setAppCorpId(a.corpId);
    setAppOwnerUserId(a.ownerUserId ?? '');
    setAppMemberUserIdsText(a.memberUserIds.join(', '));
    setAppAutoCreate(a.autoCreateOnGroupChange);
    setReplayHistoryCountText(String(a.replayHistoryCount));
    setAppViaCageSsh(a.viaCageSsh);
    setAppApiBaseUrl(a.apiBaseUrl || DEFAULT_WECOM_API_BASE_URL);
    setAppGroupNamePrefix(a.groupNamePrefix ?? '');
    hydratedRef.current = true;
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const s = await wbGetWeComStatus();
        setStatus(s);
        if (!hydratedRef.current || !dirtyRef.current) {
          applyStatusToForm(s, !hydratedRef.current);
        }
      } catch (e) {
        if (!silent) toast(`读取企业微信桥接状态失败：${cleanError(e)}`, 'error');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [applyStatusToForm],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // 父页面点「刷新」时同步刷新
  const lastSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal !== undefined && refreshSignal !== lastSignalRef.current) {
      lastSignalRef.current = refreshSignal;
      void load(true);
    }
  }, [refreshSignal, load]);

  // 实时订阅主进程推送的 wecomStatus
  useEffect(() => {
    if (!bridge) return;
    return bridge.subscribe((msg) => {
      if (msg.kind !== 'wecomStatus') return;
      setStatus(msg.status);
      if (!hydratedRef.current || !dirtyRef.current) {
        applyStatusToForm(msg.status, false);
      }
    });
  }, [applyStatusToForm]);

  const appSyncStatus = useMemo(() => resolveAppSync(status), [status]);

  const hasUnsavedChanges = useMemo(() => {
    if (!status) return Boolean(botId.trim() || secret.trim() || appCorpId.trim() || appSecret.trim() || approvalChatIds.length);
    const normWs = wsUrl.trim() || DEFAULT_WECOM_WS_URL;
    const savedWs = status.wsUrl || DEFAULT_WECOM_WS_URL;
    const curUsers = parseIdList(allowedUserIdsText).join(',');
    const savedUsers = (status.allowedUserIds ?? []).join(',');
    const curMembers = parseIdList(appMemberUserIdsText).join(',');
    const savedMembers = appSyncStatus.memberUserIds.join(',');
    const normApiBase = appApiBaseUrl.trim() || DEFAULT_WECOM_API_BASE_URL;
    const savedApiBase = appSyncStatus.apiBaseUrl || DEFAULT_WECOM_API_BASE_URL;
    const curReplay = parseReplayCountText(replayHistoryCountText);
    return (
      botId.trim() !== (status.botId ?? '').trim() ||
      secret.trim().length > 0 ||
      normWs !== savedWs ||
      enabled !== Boolean(status.enabled) ||
      (defaultGroupId || '') !== (status.defaultGroupId ?? '') ||
      pushMode !== status.pushMode ||
      pushTurns !== Boolean(status.pushTurns) ||
      pushAsks !== Boolean(status.pushAsks) ||
      pushTaskStatus !== Boolean(status.pushTaskStatus) ||
      autoPushCatalog !== (status.autoPushCatalog ?? true) ||
      curUsers !== savedUsers ||
      approvalChatIds.join(',') !== (status.approvalChatIds ?? []).join(',') ||
      appSyncEnabled !== appSyncStatus.enabled ||
      appCorpId.trim() !== appSyncStatus.corpId.trim() ||
      appSecret.trim().length > 0 ||
      appOwnerUserId.trim() !== (appSyncStatus.ownerUserId ?? '').trim() ||
      curMembers !== savedMembers ||
      appAutoCreate !== appSyncStatus.autoCreateOnGroupChange ||
      curReplay !== appSyncStatus.replayHistoryCount ||
      appViaCageSsh !== appSyncStatus.viaCageSsh ||
      normApiBase !== savedApiBase ||
      appGroupNamePrefix.trim() !== (appSyncStatus.groupNamePrefix ?? '').trim()
    );
  }, [
    status,
    appSyncStatus,
    botId,
    secret,
    wsUrl,
    enabled,
    defaultGroupId,
    pushMode,
    pushTurns,
    pushAsks,
    pushTaskStatus,
    autoPushCatalog,
    allowedUserIdsText,
    approvalChatIds,
    appSyncEnabled,
    appCorpId,
    appSecret,
    appOwnerUserId,
    appMemberUserIdsText,
    appAutoCreate,
    replayHistoryCountText,
    appViaCageSsh,
    appApiBaseUrl,
    appGroupNamePrefix,
  ]);

  dirtyRef.current = hasUnsavedChanges;

  const buildPatch = useCallback((): WeComBotConfigPatch => {
    const appPatch: WeComAppSyncConfigPatch = {
      enabled: appSyncEnabled,
      corpId: appCorpId.trim(),
      ownerUserId: appOwnerUserId.trim(),
      memberUserIds: parseIdList(appMemberUserIdsText),
      autoCreateOnGroupChange: appAutoCreate,
      replayHistoryCount: parseReplayCountText(replayHistoryCountText),
      viaCageSsh: appViaCageSsh,
      apiBaseUrl: appApiBaseUrl.trim() || DEFAULT_WECOM_API_BASE_URL,
      groupNamePrefix: appGroupNamePrefix.trim(),
    };
    if (appSecret.trim()) appPatch.appSecret = appSecret.trim();

    const patch: WeComBotConfigPatch = {
      enabled,
      wsUrl: wsUrl.trim() || DEFAULT_WECOM_WS_URL,
      botId: botId.trim(),
      defaultGroupId: defaultGroupId || '',
      pushMode,
      pushTurns,
      pushAsks,
      pushTaskStatus,
      autoPushCatalog,
      allowedUserIds: parseIdList(allowedUserIdsText),
      approvalChatIds,
      appSync: appPatch,
    };
    if (secret.trim()) patch.secret = secret.trim();
    return patch;
  }, [
    enabled,
    wsUrl,
    botId,
    defaultGroupId,
    pushMode,
    pushTurns,
    pushAsks,
    pushTaskStatus,
    autoPushCatalog,
    allowedUserIdsText,
    approvalChatIds,
    secret,
    appSyncEnabled,
    appCorpId,
    appSecret,
    appOwnerUserId,
    appMemberUserIdsText,
    appAutoCreate,
    replayHistoryCountText,
    appViaCageSsh,
    appApiBaseUrl,
    appGroupNamePrefix,
  ]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const next = await wbSaveWeComConfig(buildPatch());
      setStatus(next);
      applyStatusToForm(next, true);
      toast('企业微信桥接配置已保存', 'success');
    } catch (e) {
      toast(`保存配置失败：${cleanError(e)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleConnection = async () => {
    if (status?.running) {
      setToggling(true);
      try {
        const next = await wbStopWeCom();
        setStatus(next);
        toast('已断开企业微信机器人长连接', 'info');
      } catch (e) {
        toast(`断开连接失败：${cleanError(e)}`, 'error');
      } finally {
        setToggling(false);
      }
      return;
    }

    if (!botId.trim()) {
      toast('请先填写企业微信智能机器人 Bot ID', 'warn');
      return;
    }
    if (!secret.trim() && !status?.hasSecret) {
      toast('请先填写企业微信智能机器人 Secret', 'warn');
      return;
    }

    setToggling(true);
    try {
      if (hasUnsavedChanges) {
        const saved = await wbSaveWeComConfig(buildPatch());
        setStatus(saved);
        applyStatusToForm(saved, true);
      }
      const next = await wbStartWeCom();
      setStatus(next);
      if (next.authenticated) {
        toast('企业微信机器人已连接并鉴权在线', 'success');
      } else if (next.lastError) {
        toast(`连接企业微信失败：${next.lastError}`, 'error');
      } else {
        toast('已发起企业微信长连接，正在等待鉴权…', 'info');
      }
    } catch (e) {
      toast(`连接企业微信失败：${cleanError(e)}`, 'error');
    } finally {
      setToggling(false);
    }
  };

  const handleClearSecret = async () => {
    const ok = await askConfirm({
      title: '清除已保存的 Secret？',
      body: '清除后需要重新粘贴企业微信智能机器人 Secret 才能建立长连接。',
      confirmText: '清除密钥',
      danger: true,
    });
    if (!ok) return;
    setClearingSecret(true);
    try {
      const next = await wbSaveWeComConfig({ clearSecret: true });
      setStatus(next);
      setSecret('');
      toast('已清除保存的 Secret', 'info');
    } catch (e) {
      toast(`清除密钥失败：${cleanError(e)}`, 'error');
    } finally {
      setClearingSecret(false);
    }
  };

  const handleClearAppSecret = async () => {
    const ok = await askConfirm({
      title: '清除已保存的自建应用 Secret？',
      body: '清除后将无法通过企微自建应用 API 自动创建或更新同名群，需重新粘贴 Secret。',
      confirmText: '清除密钥',
      danger: true,
    });
    if (!ok) return;
    setClearingAppSecret(true);
    try {
      const next = await wbSaveWeComConfig({ appSync: { clearAppSecret: true } });
      setStatus(next);
      setAppSecret('');
      toast('已清除保存的自建应用 Secret', 'info');
    } catch (e) {
      toast(`清除自建应用密钥失败：${cleanError(e)}`, 'error');
    } finally {
      setClearingAppSecret(false);
    }
  };

  const handleSyncGroups = async (groupId?: string) => {
    if (groupId) setSyncingGroupId(groupId);
    else setSyncingAll(true);
    try {
      if (hasUnsavedChanges) {
        const saved = await wbSaveWeComConfig(buildPatch());
        setStatus(saved);
        applyStatusToForm(saved, true);
      }
      const res = await wbSyncWeComGroups(groupId ? { groupId } : undefined);
      setLastSyncResult(res);
      if (res.ok) {
        toast(res.summary || '项目组同步完成', 'success');
      } else {
        toast(res.error || res.summary || '部分或全部项目组同步失败', 'warn');
      }
      void load(true);
    } catch (e) {
      toast(`同步项目组失败：${cleanError(e)}`, 'error');
    } finally {
      if (groupId) setSyncingGroupId(null);
      else setSyncingAll(false);
    }
  };

  const handleReplayHistory = async (groupId: string, groupName: string) => {
    setReplayingGroupId(groupId);
    try {
      const count = parseReplayCountText(replayHistoryCountText);
      const res = await wbReplayWeComHistory(groupId, count > 0 ? { count } : undefined);
      if (res.ok) {
        if (res.count > 0) {
          toast(`「${groupName}」已回放 ${res.count} 条历史记录`, 'success');
        } else {
          toast(`「${groupName}」暂无可回放的历史记录`, 'info');
        }
      } else {
        toast(`回放历史失败：${res.error || '未能发送到企业微信会话'}`, 'error');
      }
    } catch (e) {
      toast(`回放历史失败：${cleanError(e)}`, 'error');
    } finally {
      setReplayingGroupId(null);
    }
  };

  const handleDetectEgressIp = async () => {
    setDetectingIp(true);
    try {
      const res = await wbGetWeComEgressIp(appViaCageSsh);
      if (res.ok && res.ip) {
        setEgressIp(res.ip);
        setEgressIpSource(res.source);
        const srcLabel =
          res.source === 'cage-ssh' ? 'Claude Cage VPS 实测' : res.source === 'cage-config' ? 'Claude Cage 配置' : '本机直连';
        toast(`已检测到出口 IP：${res.ip}（${srcLabel}）`, 'success');
      } else {
        toast(`检测出口 IP 失败：${res.error || '未获取到公网 IP'}`, 'error');
      }
    } catch (e) {
      toast(`检测出口 IP 失败：${cleanError(e)}`, 'error');
    } finally {
      setDetectingIp(false);
    }
  };

  const displayEgressIp = egressIp || appSyncStatus.cageVpsIp || '';

  const handleCopyEgressIp = async () => {
    if (!displayEgressIp) {
      toast('请先点击「检测出口 IP」获取公网 IP', 'warn');
      return;
    }
    try {
      await navigator.clipboard.writeText(displayEgressIp);
      setCopiedIp(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedIp(false), 1800);
      toast('已复制可信 IP，可粘贴到企微自建应用「企业可信 IP」', 'success');
    } catch {
      toast('复制失败，请手动选中 IP 复制', 'error');
    }
  };

  const handleTestPush = async (chatId?: string) => {
    const key = chatId ?? '__default__';
    setTestingChat(key);
    try {
      const res = await wbTestWeComPush(chatId);
      if (res.ok) {
        toast(chatId ? '测试消息已发送到该企业微信会话' : '测试消息已发送到企业微信', 'success');
      } else {
        toast(`测试推送失败：${res.error || '未找到可推送的活跃会话'}`, 'error');
      }
    } catch (e) {
      toast(`测试推送失败：${cleanError(e)}`, 'error');
    } finally {
      setTestingChat(null);
    }
  };

  const handleBindChat = async (chatId: string, nextGroupId: string) => {
    setBindingChat(chatId);
    try {
      const next = await wbBindWeComChat(chatId, nextGroupId || null);
      setStatus(next);
      if (nextGroupId) {
        const g = groups.find((x) => x.id === nextGroupId);
        toast(`已绑定到项目组「${g?.name ?? nextGroupId}」`, 'success');
      } else {
        toast('已解除该会话的项目组绑定', 'info');
      }
    } catch (e) {
      toast(`更新绑定失败：${cleanError(e)}`, 'error');
    } finally {
      setBindingChat(null);
    }
  };

  const handleManualBind = async () => {
    const cid = manualChatId.trim();
    if (!cid) {
      toast('请填写企业微信会话 ID（chatid / userid）', 'warn');
      return;
    }
    if (!manualGroupId) {
      toast('请先选择要绑定的项目组', 'warn');
      return;
    }
    setManualBinding(true);
    try {
      const next = await wbBindWeComChat(cid, manualGroupId);
      setStatus(next);
      setManualChatId('');
      const g = groups.find((x) => x.id === manualGroupId);
      toast(`已将 ${cid} 绑定到「${g?.name ?? manualGroupId}」`, 'success');
    } catch (e) {
      toast(`手动绑定失败：${cleanError(e)}`, 'error');
    } finally {
      setManualBinding(false);
    }
  };

  const mergedChats = useMemo<DisplayChat[]>(() => {
    const map = new Map<string, DisplayChat>();
    const bindings = status?.chatBindings ?? {};
    for (const c of status?.knownChats ?? []) {
      map.set(c.chatId, {
        chatId: c.chatId,
        chatType: c.chatType,
        label: c.label,
        lastUserId: c.lastUserId,
        lastSeenAt: c.lastSeenAt,
        boundGroupId: bindings[c.chatId] ?? c.boundGroupId ?? '',
      });
    }
    for (const [chatId, groupId] of Object.entries(bindings)) {
      if (!groupId || map.has(chatId)) continue;
      map.set(chatId, {
        chatId,
        chatType: 'unknown',
        lastSeenAt: 0,
        boundGroupId: groupId,
      });
    }
    return [...map.values()].sort((a, b) => {
      if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
      return a.chatId.localeCompare(b.chatId);
    });
  }, [status]);

  const statusChip = status?.authenticated
    ? { label: '已鉴权在线', cls: 'ok' }
    : status?.running
      ? { label: '连接中', cls: 'warn' }
      : status?.displacedAt
        ? { label: '已被顶替', cls: 'warn' }
        : { label: '已断开', cls: 'cx-simple' };

  const throttle = status?.throttle;
  // 最近一小时内被企业微信限流过，或还有消息在排队，就提示出来
  const showThrottle = Boolean(throttle && (throttle.queued > 0 || (throttle.lastHitAt && Date.now() - throttle.lastHitAt < 3_600_000)));

  const hasStats = Boolean(
    status &&
      (status.connected ||
        status.authenticated ||
        status.connectedAt ||
        status.stats.inboundCount > 0 ||
        status.stats.outboundCount > 0 ||
        status.stats.reconnectCount > 0),
  );

  const groupBindingsMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [chatId, groupId] of Object.entries(status?.chatBindings ?? {})) {
      if (!groupId) continue;
      const list = map.get(groupId) ?? [];
      list.push(chatId);
      map.set(groupId, list);
    }
    return map;
  }, [status?.chatBindings]);

  const syncedGroupCount = useMemo(
    () => groups.filter((g) => Boolean(appSyncStatus.syncedGroups[g.id])).length,
    [groups, appSyncStatus.syncedGroups],
  );

  const busy = saving || toggling || clearingSecret || clearingAppSecret;
  const syncBusy = syncingAll || syncingGroupId !== null;
  const egressIpSourceLabel =
    egressIpSource === 'cage-ssh'
      ? 'VPS 实测'
      : egressIpSource === 'cage-config'
        ? 'Cage 配置'
        : egressIpSource === 'direct'
          ? '本机出口'
          : !egressIp && appSyncStatus.cageVpsIp
            ? 'Cage VPS'
            : '';

  return (
    <div className="wecom-panel">
      {/* 卡片 1：长连接状态与凭据 */}
      <section className="card">
        <div className="card-title">
          <MessageSquare size={16} />
          <span>企业微信智能机器人（长连接双向桥接）</span>
          <span className={`chip ${statusChip.cls}`}>{statusChip.label}</span>
          <button
            type="button"
            className="btn ghost xs push-right"
            onClick={() => void load(false)}
            disabled={loading || busy}
            title="刷新企业微信长连接状态"
          >
            {loading ? <Spinner size={12} /> : <RefreshCw size={12} />}
            刷新
          </button>
        </div>

        {hasStats && status && (
          <div className="wecom-stats tabular">
            <span>
              收 {status.stats.inboundCount} / 发 {status.stats.outboundCount} 条
            </span>
            <span>重连 {status.stats.reconnectCount} 次</span>
            {status.connectedAt && <span>上次连接：{fmtTime(status.connectedAt)}</span>}
            {status.lastInboundAt && <span title={fmtTime(status.lastInboundAt)}>最近收到：{relTime(status.lastInboundAt)}</span>}
            {status.lastOutboundAt && <span title={fmtTime(status.lastOutboundAt)}>最近推送：{relTime(status.lastOutboundAt)}</span>}
          </div>
        )}

        {status?.displacedAt ? (
          <div className="banner warn small">
            <CircleAlert size={15} />
            <span>
              {fmtTime(status.displacedAt)} 被另一处的连接顶替：同一个企业微信机器人同一时间只能有一个长连接，
              另一台电脑或程序用同一个 Bot ID 连上后，这里就被企业微信断开了。为免两边互相踢下线，已停止自动重连。
              确认另一处已不再使用这个机器人后，再手动重新连接。
              <button
                type="button"
                className="btn xs banner-btn"
                onClick={() => void handleToggleConnection()}
                disabled={busy}
              >
                {toggling ? <Spinner size={12} /> : <RotateCcw size={12} />}
                重新连接
              </button>
            </span>
          </div>
        ) : (
          status?.lastError && (
            <div className="banner error small">
              <CircleAlert size={15} />
              <span>{status.lastError}</span>
            </div>
          )
        )}

        {showThrottle && throttle && (
          <div className="banner warn small">
            <Info size={15} />
            <span>
              {throttle.queued > 0
                ? `因频率限制，有 ${throttle.queued} 条消息在排队${throttle.nextAt ? `，下一条约 ${new Date(throttle.nextAt).toLocaleTimeString('zh-CN', { hour12: false })} 发出` : ''}。`
                : '最近触发过企业微信频率限制。'}
              企业微信规定每个会话每分钟最多 30 条、每小时最多 1000 条（被动回复也算），超出的消息会自动延后发送，不会丢弃。
              {throttle.lastHitAt && (
                <>
                  <br />
                  上次被企业微信限流：{relTime(throttle.lastHitAt)}
                  {throttle.lastHitError ? `（${throttle.lastHitError}）` : ''}。
                </>
              )}
            </span>
          </div>
        )}

        <div className="option">
          <label className="option-label" htmlFor="wecom-bot-id">
            Bot ID
          </label>
          <input
            id="wecom-bot-id"
            className="input mono"
            placeholder="粘贴企业微信智能机器人 Bot ID"
            value={botId}
            onChange={(e) => setBotId(e.target.value)}
            disabled={busy}
          />
        </div>

        <div className="option">
          <label className="option-label" htmlFor="wecom-secret">
            Secret
          </label>
          <div className="row">
            <input
              id="wecom-secret"
              className="input grow mono"
              type={showSecret ? 'text' : 'password'}
              autoComplete="off"
              placeholder={
                status?.hasSecret
                  ? `已保存（${status.secretMasked ?? '****'}），留空保持不变`
                  : '粘贴企业微信智能机器人长连接 Secret'
              }
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              disabled={busy}
            />
            <button
              type="button"
              className="icon-btn"
              onClick={() => setShowSecret((v) => !v)}
              title={showSecret ? '隐藏 Secret' : '显示输入内容'}
              aria-label={showSecret ? '隐藏 Secret' : '显示输入内容'}
            >
              {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
            {status?.hasSecret && (
              <button
                type="button"
                className="btn sm danger-outline"
                onClick={() => void handleClearSecret()}
                disabled={busy}
                title="清除已加密保存的 Secret"
              >
                {clearingSecret ? <Spinner size={13} /> : <Trash2 size={13} />}
                清除密钥
              </button>
            )}
          </div>
        </div>

        <details className="help-more">
          <summary>高级：WebSocket 网关地址</summary>
          <div className="option">
            <div className="row">
              <input
                className="input grow mono"
                value={wsUrl}
                placeholder={DEFAULT_WECOM_WS_URL}
                onChange={(e) => setWsUrl(e.target.value)}
                disabled={busy}
              />
              {wsUrl.trim() !== DEFAULT_WECOM_WS_URL && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setWsUrl(DEFAULT_WECOM_WS_URL)}
                  disabled={busy}
                >
                  恢复默认
                </button>
              )}
            </div>
            <div className="muted small">默认官方地址：{DEFAULT_WECOM_WS_URL}（通常无需修改）。</div>
          </div>
        </details>

        <div className="setting">
          <div>
            <div className="setting-name">应用启动时自动连接</div>
            <div className="muted small">启动 AgentCollab 时自动建立企业微信 WebSocket 长连接，无需手动重连。</div>
          </div>
          <Toggle checked={enabled} onChange={setEnabled} disabled={busy} />
        </div>

        <div className="row wecom-actions">
          <button
            type="button"
            className={`btn ${status?.running ? 'danger-outline' : 'primary'}`}
            onClick={() => void handleToggleConnection()}
            disabled={busy}
          >
            {toggling ? <Spinner size={14} /> : <Power size={14} />}
            {status?.running ? '断开连接' : '连接企业微信'}
          </button>
          <button
            type="button"
            className={`btn ${status?.running && hasUnsavedChanges ? 'primary' : ''}`}
            onClick={() => void handleSave()}
            disabled={busy}
          >
            {saving ? <Spinner size={14} /> : <Save size={14} />}
            保存配置
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleTestPush()}
            disabled={busy || testingChat !== null || !status?.authenticated}
            title={
              status?.authenticated
                ? '向当前已绑定的活跃会话发送一条测试消息'
                : '请先连接并完成鉴权后再发送测试消息'
            }
          >
            {testingChat === '__default__' ? <Spinner size={14} /> : <Send size={14} />}
            发送测试消息
          </button>
          {hasUnsavedChanges && <span className="muted small push-right">有未保存更改</span>}
        </div>
      </section>

      {/* 卡片 2：推送偏好与安全白名单 */}
      <section className="card">
        <div className="card-title">
          <SlidersHorizontal size={16} />
          <span>推送偏好与安全策略</span>
          {hasUnsavedChanges && (
            <button
              type="button"
              className="btn primary xs push-right"
              onClick={() => void handleSave()}
              disabled={busy}
            >
              {saving ? <Spinner size={12} /> : <Save size={12} />}
              保存更改
            </button>
          )}
        </div>

        <div className="setting">
          <div>
            <div className="setting-name">默认路由项目组</div>
            <div className="muted small">仅普通模式下，未绑定的会话才会使用默认项目组。审批模式不使用默认路由。</div>
          </div>
          <select
            className="input select wecom-default-select"
            value={defaultGroupId}
            onChange={(e) => setDefaultGroupId(e.target.value)}
            disabled={busy}
          >
            <option value="">无（按会话单独绑定）</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
            {defaultGroupId && !groups.some((g) => g.id === defaultGroupId) && (
              <option value={defaultGroupId}>已删除项目组 ({defaultGroupId})</option>
            )}
          </select>
        </div>

        <div className="setting column">
          <div>
            <div className="setting-name">推送模式</div>
            <div className="muted small">控制从 AgentCollab 实时推送到企业微信的消息详略程度。</div>
          </div>
          <div className="wecom-mode-grid" role="radiogroup" aria-label="推送模式">
            <button
              type="button"
              role="radio"
              aria-checked={pushMode === 'summary'}
              className={`wecom-mode-opt ${pushMode === 'summary' ? 'active' : ''}`}
              onClick={() => setPushMode('summary')}
              disabled={busy}
            >
              <span className="wecom-mode-title">精简模式</span>
              <span className="muted small">成员发言 + 提问 + 结单</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={pushMode === 'full'}
              className={`wecom-mode-opt ${pushMode === 'full' ? 'active' : ''}`}
              onClick={() => setPushMode('full')}
              disabled={busy}
            >
              <span className="wecom-mode-title">详细模式</span>
              <span className="muted small">含耗时、任务开始与电脑端同步</span>
            </button>
          </div>
        </div>

        <div className="setting">
          <div>
            <div className="setting-name">推送成员发言 (turn.end)</div>
            <div className="muted small">AI 员工完成每一轮工作后，将发言结论实时同步到对应企业微信群/私聊。</div>
          </div>
          <Toggle checked={pushTurns} onChange={setPushTurns} disabled={busy} />
        </div>

        <div className="setting">
          <div>
            <div className="setting-name">推送决策提问 (ask)</div>
            <div className="muted small">普通模式请在本机答复。审批专用模式只接受流水线计划批准或取消，暂停群同步和历史回放。</div>
          </div>
          <Toggle checked={pushAsks} onChange={setPushAsks} disabled={busy} />
        </div>

        <div className="setting">
          <div>
            <div className="setting-name">推送任务状态与结果</div>
            <div className="muted small">任务完成、失败、取消或监工验收结单时自动推送结果摘要。</div>
          </div>
          <Toggle checked={pushTaskStatus} onChange={setPushTaskStatus} disabled={busy} />
        </div>

        <div className="setting column">
          <div>
            <div className="setting-name">允许下指令的 UserID 白名单</div>
            <div className="muted small">多个企业微信 UserID 用中英文逗号分隔。普通模式下留空表示不限制发送人；审批模式下必须明确列出审批人。</div>
          </div>
          <div className="row">
            <ShieldCheck size={15} className="muted" />
            <input
              className="input grow mono"
              placeholder="如 zhangsan, lisi"
              value={allowedUserIdsText}
              onChange={(e) => setAllowedUserIdsText(e.target.value)}
              disabled={busy}
            />
          </div>
        </div>
        <div className="setting column">
          <div>
            <label className="setting-name" htmlFor="wecom-approval-chat-ids">审批会话 ChatID（可选）</label>
            <div className="muted small">
              留空并保存即关闭审批模式。填写一个或多个 ChatID 并保存后，机器人将全局切换为仅审批模式，普通指令和消息派发停用。
            </div>
            <div className="muted small">
              请先填写上方的发送人白名单，并在下方「已发现的企业微信会话 & 群绑定」中为每个审批会话单独绑定项目组。默认路由不能替代绑定。
            </div>
          </div>
          <div className="row">
            <MessageSquare size={15} className="muted" />
            <input
              id="wecom-approval-chat-ids"
              className="input grow mono"
              placeholder="多个 ChatID 用中英文逗号分隔，留空关闭"
              value={approvalChatIdsText}
              onChange={(e) => setApprovalChatIdsText(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="muted small">
            仅向指定会话发送审批通知，只含基本信息，不含计划正文。白名单内的审批人须在 5 分钟内在原会话回复{' '}
            <code>/approve &lt;token&gt;</code> 批准流水线计划，或 <code>/cancel &lt;token&gt;</code> 取消。请将 &lt;token&gt; 替换为通知中的令牌。
          </div>
          {approvalChatIds.length > 0 && !parseIdList(allowedUserIdsText).length && (
            <div className="banner info small" role="status">请先填写审批人的企业微信 UserID 白名单。</div>
          )}
          {status && approvalChatIds.some((id) => !status.chatBindings?.[id]) && (
            <div className="banner info small" role="status">部分审批会话尚未绑定项目组，请在下方检查 ChatID 和绑定关系。</div>
          )}
        </div>
      </section>

      {/* 卡片 3：项目组自动同步（企微同名群 & 目录卡片 & 历史回放） */}
      <section className="card">
        <div className="card-title">
          <FolderSync size={16} />
          <span>项目组自动同步（企微同名群 & 目录卡片 & 历史回放）</span>
          {syncedGroupCount > 0 ? (
            <span className="chip ok">
              已同步 {syncedGroupCount}/{groups.length}
            </span>
          ) : (
            <span className="chip">{groups.length} 个项目组</span>
          )}
          {hasUnsavedChanges && (
            <button
              type="button"
              className="btn primary xs push-right"
              onClick={() => void handleSave()}
              disabled={busy}
            >
              {saving ? <Spinner size={12} /> : <Save size={12} />}
              保存更改
            </button>
          )}
        </div>

        <div className="wecom-sync-bar">
          <button
            type="button"
            className="btn primary"
            onClick={() => void handleSyncGroups()}
            disabled={busy || syncBusy || groups.length === 0}
            title={
              groups.length === 0
                ? '请先在左侧创建一个 AgentCollab 项目组'
                : '同步全部项目组到企业微信（未保存的同步配置将先自动保存）'
            }
          >
            {syncingAll ? <Spinner size={14} /> : <RefreshCw size={14} />}
            一键同步全部项目组到企微
          </button>
          {appSyncStatus.lastSyncAt && (
            <span className="muted small tabular" title={fmtTime(appSyncStatus.lastSyncAt)}>
              上次同步：{relTime(appSyncStatus.lastSyncAt)}
            </span>
          )}
        </div>

        {lastSyncResult && (
          <div className="wecom-sync-result">
            <div className="wecom-sync-result-head">
              <span className={`chip ${lastSyncResult.ok ? 'ok' : 'warn'}`}>{lastSyncResult.ok ? '同步完成' : '部分异常'}</span>
              <span className="wecom-sync-result-summary">{lastSyncResult.summary || lastSyncResult.error || '同步执行结束'}</span>
              <button
                type="button"
                className="icon-btn push-right"
                onClick={() => setLastSyncResult(null)}
                title="收起同步结果"
                aria-label="收起同步结果"
              >
                <X size={14} />
              </button>
            </div>
            {(lastSyncResult.items?.length ?? 0) > 0 && (
              <div className="wecom-sync-result-list">
                {(lastSyncResult.items ?? []).map((item, idx) => {
                  const badge = SYNC_ACTION_BADGE[item.action] ?? { label: item.action, cls: 'cx-simple' };
                  return (
                    <div key={`${item.groupId}-${idx}`} className="wecom-sync-result-item">
                      <b>{item.groupName}</b>
                      <span className={`chip ${badge.cls}`}>{badge.label}</span>
                      {item.chatId && (
                        <code className="small ellipsis" title={item.chatId}>
                          {item.chatId}
                        </code>
                      )}
                      {typeof item.replayedCount === 'number' && item.replayedCount > 0 && (
                        <span className="muted small tabular">回放 {item.replayedCount} 条</span>
                      )}
                      {item.error && <span className="danger small">{item.error}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {appSyncStatus.lastSyncError && (
          <div className="banner error small">
            <CircleAlert size={15} />
            <span>{appSyncStatus.lastSyncError}</span>
          </div>
        )}

        <div className="setting">
          <div>
            <div className="setting-name">项目组变动时自动推送目录卡片到企微</div>
            <div className="muted small">
              新建、改名或删除项目组时，自动向已知企微会话推送可点击切换的项目组目录卡片（纯智能机器人即可使用 · 方案 B）。
            </div>
          </div>
          <Toggle checked={autoPushCatalog} onChange={setAutoPushCatalog} disabled={busy} />
        </div>

        <div className="setting">
          <div>
            <div className="setting-name">同步/绑定时自动回放最近 N 条历史消息</div>
            <div className="muted small">
              同步建群或绑定会话时自动补发最近对话摘要，方便在企业微信中立即接续上下文（范围 0–30，填 0 表示不自动回放）。
            </div>
          </div>
          <div className="wecom-replay-input">
            <input
              type="number"
              min={0}
              max={30}
              step={1}
              className="input num mono"
              value={replayHistoryCountText}
              onChange={(e) => setReplayHistoryCountText(e.target.value)}
              onBlur={() => setReplayHistoryCountText(String(parseReplayCountText(replayHistoryCountText)))}
              disabled={busy}
              aria-label="自动回放最近历史消息条数"
            />
            <span className="muted small">条</span>
          </div>
        </div>

        {/* 自建应用自动建同名群（可选 · 方案 A） */}
        <div className="wecom-appsync-box">
          <div className="setting">
            <div>
              <div className="setting-name wecom-appsync-title">
                <span>启用企微自建应用自动建群（appchat/create）</span>
                <span className="chip cx-complex">可选 · 方案 A</span>
              </div>
              <div className="muted small">
                配置企微自建应用凭据后，可自动为每个 AgentCollab 项目组创建同名企微内部群、同步改名并推送消息。
              </div>
            </div>
            <Toggle checked={appSyncEnabled} onChange={setAppSyncEnabled} disabled={busy} />
          </div>

          {appSyncEnabled && (
            <div className="wecom-appsync-body">
              <div className="option">
                <label className="option-label" htmlFor="wecom-app-corpid">
                  CorpID
                </label>
                <input
                  id="wecom-app-corpid"
                  className="input mono"
                  placeholder="填写企业微信企业 ID（CorpID，如 ww1234567890abcdef）"
                  value={appCorpId}
                  onChange={(e) => setAppCorpId(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="option">
                <label className="option-label" htmlFor="wecom-app-secret">
                  自建应用 Secret
                </label>
                <div className="row">
                  <input
                    id="wecom-app-secret"
                    className="input grow mono"
                    type={showAppSecret ? 'text' : 'password'}
                    autoComplete="off"
                    placeholder={
                      appSyncStatus.hasAppSecret
                        ? `已保存（${appSyncStatus.appSecretMasked ?? '****'}），留空保持不变`
                        : '粘贴企业微信自建应用 Secret'
                    }
                    value={appSecret}
                    onChange={(e) => setAppSecret(e.target.value)}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setShowAppSecret((v) => !v)}
                    title={showAppSecret ? '隐藏自建应用 Secret' : '显示输入内容'}
                    aria-label={showAppSecret ? '隐藏自建应用 Secret' : '显示输入内容'}
                  >
                    {showAppSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                  {appSyncStatus.hasAppSecret && (
                    <button
                      type="button"
                      className="btn sm danger-outline"
                      onClick={() => void handleClearAppSecret()}
                      disabled={busy}
                      title="清除已加密保存的自建应用 Secret"
                    >
                      {clearingAppSecret ? <Spinner size={13} /> : <Trash2 size={13} />}
                      清除密钥
                    </button>
                  )}
                </div>
              </div>

              <div className="wecom-appsync-grid">
                <div className="option">
                  <label className="option-label" htmlFor="wecom-app-members">
                    初始成员 UserID（至少 2 人，逗号分隔）
                  </label>
                  <input
                    id="wecom-app-members"
                    className="input mono"
                    placeholder="如 zhangsan, lisi"
                    value={appMemberUserIdsText}
                    onChange={(e) => setAppMemberUserIdsText(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="option">
                  <label className="option-label" htmlFor="wecom-app-owner">
                    群主 UserID（可选，默认第 1 人）
                  </label>
                  <input
                    id="wecom-app-owner"
                    className="input mono"
                    placeholder="留空默认取上方第 1 位成员"
                    value={appOwnerUserId}
                    onChange={(e) => setAppOwnerUserId(e.target.value)}
                    disabled={busy}
                  />
                </div>
              </div>

              <div className="option">
                <label className="option-label" htmlFor="wecom-app-prefix">
                  同步群名前缀（可选，如 AC·）
                </label>
                <input
                  id="wecom-app-prefix"
                  className="input"
                  placeholder="留空直接使用项目组原名；例如 AC·"
                  value={appGroupNamePrefix}
                  onChange={(e) => setAppGroupNamePrefix(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="setting">
                <div>
                  <div className="setting-name">AgentCollab 新建/改名项目组时自动同步企微群</div>
                  <div className="muted small">创建项目组时自动在企微建同名群，修改项目组名称时自动更新对应企微群名。</div>
                </div>
                <Toggle checked={appAutoCreate} onChange={setAppAutoCreate} disabled={busy} />
              </div>

              {/* 固定可信 IP 转发区（Claude Cage VPS） */}
              <div className="wecom-vps-box">
                <div className="setting">
                  <div>
                    <div className="setting-name">通过 Claude Cage VPS 固定 IP 转发企微 API</div>
                    <div className="muted small">
                      经由 Claude Cage 配置的 VPS SSH 通道访问 qyapi.weixin.qq.com，稳定获得固定公网 IP 填入企微「企业可信 IP」。
                    </div>
                  </div>
                  <Toggle
                    checked={appViaCageSsh}
                    onChange={(v) => {
                      setAppViaCageSsh(v);
                      setEgressIp('');
                      setEgressIpSource(null);
                    }}
                    disabled={busy}
                  />
                </div>

                <div className="wecom-ip-bar">
                  <span className="wecom-ip-pill">
                    <Globe size={14} className="muted" />
                    <span className="muted">可信出口 IP：</span>
                    {displayEgressIp ? (
                      <>
                        <code className="wecom-ip-code mono">{displayEgressIp}</code>
                        {egressIpSourceLabel && <span className="chip cx-standard">{egressIpSourceLabel}</span>}
                      </>
                    ) : (
                      <span className="muted small">尚未检测（点击右侧探测）</span>
                    )}
                  </span>
                  <div className="wecom-chat-actions push-right">
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => void handleDetectEgressIp()}
                      disabled={detectingIp || busy}
                      title={appViaCageSsh ? '通过 Claude Cage VPS 探测固定公网出口 IP' : '探测当前本机公网出口 IP'}
                    >
                      {detectingIp ? <Spinner size={12} /> : <RefreshCw size={12} />}
                      检测出口 IP
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => void handleCopyEgressIp()}
                      disabled={!displayEgressIp}
                      title="复制可信 IP 到剪贴板，可直接粘贴到企微自建应用「企业可信 IP」"
                    >
                      {copiedIp ? <Check size={12} /> : <Copy size={12} />}
                      复制可信 IP
                    </button>
                  </div>
                </div>

                <details className="help-more">
                  <summary>高级：企微开放平台 API 基地址</summary>
                  <div className="option">
                    <div className="row">
                      <input
                        className="input grow mono"
                        value={appApiBaseUrl}
                        placeholder={DEFAULT_WECOM_API_BASE_URL}
                        onChange={(e) => setAppApiBaseUrl(e.target.value)}
                        disabled={busy}
                      />
                      {appApiBaseUrl.trim() !== DEFAULT_WECOM_API_BASE_URL && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setAppApiBaseUrl(DEFAULT_WECOM_API_BASE_URL)}
                          disabled={busy}
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                    <div className="muted small">默认官方地址：{DEFAULT_WECOM_API_BASE_URL}（使用自建反代时可修改）。</div>
                  </div>
                </details>
              </div>

              <div className="banner info small">
                <Info size={15} />
                <span>
                  自动建群后即可自动往企微同名群推消息；想在群里给 Agent 下指令，只需在企微打开该群把智能机器人拉进去一次（无需再{' '}
                  <code>/bind</code>）。
                </span>
              </div>
            </div>
          )}
        </div>

        {/* AgentCollab 已有项目组同步对照表 */}
        <div className="wecom-group-sync-section">
          <div className="wecom-group-sync-head">
            <Users size={15} />
            <span>AgentCollab 已有项目组同步对照表</span>
            <span className="chip">{groups.length}</span>
          </div>

          {groups.length === 0 ? (
            <div className="muted small">暂无 AgentCollab 项目组；创建项目组后会在此自动列出并支持一键同步与历史回放。</div>
          ) : (
            <div className="wecom-chat-list">
              {groups.map((g) => {
                const synced = appSyncStatus.syncedGroups[g.id];
                const boundChats = groupBindingsMap.get(g.id) ?? [];
                const isRowSyncing = syncingGroupId === g.id;
                const isRowReplaying = replayingGroupId === g.id;
                return (
                  <div key={g.id} className="wecom-chat-row">
                    <div className="wecom-chat-main">
                      <div className="wecom-chat-head">
                        <b className="ellipsis">{g.name}</b>
                        <span className="muted small">{g.members.length} 名成员</span>
                        {synced ? (
                          <span className="chip ok">已同步企微群</span>
                        ) : boundChats.length > 0 ? (
                          <span className="chip cx-standard">已绑定企微会话</span>
                        ) : (
                          <span className="chip cx-simple">未同步</span>
                        )}
                      </div>
                      <div className="muted small wecom-sync-meta">
                        {synced ? (
                          <>
                            <code className="small ellipsis" title={synced.chatId}>
                              {synced.chatId}
                            </code>
                            {synced.syncedAt > 0 && (
                              <span title={fmtTime(synced.syncedAt)}>同步于 {relTime(synced.syncedAt)}</span>
                            )}
                            {synced.name && synced.name !== g.name && <span>· 企微群名：{synced.name}</span>}
                          </>
                        ) : boundChats.length > 0 ? (
                          <>
                            <span>绑定会话：</span>
                            <code className="small ellipsis" title={boundChats.join(', ')}>
                              {boundChats[0]}
                            </code>
                            {boundChats.length > 1 && <span>等 {boundChats.length} 个</span>}
                          </>
                        ) : status?.defaultGroupId === g.id ? (
                          <span>当前设为默认路由项目组</span>
                        ) : (
                          <span>点击「同步」自动创建企微同名群或推送目录卡片</span>
                        )}
                      </div>
                    </div>
                    <div className="wecom-chat-actions">
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busy || syncBusy}
                        onClick={() => void handleSyncGroups(g.id)}
                        title={`同步项目组「${g.name}」到企业微信`}
                      >
                        {isRowSyncing ? <Spinner size={12} /> : <RefreshCw size={12} />}
                        同步
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busy || replayingGroupId !== null}
                        onClick={() => void handleReplayHistory(g.id, g.name)}
                        title={`向企业微信回放项目组「${g.name}」的最近历史对话`}
                      >
                        {isRowReplaying ? <Spinner size={12} /> : <RotateCcw size={12} />}
                        回放历史
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 卡片 4：会话发现与群绑定 */}
      <section className="card">
        <div className="card-title">
          <Link2 size={16} />
          <span>已发现的企业微信会话 & 群绑定</span>
          <span className="chip">{mergedChats.length}</span>
        </div>

        {mergedChats.length === 0 ? (
          <div className="banner info small">
            <MessageSquare size={15} />
            <span>连上后在企业微信私聊机器人或在群里 @机器人 发一句「/groups」，这里会自动出现对应会话并支持一键绑定。</span>
          </div>
        ) : (
          <div className="wecom-chat-list">
            {mergedChats.map((c) => {
              const isRowBinding = bindingChat === c.chatId;
              const isRowTesting = testingChat === c.chatId;
              const unknownBound = Boolean(c.boundGroupId && !groups.some((g) => g.id === c.boundGroupId));
              return (
                <div key={c.chatId} className="wecom-chat-row">
                  <div className="wecom-chat-main">
                    <div className="wecom-chat-head">
                      <span className={`chip ${c.chatType === 'group' ? 'cx-standard' : 'cx-simple'}`}>
                        {c.chatType === 'group' ? (
                          <>
                            <Users size={11} /> 群聊
                          </>
                        ) : c.chatType === 'single' ? (
                          <>
                            <User size={11} /> 单聊
                          </>
                        ) : (
                          '会话'
                        )}
                      </span>
                      {c.label && <b className="ellipsis">{c.label}</b>}
                      <code className="small ellipsis" title={c.chatId}>
                        {c.chatId}
                      </code>
                    </div>
                    <div className="muted small">
                      {c.lastSeenAt > 0 ? (
                        <span title={fmtTime(c.lastSeenAt)}>最近活跃：{relTime(c.lastSeenAt)}</span>
                      ) : (
                        <span>手动绑定（尚未收到会话消息）</span>
                      )}
                      {c.lastUserId && c.lastUserId !== c.chatId && c.lastUserId !== c.label && (
                        <span> · 最近发言：{c.lastUserId}</span>
                      )}
                    </div>
                  </div>
                  <div className="wecom-chat-actions">
                    <select
                      className="input select wecom-bind-select"
                      value={c.boundGroupId}
                      disabled={isRowBinding}
                      onChange={(e) => void handleBindChat(c.chatId, e.target.value)}
                      aria-label={`绑定会话 ${c.chatId} 到项目组`}
                    >
                      <option value="">未绑定（跟随默认）</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                      {unknownBound && <option value={c.boundGroupId}>已删除项目组 ({c.boundGroupId})</option>}
                    </select>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={!status?.authenticated || testingChat !== null || isRowBinding}
                      onClick={() => void handleTestPush(c.chatId)}
                      title={status?.authenticated ? '向该会话发送测试推送' : '请先连接企业微信'}
                    >
                      {isRowTesting ? <Spinner size={12} /> : <Send size={12} />}
                      测试推送
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="wecom-manual-bind">
          <span className="muted small wecom-manual-label">
            <KeyRound size={13} /> 手动添加会话 ID 绑定
          </span>
          <input
            className="input grow mono"
            placeholder="输入企业微信 chatid 或 userid"
            value={manualChatId}
            onChange={(e) => setManualChatId(e.target.value)}
            disabled={manualBinding}
          />
          <select
            className="input select wecom-bind-select"
            value={manualGroupId}
            onChange={(e) => setManualGroupId(e.target.value)}
            disabled={manualBinding}
          >
            <option value="">选择目标项目组…</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn sm"
            onClick={() => void handleManualBind()}
            disabled={manualBinding || !manualChatId.trim() || !manualGroupId}
          >
            {manualBinding ? <Spinner size={13} /> : <Plus size={13} />}
            绑定
          </button>
        </div>
      </section>

      {/* 卡片 5：折叠配置指引 & 微信指令速查 */}
      <section className="card">
        <button
          type="button"
          className="wecom-guide-head"
          onClick={() => setGuideOpen((v) => !v)}
          aria-expanded={guideOpen}
        >
          <BookOpen size={16} />
          <span>配置指引 & 微信指令速查</span>
          <span className="muted small wecom-guide-hint">智能机器人长连接 + 自建应用自动建群</span>
          <ChevronRight size={16} className={`chev push-right ${guideOpen ? 'open' : ''}`} />
        </button>

        {guideOpen && (
          <div className="wecom-guide-body">
            <div>
              <div className="option-label">1. 纯智能机器人长连接同步（方案 B · 零公网 IP / 无需回调域名）</div>
              <ol className="wecom-steps small">
                <li>
                  打开 <b>企业微信管理后台 → 智能机器人</b>，开启 <b>API 模式</b> 并选择 <b>「长连接（WebSocket）」</b>，复制{' '}
                  <b>Bot ID</b> 与 <b>Secret</b> 粘贴到上方并点击 <b>「连接企业微信」</b>。
                </li>
                <li>
                  在企微私聊机器人或在群里 <code>@机器人</code> 发送 <code>/groups</code> 或 <code>/sync</code>
                  ，即可收到可点击的项目组目录卡片，一键切换/绑定当前项目组，并可用 <code>/history [N]</code> 随时回放最近对话历史。
                </li>
              </ol>
            </div>

            <div>
              <div className="option-label">2. 自建应用自动建同名群（方案 A · 可选，自动与项目组一一对应）</div>
              <ol className="wecom-steps small">
                <li>
                  在 <b>企业微信管理后台 → 应用管理 → 自建应用</b> 新建应用，复制企业 <b>CorpID</b> 与应用 <b>Secret</b>，填入上方「自建应用自动建群」并填写至少{' '}
                  <b>2 个初始成员 UserID</b>。
                </li>
                <li>
                  若本机无固定公网 IP，勾选 <b>「通过 Claude Cage VPS 固定 IP 转发企微 API」</b>，点击 <b>「复制可信 IP」</b>{' '}
                  并粘贴到企微自建应用 → <b>企业可信 IP</b> 中保存。
                </li>
                <li>
                  点击 <b>「一键同步全部项目组到企微」</b> 即可自动为每个项目组创建同名内部群并回放历史；如需在群里给 Agent 下指令，只需在企微打开该群将智能机器人拉入一次即可（无需再{' '}
                  <code>/bind</code>）。
                </li>
              </ol>
            </div>

            <div>
              <div className="option-label">微信 / 企业微信常用指令（普通模式）</div>
              <div className="muted small">
                仅审批模式下，下表指令停用。请在收到通知的会话中于 5 分钟内发送 <code>/approve &lt;token&gt;</code> 批准流水线计划，或 <code>/cancel &lt;token&gt;</code> 取消。
              </div>
              <table className="wecom-cmd-table">
                <thead>
                  <tr>
                    <th>指令</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {SLASH_COMMANDS.map((item) => (
                    <tr key={item.cmd}>
                      <td>
                        <code>{item.cmd}</code>
                      </td>
                      <td>{item.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
