// CLI 窗口的会话窗口模式：像聊天一样一问一答，工具调用、思考过程整理成卡片。
// 记录优先读 CLI 自己的会话文件（终端里聊的也在里面），正在处理的那条消息用实时事件显示；和终端用的是同一个会话。
import { ArrowDown, CircleAlert, FoldVertical, Hourglass, Info, KeyRound, Power, RefreshCw, SendHorizontal, Square, SquareTerminal, X } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { carryText, charsText, formatClock } from '../../../shared/accounts';
import { PERMISSION_HELP, PERMISSION_LABELS } from '../../../shared/agents';
import { canUseTerminal, type CliCarry, type CliLimit, type CliMessage, type CliPart, type CliWindow } from '../../../shared/cli';
import type { AgentId, PermissionLevel } from '../../../shared/types';
import { call, cleanError } from '../api';
import { cancelChat, loadChat, patchCliWindow, sendChat, useCli } from '../cli';
import { loadAccounts, openAuthDialog, switchAgentAccount, toast, useStore } from '../store';
import { limitMessage, type Part, type TurnView } from '../timeline';
import { Markdown } from './Markdown';
import { ReasoningBlock, ToolGroup, groupParts } from './Timeline';
import { AgentAvatar, CopyButton, Spinner, fmtClock, fmtDuration, useNow } from './ui';

function toParts(parts: CliPart[]): Part[] {
  return parts.map((p) => (p.kind === 'text' || p.kind === 'reasoning' ? { ...p, open: false } : p));
}

function userText(m: CliMessage): string {
  return m.parts
    .filter((p): p is Extract<CliPart, { kind: 'text' }> => p.kind === 'text')
    .map((p) => p.text)
    .join('\n\n');
}

function UserBubble({ text, ts }: { text: string; ts?: number }) {
  return (
    <div className="msg-row">
      <div className="msg-bubble">
        {ts ? <div className="msg-meta">你 · {fmtClock(ts)}</div> : null}
        <div className="msg-text">{text}</div>
      </div>
    </div>
  );
}

const AssistantBlock = memo(function AssistantBlock({
  agent,
  name,
  model,
  ts,
  parts,
  running,
  elapsed,
}: {
  agent: AgentId;
  name: string;
  model?: string;
  ts?: number;
  parts: Part[];
  running?: boolean;
  elapsed?: number;
}) {
  const groups = groupParts(parts);
  const text = parts
    .filter((p) => p.kind === 'text')
    .map((p) => (p.kind === 'text' ? p.text : ''))
    .join('\n\n');
  return (
    <div className="cli-msg">
      <AgentAvatar agent={agent} size={26} name={name} />
      <div className="cli-msg-main">
        <div className="cli-msg-head">
          <b>{name}</b>
          {model && <span className="chip">{model}</span>}
          {ts ? <span className="muted small">{fmtClock(ts)}</span> : null}
          {running && (
            <span className="muted small cli-msg-running">
              <Spinner size={12} /> {fmtDuration(elapsed)}
            </span>
          )}
          {!running && text && <CopyButton text={text} label="" className="push-right" />}
        </div>
        <div className="cli-msg-body">
          {groups.length === 0 && running && <div className="turn-waiting muted">正在思考…</div>}
          {groups.map((g, i) => {
            if (Array.isArray(g)) return <ToolGroup key={`g${i}`} parts={g} />;
            if (g.kind === 'text') return <Markdown key={i} text={g.text} />;
            if (g.kind === 'reasoning') return <ReasoningBlock key={i} text={g.text} />;
            if (g.kind === 'log')
              return (
                <div key={i} className={`turn-log ${g.level}`}>
                  {g.text}
                </div>
              );
            return null;
          })}
        </div>
      </div>
    </div>
  );
});

/** 一串消息（会话窗口、历史会话的预览共用） */
export const CliMessages = memo(function CliMessages({ messages, agent, name }: { messages: CliMessage[]; agent: AgentId; name: string }) {
  return (
    <>
      {messages.map((m, i) => {
        if (m.role === 'user') {
          const text = userText(m);
          return text ? <UserBubble key={i} text={text} ts={m.ts} /> : null;
        }
        return <AssistantBlock key={i} agent={agent} name={name} model={m.model} ts={m.ts} parts={toParts(m.parts)} />;
      })}
    </>
  );
});

/** 正在处理（或者刚处理完、还没重新读记录）的那条消息 */
function LiveTurn({ turn, name, now }: { turn: TurnView; name: string; now: number }) {
  const running = turn.state === 'running';
  const parts = useMemo(() => {
    if (running) return turn.parts;
    const out = turn.parts.slice();
    if (!out.some((p) => p.kind === 'text') && turn.text) out.push({ kind: 'text', text: turn.text, open: false });
    if (turn.state === 'cancelled') out.push({ kind: 'log', level: 'warn', text: '已停止' });
    else if (turn.state === 'failed' && turn.limit) out.push({ kind: 'log', level: 'warn', text: limitMessage(turn) });
    else if (turn.state === 'failed' && turn.error) out.push({ kind: 'log', level: 'error', text: turn.error });
    return out;
  }, [turn, running]);
  return (
    <>
      <UserBubble text={turn.prompt} ts={turn.startTs} />
      <AssistantBlock
        agent={turn.agent}
        name={name}
        model={turn.model}
        ts={turn.startTs}
        parts={parts}
        running={running}
        elapsed={running ? now - turn.startTs : turn.durationMs}
      />
    </>
  );
}

/** 每个窗口没发出去的草稿（切到别的窗口再回来还在） */
const drafts = new Map<string, string>();

/**
 * 最后一条消息因为账号的额度用完了没发成：一键换个账号把它再发一次（会话跟着带过去）。
 * 已经换过账号了（在别处换了）就直接用现在的账号再发；没有别的账号时去「登录与 API」加一个。
 * 打开了「自动换账号」、已经换号重发了的，只说明一下。记在窗口上：重新读记录、重开程序后都还在，你再发消息或者关掉时才清掉。
 */
/** 换了账号接着聊：会话是怎么带到新账号的、精简掉了多少 */
function CarryBanner({ w, carry }: { w: CliWindow; carry: CliCarry }) {
  const to = carry.to ? `「${carry.to}」` : '新账号';
  const s = carry.stats;
  const text =
    carry.how === 'resume'
      ? `换到${to}接着这个会话：${carryText(s)}。`
      : `换到${to}：${w.agentName} 接不上原来的会话，开了新会话，把之前对话的精简记录（约 ${charsText(s.after)}${
          s.masked ? `，较早的 ${s.masked} 条工具输出没带` : ''
        }）附在了这条消息前面。`;
  return (
    <div className="banner info cli-chat-banner carry-banner" data-carry-banner={carry.how}>
      <FoldVertical size={16} />
      <div className="limit-banner-row">
        <span>{text}</span>
        <button
          className="btn sm ghost push-right"
          title="关掉这条提示"
          aria-label="关掉这条提示"
          onClick={() => void patchCliWindow(w.id, { clearCarry: true })}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

function LimitBanner({ w, limit, busy }: { w: CliWindow; limit: CliLimit; busy: boolean }) {
  const info = useStore((s) => s.accounts[w.agent]);
  const [doing, setDoing] = useState<string>();
  useEffect(() => {
    void loadAccounts(w.agent);
  }, [w.agent, limit.at]);
  const close = () => void patchCliWindow(w.id, { clearLimit: true });
  const who = limit.accountName ? `「${limit.accountName}」` : '账号';
  const closeBtn = (
    <button className="btn sm ghost push-right" title="关掉这条提示" aria-label="关掉这条提示" onClick={close}>
      <X size={13} />
    </button>
  );

  if (limit.switchedTo) {
    return (
      <div className="banner info cli-chat-banner limit-banner" data-limit-banner="auto">
        <Hourglass size={16} />
        <div className="limit-banner-row">
          <span>
            {who}的额度用完了，自动换成「{limit.switchedTo}」把这条消息又发了一次（「登录与 API」里打开了额度用完时自动换）。
          </span>
          {closeBtn}
        </div>
      </div>
    );
  }
  if (busy) return null;

  const list = info?.accounts ?? [];
  const active = list.find((a) => a.active);
  const ready = active && active.id !== limit.accountId && !active.limited && active.loggedIn !== false ? active : undefined;
  const others = ready ? [] : list.filter((a) => a.id !== limit.accountId && !a.limited && a.loggedIn !== false).slice(0, 3);
  const resets = limit.resetsAt && limit.resetsAt > Date.now() ? limit.resetsAt : undefined;

  const resend = async (accountId?: string) => {
    if (doing || busy) return;
    setDoing(accountId ?? 'active');
    try {
      if (accountId && accountId !== active?.id && !(await switchAgentAccount(w.agent, accountId))) return;
      await sendChat(w.id, limit.prompt);
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setDoing(undefined);
    }
  };

  let text: string;
  if (ready) text = `${who}的额度用完了，${w.agentName} 现在用的是「${ready.name}」：用它把这条消息再发一次，接着刚才的会话做。`;
  else if (others.length) text = `${who}的额度用完了。换个账号把这条消息再发一次，接着刚才的会话做。`;
  else if (list.length < 2)
    text = `${who}的额度用完了${resets ? `，预计 ${formatClock(resets)} 恢复` : ''}。在「登录与 API」里再加一个账号并登录，就能一键换过去接着做。`;
  else text = `${who}的额度用完了，别的账号现在也用不了（没登录，或者额度也用完了）。在「登录与 API」里登录一下，再点「重新检查」。`;

  return (
    <div className="banner warn cli-chat-banner limit-banner" data-limit-banner>
      <Hourglass size={16} />
      <div>
        {text}
        {(ready || others.length > 0) && resets && <span className="muted">（也可以等到 {formatClock(resets)} 额度恢复后再发）</span>}
        <div className="cli-banner-actions">
          {ready && (
            <button className="btn sm primary" disabled={Boolean(doing)} onClick={() => void resend()}>
              {doing ? <Spinner size={12} /> : <RefreshCw size={13} />}
              用「{ready.name}」再发一次
            </button>
          )}
          {others.map((a, i) => (
            <button
              key={a.id}
              className={`btn sm${i === 0 ? ' primary' : ''}`}
              disabled={Boolean(doing)}
              onClick={() => void resend(a.id)}
              data-switch-account={a.name}
            >
              {doing === a.id ? <Spinner size={12} /> : <RefreshCw size={13} />}
              换成「{a.name}」再发一次
            </button>
          ))}
          <button className="btn sm" onClick={() => openAuthDialog(w.agent)}>
            <KeyRound size={13} />
            登录与 API
          </button>
          {!ready && !others.length && list.length >= 2 && (
            <button className="btn sm" onClick={() => void loadAccounts(w.agent)}>
              <RefreshCw size={13} />
              重新检查
            </button>
          )}
          {closeBtn}
        </div>
      </div>
    </div>
  );
}

function ChatComposer({ w, busy }: { w: CliWindow; busy: boolean }) {
  const [text, setTextState] = useState(() => drafts.get(w.id) ?? '');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [model, setModel] = useState(w.model ?? '');
  const composing = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const termRunning = w.term === 'running';

  const setText = (v: string) => {
    setTextState(v);
    if (v) drafts.set(w.id, v);
    else drafts.delete(w.id);
  };

  useEffect(() => {
    if (!busy) setStopping(false);
  }, [busy]);
  useEffect(() => setModel(w.model ?? ''), [w.model]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending || busy || termRunning) return;
    setSending(true);
    try {
      await sendChat(w.id, t);
      setText('');
    } catch (e) {
      toast(cleanError(e), 'error');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };
  const stop = async () => {
    setStopping(true);
    await cancelChat(w.id);
  };
  const saveModel = () => {
    const m = model.trim();
    if (m !== (w.model ?? '')) void patchCliWindow(w.id, { model: m });
  };

  const sid = w.sessionId;
  const hint = termRunning
    ? `终端里的 ${w.agentName} 还在运行，先结束它才能在这里发消息`
    : busy
      ? `${w.agentName} 正在回复…`
      : sid
        ? `接着会话 ${sid.slice(0, 8)} 聊${canUseTerminal(w.agent) ? '（和终端里是同一个会话）' : ''}`
        : '第一条消息会开一个新的会话';

  return (
    <div className="composer cli-composer">
      {w.limit && !termRunning && <LimitBanner w={w} limit={w.limit} busy={busy} />}
      {w.carry && !termRunning && <CarryBanner w={w} carry={w.carry} />}
      {termRunning && (
        <div className="banner warn cli-chat-banner">
          <SquareTerminal size={16} />
          <div>
            终端里的 {w.agentName} 还在运行。同一个会话不能两边同时用：先在终端里退出它（或者结束终端），再在这里发消息；终端里聊的内容退出后会出现在这里。
            <div className="cli-banner-actions">
              <button className="btn sm" onClick={() => void patchCliWindow(w.id, { view: 'terminal' })}>
                <SquareTerminal size={13} />
                切到终端
              </button>
              <button
                className="btn sm danger-outline"
                onClick={() => void call('cliStop', w.id).catch((e: unknown) => toast(cleanError(e), 'error'))}
              >
                <Power size={13} />
                结束终端
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="composer-box">
        <textarea
          ref={ref}
          className="composer-input"
          rows={2}
          value={text}
          placeholder={`给 ${w.agentName} 发消息…`}
          onChange={(e) => setText(e.target.value)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onKeyDown={(e) => {
            // 输入法正在选字时的回车不算发送
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !composing.current && e.keyCode !== 229) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {busy ? (
          <button className="btn danger-outline" onClick={() => void stop()} disabled={stopping}>
            {stopping ? <Spinner size={15} /> : <Square size={14} />}
            停止
          </button>
        ) : (
          <button className="btn primary" onClick={() => void send()} disabled={!text.trim() || sending || termRunning}>
            {sending ? <Spinner size={15} /> : <SendHorizontal size={15} />}
            发送
          </button>
        )}
      </div>
      <div className="cli-composer-foot">
        <span className="muted small">{hint} · Enter 发送，Shift + Enter 换行</span>
        <span className="cli-composer-opts">
          <label title={PERMISSION_HELP[w.permission]}>
            权限
            <select
              className="input select sm"
              value={w.permission}
              disabled={busy}
              onChange={(e) => void patchCliWindow(w.id, { permission: e.target.value as PermissionLevel })}
            >
              {(['read', 'edit', 'full'] as const).map((p) => (
                <option key={p} value={p} title={PERMISSION_HELP[p]}>
                  {PERMISSION_LABELS[p]}
                </option>
              ))}
            </select>
          </label>
          <label title="留空用 agent 的默认设置">
            模型
            <input
              className="input sm"
              value={model}
              placeholder="默认"
              disabled={busy}
              spellCheck={false}
              onChange={(e) => setModel(e.target.value)}
              onBlur={saveModel}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          </label>
        </span>
      </div>
    </div>
  );
}

export function CliChatView({ w }: { w: CliWindow }) {
  const id = w.id;
  const chat = useCli((s) => s.chats[id]);
  const t = chat?.transcript;
  const live = chat?.live;
  const liveTurns = useMemo(
    () => (live ? live.items.flatMap((it) => (it.kind === 'turn' && live.turns[it.turnId] ? [live.turns[it.turnId]] : [])) : []),
    [live],
  );
  const running = liveTurns.some((x) => x.state === 'running');
  const busy = w.busy || running;
  const now = useNow(running);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    void loadChat(id);
  }, [id]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setShowJump(true);
  }, [t, live]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (stick.current) setShowJump(false);
  };
  const jump = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setShowJump(false);
  };

  const empty = t && t.messages.length === 0 && liveTurns.length === 0;
  return (
    <div className="cli-chat">
      <div className="timeline-wrap">
        <div className="timeline" ref={scrollRef} onScroll={onScroll}>
          {!t && !chat?.error && (
            <div className="muted cli-loading">
              <Spinner size={14} /> 正在读取会话记录…
            </div>
          )}
          {chat?.error && (
            <div className="note-row error">
              <CircleAlert size={14} />
              <span>
                读取会话记录失败：{chat.error}{' '}
                <button className="link" onClick={() => void loadChat(id)}>
                  重试
                </button>
              </span>
            </div>
          )}
          {t && (t.messages.length > 0 || t.note) && (
            <div className="cli-source muted small">
              <span title={t.file}>
                {t.source === 'cli'
                  ? `${w.agentName} 自己存的会话记录${canUseTerminal(w.agent) ? '（在终端里聊的也在这里）' : ''}`
                  : t.source === 'app'
                    ? 'AgentCollab 记下的会话记录'
                    : ''}
                {t.truncated ? ' · 会话太长，只显示了最近的部分' : ''}
              </span>
              <button className="link small" onClick={() => void loadChat(id)} disabled={chat?.loading} title="重新读取会话记录">
                {chat?.loading ? <Spinner size={12} /> : <RefreshCw size={12} />}
                刷新
              </button>
            </div>
          )}
          {t?.note && (
            <div className="note-row info">
              <Info size={14} />
              <span>{t.note}</span>
            </div>
          )}
          {empty && (
            <div className="cli-empty">
              <b>还没有消息</b>
              <p>
                在下面输入，{w.agentName} 会在 <code>{w.cwd}</code> 里干活。
                {canUseTerminal(w.agent) ? '和终端用的是同一个会话：这里聊的，切到终端接着聊也看得到，反过来也一样。' : ''}
              </p>
            </div>
          )}
          {t && <CliMessages messages={t.messages} agent={w.agent} name={w.agentName} />}
          {liveTurns.map((turn) => (
            <LiveTurn key={turn.turnId} turn={turn} name={w.agentName} now={now} />
          ))}
        </div>
        {showJump && (
          <button className="jump-btn" onClick={jump}>
            <ArrowDown size={14} /> 跳到最新
          </button>
        )}
      </div>
      <ChatComposer w={w} busy={busy} />
    </div>
  );
}
