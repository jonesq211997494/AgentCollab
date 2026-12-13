import { existsSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createService, stubDriver, tempDir, tempRepo } from './helpers';
import { BatchJournal, workspace } from '../src/core/group/recovery';
import type { RecoveryCommand } from '../src/shared/types';

const services = new Set<ReturnType<typeof createService>>();
afterEach(async () => {
  for (const svc of services) await svc.shutdown();
  services.clear();
  vi.restoreAllMocks();
});

async function setup(parallel = false, pause = true, pauseAgain = false) {
  const data = tempDir(), cwd = await tempRepo();
  const calls: string[] = [];
  const workers = pauseAgain ? ['a','b','c','d'] : ['a','b','c'];
  const assign = vi.fn(() => JSON.stringify({action:'assign',parallel,assignments:workers.map(member => ({member, instruction:'仅处理 '+member}))}));
  const driver = stubDriver('mock', { run: async o => {
    let text = '完成';
    if (o.permission === 'read') {
      text = o.model === 'lead' ? (assign.mock.calls.length ? '{"action":"finish","summary":"结束"}' : assign()) : '{"skills":[],"notes":[]}';
    } else {
      calls.push(o.model!);
      if ((pause && o.model === 'b') || (pauseAgain && o.model === 'c')) {
        await new Promise<void>(resolve => { if (o.signal.aborted) resolve(); else o.signal.addEventListener('abort',()=>resolve(),{once:true}); });
        return {ok:false, text:'', cancelled:true};
      }
      writeFileSync(join(cwd,o.model!+'.txt'),'success');
    }
    o.onEvent({type:'text',text});
    return {ok:true,text};
  }});
  const start = () => { const svc = createService(data,{mock:driver},[]); services.add(svc); return svc; };
  let svc = start();
  const id = await svc.createGroup({name:'断点测试',cwd,style:'auto',coordinator:'lead',options:{},checkpoint:true,
    members:['lead',...workers].map(id => ({id,agent:'mock',model:id,label:id,permission:id==='lead'?'read':'edit'}))});
  const dir = join(data,'groups',id);
  const file = join(dir,'pending-batch.json');
  const restart = async (beforeLoad?: () => void) => {
    await svc.shutdown();
    services.delete(svc);
    beforeLoad?.();
    svc = start();
    await svc.getGroup(id);
  };
  const send = () => svc.sendGroupMessage(id,'完成当前批次');
  const inspect = () => svc.recovery(id,{action:'inspect'});
  const wait = async () => vi.waitFor(async () => {
    const {events,summary} = await svc.getGroup(id);
    expect(summary.status).toBe('idle');
    return events;
  },{timeout:12000,interval:20});
  const stop = async () => {
    await send();
    await vi.waitFor(async () => {
      const events = (await svc.getGroup(id)).events;
      const end = events.findLast(e => e.type === 'group.task');
      if (end?.type === 'group.task' && end.state === 'failed') throw new Error(end.error);
      expect(calls).toContain('b');
      if (parallel) {
        const rows = JSON.parse(readFileSync(file,'utf8')).data.assignments;
        expect(rows.find((r: {pid:string}) => r.pid === 'a').state).toBe('done');
      }
    },{timeout:8000,interval:20});
    await restart();
    const view = await inspect();
    expect(view).not.toBeNull();
    expect(view?.blocked).toBeUndefined();
    const resume: RecoveryCommand = {action:'resume',confirmed:true,revision:view!.revision,skipUncertain:['b']};
    return {view:view!,resume};
  };
  return {get svc(){ return svc; },data,dir,cwd,id,calls,assign,file,restart,send,inspect,wait,stop};
}

it('重启后只恢复待执行项，已完成和确认跳过项不重做，双击只能成功一次',async () => {
  const t = await setup();
  const {view,resume} = await t.stop();
  expect(view.assignments.map(a=>a.state)).toEqual(['done','uncertain','pending']);
  expect(t.calls).toEqual(['a','b']);
  await expect(t.send()).rejects.toThrow('断点');
  await expect(t.svc.recovery(t.id,{...resume,skipUncertain:[]})).rejects.toThrow('逐项');
  await expect(t.svc.recovery(t.id,{...resume,revision:'old'})).rejects.toThrow('更新');
  const res = await Promise.allSettled([t.svc.recovery(t.id,resume),t.svc.recovery(t.id,resume)]);
  expect(res.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  const events = await t.wait();
  expect(events.filter(e=>e.type==='group.message')).toHaveLength(1);
  expect(events.findLast(e=>e.type==='group.task')).toMatchObject({state:'done',resumedFrom:view.taskId,accepted:false});
  expect(t.calls).toEqual(['a','b','c']);
  expect(t.assign).toHaveBeenCalledTimes(1);
  expect(await t.inspect()).toBeNull();
  expect(existsSync(t.file)).toBe(false);
  await expect(t.svc.recovery(t.id,resume)).rejects.toThrow();
},30000);

it('并发成员分别记录完成与不确定项，丢弃不会执行或回滚文件', async () => {
  const t = await setup(true);
  const {view} = await t.stop();
  expect(view.assignments[0].state).toBe('done');
  expect(view.assignments[1].state).toBe('uncertain');
  const prior = [...t.calls];
  await t.svc.recovery(t.id,{action:'discard',revision:view.revision,confirmed:true});
  expect(await t.inspect()).toBeNull();
  expect(readFileSync(join(t.cwd,'a.txt'),'utf8')).toBe('success');
  expect(t.calls).toEqual(prior);
},30000);

it.each(['worktree','identity','budget','damaged'])('拒绝不安全的恢复：%s',async kind => {
  const t = await setup();
  const {resume} = await t.stop();
  if (kind === 'worktree') writeFileSync(join(t.cwd,'a.txt'),'newdata');
  if (kind === 'identity') {
    const {config} = await t.svc.getGroup(t.id);
    await t.svc.updateGroup(t.id,{...config,members:config.members.map(m=>m.id==='c'?{...m,permission:'read'}:m)});
  }
  if (kind === 'budget') vi.spyOn(t.svc as any,'assertBudget').mockRejectedValue(new Error('已超预算'));
  if (kind === 'damaged') writeFileSync(t.file,'{');
  await expect(t.svc.recovery(t.id,resume)).rejects.toThrow();
  expect(t.calls).toEqual(['a','b']);
  expect(existsSync(t.file)).toBe(true);
},30000);

it('无法可靠保存时不启动成员回合',async () => {
  const t = await setup();
  vi.spyOn(BatchJournal.prototype,'save').mockRejectedValueOnce(new Error('模拟写入失败'));
  await t.send();
  expect((await t.wait()).findLast(e=>e.type==='group.task')).toMatchObject({state:'failed',error:'模拟写入失败'});
  expect(t.calls).toHaveLength(0);
},15000);

it('正常完成后清除账本，不留下可重放的分派',async () => {
  const t = await setup(false,false);
  const before = await workspace(t.cwd);
  await t.send();
  expect((await t.wait()).findLast(e=>e.type==='group.task')).toMatchObject({state:'done'});
  expect(t.calls).toEqual(['a','b','c']);
  expect(await workspace(t.cwd)).not.toBe(before);
  expect(existsSync(t.file)).toBe(false);
},20000);

it.each(['json','checksum'])('损坏断点只允许核对后原样隔离：%s', async kind => {
  const t = await setup();
  const {resume} = await t.stop();
  const parsed = JSON.parse(readFileSync(t.file,'utf8'));
  parsed.data.assignments[0].instruction = '不可显示的损坏内容';
  const bytes = Buffer.from(kind === 'json' ? '{不可显示的损坏内容' : JSON.stringify(parsed));
  await t.restart(() => writeFileSync(t.file,bytes));
  await expect(t.send()).rejects.toThrow('断点');
  const view = await t.inspect();
  expect(view).toMatchObject({damaged:true, assignments:[]});
  expect(JSON.stringify(view)).not.toContain('不可显示');
  await expect(t.svc.recovery(t.id,{...resume,revision:view!.revision})).rejects.toThrow('损坏');
  const discard = {action:'discard',confirmed:true,revision:view!.revision} as const;
  await t.svc.recovery(t.id,discard);
  const saved = readdirSync(t.dir).filter(name => name.endsWith('.damaged'));
  expect(saved).toHaveLength(1);
  expect(readFileSync(join(t.dir,saved[0]))).toEqual(bytes);
  expect(await t.inspect()).toBeNull();
  await expect(t.svc.recovery(t.id,discard)).rejects.toThrow();
  expect(t.calls).toEqual(['a','b']);
  await t.send();
  expect((await t.wait()).findLast(e => e.type === 'group.task')).toMatchObject({state:'done'});
},30000);

it('换过内容或变成硬链接时拒绝旧隔离确认，不接触文件', async () => {
  const t = await setup();
  await t.stop();
  writeFileSync(t.file,'{');
  const discard = {action:'discard',confirmed:true,revision:(await t.inspect())!.revision} as const;
  writeFileSync(t.file,'{{');
  await expect(t.svc.recovery(t.id,discard)).rejects.toThrow('变化');
  const revision = (await t.inspect())!.revision;
  const other = join(t.dir,'other');
  linkSync(t.file,other);
  try {
    await expect(t.inspect()).rejects.toThrow('不安全');
    await expect(t.svc.recovery(t.id,{...discard,revision})).rejects.toThrow('不安全');
    expect(readFileSync(t.file,'utf8')).toBe('{{');
    expect(readdirSync(t.dir).some(s => s.endsWith('.damaged'))).toBe(false);
  } finally { unlinkSync(other); }
},30000);

it.each(['assertBudget','checkAgentsUsable'])('等待 %s 时取消恢复，保留原断点',async method => {
  const t = await setup();
  const {resume,view} = await t.stop();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const check = vi.spyOn(t.svc as any,method).mockImplementationOnce(async () => { await gate; return []; });
  const request = t.svc.recovery(t.id,resume);
  try {
    await vi.waitFor(() => expect(check).toHaveBeenCalled(),{timeout:6000});
    await t.svc.cancelGroupTask(t.id);
  } finally { release(); }
  await expect(request).rejects.toThrow('取消恢复');
  expect(await t.inspect()).toEqual(view);
  expect(t.calls).toEqual(['a','b']);
},30000);

it('恢复确认已落盘但尚未启动时取消，保留待执行项并拒绝旧确认',async () => {
  const t = await setup();
  const {resume} = await t.stop();
  const save = BatchJournal.prototype.save;
  vi.spyOn(BatchJournal.prototype,'save').mockImplementationOnce(async function(this:BatchJournal,...args) {
    await save.apply(this,args);
    await t.svc.cancelGroupTask(t.id);
  });
  await expect(t.svc.recovery(t.id,resume)).rejects.toThrow('取消恢复');
  expect((await t.inspect())?.assignments.map(a=>a.state)).toEqual(['done','skipped','pending']);
  await expect(t.svc.recovery(t.id,resume)).rejects.toThrow('更新');
  expect(t.calls).toEqual(['a','b']);
},30000);

it.each(['shutdown','stale-idle','stale-running'])('恢复再次中断，重启后仅可人工执行最后一项：%s',async mode => {
  const t = await setup(false,true,true);
  const {resume,view} = await t.stop();
  const meta = join(t.dir,'meta.json'), events = join(t.dir,'events.jsonl');
  const previous = readFileSync(meta);
  await t.svc.recovery(t.id,resume);
  await vi.waitFor(() => expect(t.calls).toContain('c'),{timeout:6000});
  const start = (await t.svc.getGroup(t.id)).events.findLast(e=>e.type==='group.task');
  if (start?.type !== 'group.task' || start.state !== 'start') throw new Error('缺少恢复开始事件');
  await t.restart(() => {
    if (mode === 'stale-idle') {
      // Crash after the event append but before openTask is saved: replay just that persisted prefix.
      const lines = readFileSync(events,'utf8').trim().split('\n').filter(l => JSON.parse(l).seq <= start.seq);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({taskId:start.taskId,state:'start'});
      writeFileSync(events,lines.join('\n')+'\n');
      writeFileSync(meta,previous);
    } else if (mode === 'stale-running') {
      const record = JSON.parse(readFileSync(meta,'utf8'));
      record.status = 'running';
      record.state.openTask = {taskId:start.taskId,kind:start.kind,title:start.title};
      writeFileSync(meta,JSON.stringify(record));
    }
  });
  await t.restart();
  const ends = (await t.wait()).filter(e => e.type==='group.task' && e.taskId===start.taskId && e.state!=='start');
  expect(ends).toMatchObject([{state:'interrupted',resumedFrom:view.taskId}]);
  const second = (await t.inspect())!;
  expect(second.blocked).toBeUndefined();
  expect(second.assignments.map(a=>a.state)).toEqual(['done','skipped','uncertain','pending']);
  expect(t.calls).toEqual(['a','b','c']);
  await t.svc.recovery(t.id,{...resume,revision:second.revision,skipUncertain:['c']});
  expect((await t.wait()).findLast(e => e.type==='group.task')).toMatchObject({state:'done',accepted:false});
  expect(t.calls).toEqual(['a','b','c','d']);
  expect(t.assign).toHaveBeenCalledTimes(1);
},30000);

it('主动取消执行中的任务不留下可恢复的断点',async () => {
  const t = await setup();
  await t.send();
  await vi.waitFor(() => expect(t.calls).toContain('b'),{timeout:8000});
  await t.svc.cancelGroupTask(t.id);
  expect((await t.wait()).findLast(e => e.type==='group.task')).toMatchObject({state:'cancelled'});
  await t.restart();
  expect(await t.inspect()).toBeNull();
  expect(t.calls).toEqual(['a','b']);
},30000);

it('单并发队列关闭后，尚未领取的并行分派仍是 pending',async () => {
  const t = await setup(true);
  await t.svc.saveSettings({maxParallel:1});
  const {view} = await t.stop();
  expect(view.assignments.map(a=>a.state)).toEqual(['done','uncertain','pending']);
  expect(t.calls).toEqual(['a','b']);
},30000);

it.each(['branch','head','index','new','delete','rules','account','message'])('恢复前再核对 %s 变化',async kind => {
  const t = await setup();
  const {resume} = await t.stop();
  const git = (...args:string[]) => execFileSync('git',args,{cwd:t.cwd,windowsHide:true});
  if (kind==='branch') git('switch','-q','-c','changed');
  if (kind==='head') git('-c','user.name=Demo','-c','user.email=demo@localhost','commit','--allow-empty','-qm','changed');
  if (kind==='index') git('add','a.txt');
  if (kind==='new') writeFileSync(join(t.cwd,'new.txt'),'new');
  if (kind==='delete') unlinkSync(join(t.cwd,'a.txt'));
  if (kind==='rules') vi.spyOn((t.svc as any).groupHost,'rulesFor').mockResolvedValue('不同的项目规则');
  if (kind==='account') vi.spyOn((t.svc as any).groupHost.accounts,'current').mockReturnValue({id:'other'});
  if (kind==='message') await t.restart(() => {
    const file = join(t.dir,'events.jsonl');
    const text = readFileSync(file,'utf8').trim();
    const rows = text.split('\n').map(line => JSON.parse(line));
    const next = {...rows.find(e=>e.type==='group.message'),msgId:'later',seq:rows.at(-1).seq+1};
    writeFileSync(file,text+'\n'+JSON.stringify(next)+'\n');
  });
  expect((await t.inspect())?.blocked).toBeTruthy();
  await expect(t.svc.recovery(t.id,resume)).rejects.toThrow();
  expect(t.calls).toEqual(['a','b']);
},30000);
