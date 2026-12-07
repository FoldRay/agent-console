import type {ServerResponse} from 'node:http';
import {stripVTControlCharacters} from 'node:util';
import type {TaskTerminalFrame, TaskTerminalInfo, TaskTerminalLine} from '@agent-console/contracts';
import {terminal, type DemoStore} from './demo-store.ts';
import {HttpError} from './http-error.ts';

const windowSize = 200;
const windowBytes = 192 * 1024;
const maxText = 16384;

// Only render Agent-visible text and tool results. Never serialize native frames or approval payloads.
function printable(value: string): string {
  const plain = stripVTControlCharacters(value).replace(/\r\n?/g,'\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,'[REDACTED]')
    .replace(/\b(Bearer\s+)[\w./+=-]+/gi,'$1[REDACTED]')
    .replace(/((?<![\w-])["']?[\w-]*(?:api[_-]?key|(?:auth|access|refresh)[_-]?token|password|passwd|secret|authorization)["']?\s*[:=]\s*)(?:Bearer\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,'$1[REDACTED]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_\w{12,}|github_pat_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,'[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g,'$1[REDACTED]@');
  return plain.length > maxText ? plain.slice(0,maxText)+'\n…（内容已截断）' : plain;
}
const field = (value:unknown) => typeof value === 'string' ? printable(value) : '';
const systemMessages:Record<string,string> = {
  'host.started':'执行进程已启动', 'execution.resuming':'正在恢复原会话', 'session.bound':'Agent 会话已连接',
  'controller.acquired':'调度器已接入', 'controller.disconnected':'调度器连接已断开',
  'approval.evidence':'审批已生效', 'approval.closed':'审批已关闭', 'execution.cancel_requested':'已请求取消',
};
function outputLine(event:Record<string,unknown> & {seq:number}): TaskTerminalLine | null {
  const seq = event.seq, type = field(event.type);
  const line = (kind:TaskTerminalLine['kind'],text:string) => ({seq,kind,text});
  switch (type) {
    case 'observation.notice': return null; // Method-only notifications carry no displayable output.
    case 'agent.message': return line('agent',field(event.text));
    case 'tool.started': {
      const tool = field(event.tool);
      if (tool === 'command') return line('tool','$ '+field(event.command));
      const label = ({read:'读取',write:'写入',edit:'修改'} as Record<string,string>)[tool] ?? tool;
      return line('tool',label+' '+field(event.path));
    }
    case 'tool.finished': {
      const status = field(event.status);
      const summary = typeof event.exitCode === 'number' ? '退出码 '+event.exitCode :
        ({completed:'工具执行完成',failed:'工具执行失败',declined:'工具请求已拒绝'} as Record<string,string>)[status] ?? '工具状态 '+status;
      const output = field(event.output);
      return line('output',summary+(output?'\n'+output:'')+(event.outputTruncated?'\n…（输出已截断）':''));
    }
    case 'skill.read': return line('tool','读取 '+field(event.path));
    case 'approval.requested': return line('status','已请求审批');
    case 'execution.ended': return line('status','Agent 执行'+(({completed:'完成',interrupted:'中断',failed:'失败'} as Record<string,string>)[field(event.status)] ?? '结束'));
    case 'native.exited': return line('status','原生进程已退出'+(typeof event.code==='number'?' · 退出码 '+event.code:''));
    case 'host.failed': case 'host.stop_unknown': return line('warning',field(event.reason)||type);
    default: return line('status',systemMessages[type] ?? type);
  }
}

function unavailable(start:number,end:number,expired:boolean):TaskTerminalLine {
  const range=start===end ? String(start) : start+'–'+end;
  return {seq:start,kind:'warning',text:'第 '+range+' 条'+(expired?'输出正文已过保留期':'输出尚未采集')};
}
function* latestLines(store:DemoStore,taskId:string,attemptId:string,lastSeq:number) {
  let next=lastSeq, expiredEnd=0;
  for (const {seq,event} of store.eventHistory.newestFirst(taskId,attemptId)) {
    if (expiredEnd && (event || seq<next)) {
      yield unavailable(next+1,expiredEnd,true);
      expiredEnd=0;
    }
    if (seq<next) yield unavailable(seq+1,next,false);
    if (event) {
      const line=outputLine(event);
      if (line) yield line;
    } else if (!expiredEnd) expiredEnd=seq;
    next=seq-1;
  }
  if (expiredEnd) yield unavailable(next+1,expiredEnd,true);
  if (next>0) yield unavailable(1,next,false);
}
function recentOutput(store:DemoStore,taskId:string,attemptId:string,lastSeq:number):TaskTerminalLine[] {
  const lines:TaskTerminalLine[] = [];
  let bytes = 0;
  for (const line of latestLines(store,taskId,attemptId,lastSeq)) {
    bytes += Buffer.byteLength(line.text);
    if (bytes>windowBytes) break;
    lines.push(line);
    if (lines.length===windowSize) break;
  }
  return lines.reverse();
}

export function createTaskTerminals(store:DemoStore, sourceStatus:(deviceId:string|null)=>TaskTerminalInfo['waitingFor']) {
  const clients = new Set<ServerResponse>();
  function open(res:ServerResponse,runId:string,taskId:string,pinned:string|null) {
    let revision = '', infoKey = '', priorAttempt:string|null = null, previous:TaskTerminalLine[] = [];
    function update():TaskTerminalFrame|null {
      store.refreshProjection();
      const task = store.get(runId).tasks.find(item=>item.id===taskId);
      if (!task || task.node.api) throw new HttpError(404,'task_not_found');
      const current:string|null = task.command?.command.scope.attemptId ?? null;
      const attemptId = pinned ?? current;
      const attempt = pinned ? store.attempt(taskId,pinned) : task;
      const info:TaskTerminalInfo = {
        name:task.node.name, agent:task.executionTarget?.registrationId ?? task.node.agentId ?? '',
        workspace:task.executionTarget?.workspaceId ?? task.workspace?.workspaceId ?? null,
        attemptId,state:attempt.state,
        waitingFor:terminal.has(attempt.state) ? null : sourceStatus(task.executionTarget?.deviceId ?? null),
        incomplete:!!attemptId && store.gaps.summary(taskId,attemptId).some(gap=>gap.state!=='resolved'),
      };
      const status = JSON.stringify(info);
      const {lastSeq,eventCount} = attemptId ? store.eventSummary(taskId,attemptId) : {lastSeq:0,eventCount:0};
      const expired = attemptId ? store.eventHistory.summary(taskId,attemptId).expiredCount : 0;
      const version = JSON.stringify([attemptId,lastSeq,eventCount,expired]);
      if (status===infoKey && version===revision) return null;
      const lines = version===revision ? previous : attemptId ? recentOutput(store,taskId,attemptId,lastSeq) : [];
      const firstSeq = lines[0]?.seq ?? 0, priorLast = previous.at(-1)?.seq ?? 0;
      const overlap = lines.filter(row=>row.seq<=priorLast);
      const priorOverlap = previous.filter(row=>row.seq>=firstSeq);
      // Late backfill and retention can change an earlier row. Replace that window atomically.
      const reset = !infoKey || priorAttempt!==attemptId || version!==revision &&
        (priorOverlap.length!==overlap.length || overlap.some((row,i)=>row.seq!==priorOverlap[i]!.seq || row.text!==priorOverlap[i]!.text || row.kind!==priorOverlap[i]!.kind));
      const appended=reset ? lines : lines.filter(row=>row.seq>priorLast);
      const changed=reset || status!==infoKey || firstSeq!==(previous[0]?.seq??0) || appended.length>0;
      previous=lines; priorAttempt=attemptId; infoKey=status; revision=version;
      return changed ? {info,reset,firstSeq,lines:appended} : null;
    }
    function readFrame() {
      // The worker can commit a retry, expiration or backfill while the stream is open.
      store.db.exec('BEGIN');
      try { return update(); } finally { store.db.exec('END'); }
    }
    const initial = readFrame();
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    clients.add(res);
    res.write('retry: 1000\n'+'data: '+JSON.stringify(initial)+'\n\n');
    let lastWrite = Date.now();
    const timer = setInterval(()=>{
      if (res.destroyed || res.writableNeedDrain) return;
      try {
        const frame = readFrame();
        if (!frame && Date.now()-lastWrite<15000) return;
        res.write(frame ? 'data: '+JSON.stringify(frame)+'\n\n' : ': keepalive\n\n');
        lastWrite = Date.now();
      } catch { res.end(); }
    },650);
    timer.unref();
    res.once('close',()=>{clearInterval(timer);clients.delete(res);});
  }
  return {open, close(){for (const res of clients) res.end();}};
}
