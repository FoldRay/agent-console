import {taskTerminalPath} from './workbench-route';
import {CodeOutlined} from '@ant-design/icons';
import {storageKey} from './draft-storage';
import {ApiTaskDetails} from './ApiTaskDetails';
import {useEffect,useRef,useState} from 'react';
import {Alert,Button,Select,Space,Spin,Typography} from 'antd';
import {HistoryOutlined,ReloadOutlined} from '@ant-design/icons';
import type {Run,Task} from './types';
import {api,date,errorText,readStorage,states,writeStorage} from './lib';
import {useAction} from './components';
import {TaskAttemptDetails} from './TaskAttemptDetails';
interface Attempt {attemptId:string;state:string;issuedAt:string|null;error:string|null}
interface AttemptsPage {items:Attempt[];nextAfterAttemptId:string|null}
type AttemptPage=Pick<Task,'nodeHistory'|'eventHistory'|'expiredRanges'|'executionEvidence'|'sourceGapSummary'|'observationGaps'|'observationRecheck'|'evidenceReview'|'evidenceClosure'|'observationSource'|'observationReceipt'|'observationSeal'|'observationIncident'|'state'|'cursor'|'command'|'input'|'error'|'sessionId'|'approvals'|'decisions'|'artifact'|'artifacts'|'events'|'approvalSources'|'manualApprovalRequired'|'recoveryRejection'> & {attemptId:string;eventCount?:number;nextSeq:number;lastSeq:number;events:NonNullable<Task['events']>};
function NativeTaskExecutionHistory({task,run,refresh}:{task:Task;run:Run;refresh:()=>Promise<void>}) {
 const {busy,perform,message}=useAction();
 const currentId=task.command?.command.scope.attemptId;
 const [selected,setSelected]=useState(''),[attempts,setAttempts]=useState<AttemptsPage|null>(null),[listError,setListError]=useState(''),[listBusy,setListBusy]=useState(false),[listRevision,setListRevision]=useState(0);
 const [page,setPage]=useState<AttemptPage|null>(null),[pageError,setPageError]=useState(''),[pageBusy,setPageBusy]=useState(false);
 const generation=useRef(0),listGeneration=useRef(0),pageRef=useRef<AttemptPage|null>(null);
 pageRef.current=page;
 const base=`/api/runs/${run.id}`,query=`taskId=${encodeURIComponent(task.id)}`;
 useEffect(()=>{
  const token=++listGeneration.current;setListBusy(true);setListError('');
  if(!currentId){setAttempts(null);setListBusy(false);return;}
  void api<AttemptsPage>(`${base}/attempts?${query}&limit=32`).then(value=>{if(token===listGeneration.current)setAttempts(value);}).catch(e=>{if(token===listGeneration.current)setListError(errorText(e));}).finally(()=>{if(token===listGeneration.current)setListBusy(false);});
  return()=>{listGeneration.current++;};
 },[base,query,currentId,task.state,listRevision]);
 const moreAttempts=async()=>{
  if(!attempts?.nextAfterAttemptId)return;const token=listGeneration.current;setListBusy(true);setListError('');
  try{const value=await api<AttemptsPage>(`${base}/attempts?${query}&limit=32&afterAttemptId=${encodeURIComponent(attempts.nextAfterAttemptId)}`);if(token===listGeneration.current)setAttempts(previous=>({items:[...(previous?.items??[]),...value.items],nextAfterAttemptId:value.nextAfterAttemptId}));}
  catch(e){if(token===listGeneration.current)setListError(errorText(e));}finally{if(token===listGeneration.current)setListBusy(false);}
 };
 const load=async(attemptId:string,after=0)=>{
  const token=++generation.current;setPageError('');setPageBusy(true);if(after===0)setPage(previous=>previous?.attemptId===attemptId?previous:null);
  try{const value=await api<AttemptPage>(`${base}/attempt?${query}&attemptId=${encodeURIComponent(attemptId)}&afterSeq=${after}&limit=64`);
   if(token===generation.current){
    if(value.attemptId!==attemptId)throw Error('event_scope_mismatch');
    if(after&&(value.eventHistory?.expiredCount??0)!==(pageRef.current?.eventHistory?.expiredCount??0)){await load(attemptId);return;}
    setPage(previous=>{
     const same=previous?.attemptId===attemptId;
     const keepPaginated=!after&&same&&(previous.eventHistory?.expiredCount??0)===(value.eventHistory?.expiredCount??0)&&previous.nextSeq>value.nextSeq;
     const events=after&&same?[...(previous.events??[]),...(value.events??[])]:keepPaginated?[...(value.events??[]),...(previous.events??[]).filter(e=>e.seq>value.nextSeq)]:value.events;
     return {...value,nextSeq:keepPaginated?Math.max(previous.nextSeq,value.nextSeq):value.nextSeq,expiredRanges:(after||keepPaginated)&&same?[...(previous.expiredRanges??[]),...(value.expiredRanges??[])]:value.expiredRanges??[],events};
    });
   }
  }catch(e){if(token===generation.current)setPageError(errorText(e));}finally{if(token===generation.current)setPageBusy(false);}
 };
 useEffect(()=>()=>{generation.current++;},[]);
 const choose=(value:string)=>{generation.current++;setSelected(value);setPage(null);setPageError('');setPageBusy(false);if(value)void load(value);};
 const recover=async()=>{
  if(!currentId)return;
  const key=`fleet-recovery-${run.id}-${task.id}-${currentId}`;
  const requestId=readStorage<string|null>(key,null)??crypto.randomUUID();writeStorage(key,requestId);
  try{
   await api(`${base}/recover`,{requestId,taskId:task.id,expectedAttemptId:currentId});
   sessionStorage.removeItem(storageKey(key));
  }catch(e){
   if((e as {definitive?:boolean})?.definitive)sessionStorage.removeItem(storageKey(key));
   throw e;
  }
  await refresh();void message.success('恢复请求已受理，正在核对并保存原执行产物');
 };
 useEffect(()=>{
  if(selected===currentId&&page?.attemptId===selected&&((task.eventHistory?.expiredCount??0)!==(page.eventHistory?.expiredCount??0)||task.nodeHistory?.state!==page.nodeHistory?.state))void load(selected);
 },[selected,currentId,task.eventHistory?.expiredCount,task.nodeHistory?.state]);
 const history=selected?attempts?.items.findIndex(a=>a.attemptId===selected):undefined;
 const {recoveryRejection:_rr,skillDeliveries:_sd,manualApprovalRequired:_mar,...baseTask}=task;
 const viewed:Task|null=!selected?task:page?.attemptId===selected?{...baseTask,...page,nodeHistory:page.nodeHistory??null,eventHistory:page.eventHistory??null,expiredRanges:page.expiredRanges??[],executionEvidence:page.executionEvidence??null,sourceGapSummary:page.sourceGapSummary??null,observationGaps:page.observationGaps??[],observationRecheck:page.observationRecheck??null,evidenceReview:page.evidenceReview??null,evidenceClosure:page.evidenceClosure??null,observationSource:page.observationSource??null,observationReceipt:page.observationReceipt??null,observationSeal:page.observationSeal??null,observationIncident:page.observationIncident??null,artifacts:page.artifacts??null,approvalSources:page.approvalSources??{},...(page.manualApprovalRequired!==undefined?{manualApprovalRequired:page.manualApprovalRequired}:{}),...(page.recoveryRejection?{recoveryRejection:page.recoveryRejection}:{}),...(selected===currentId&&task.skillDeliveries?{skillDeliveries:task.skillDeliveries}:{})}:null;
 const recheck=async()=>{
  const attemptId=selected||currentId;if(!attemptId)return;
  const key=`fleet-recheck-${run.id}-${task.id}-${attemptId}`,requestId=readStorage<string|null>(key,null)??crypto.randomUUID();writeStorage(key,requestId);
  try{
   await api(`${base}/recheck`,{requestId,taskId:task.id,attemptId});
   sessionStorage.removeItem(storageKey(key));
  }catch(e){
   if((e as {definitive?:boolean})?.definitive)sessionStorage.removeItem(storageKey(key));
   throw e;
  }
  await refresh();if(selected)await load(selected);void message.success('日志核查已受理，可在此次执行中查看进度');
 };
 useEffect(()=>{
  if(!selected||!page?.observationRecheck||!['queued','collecting'].includes(page.observationRecheck.state))return;
  const timer=setInterval(()=>void load(selected),5000);return()=>clearInterval(timer);
 },[selected,page?.observationRecheck?.state,base,query]);
 const rechecking=!!viewed?.observationRecheck&&['queued','collecting'].includes(viewed.observationRecheck.state);
 const fullEvents=selected?<Space wrap className="attempt-event-controls"><Typography.Text type="secondary">已加载 {page?.events?.length??0} / {page?.eventHistory?.availableCount??page?.eventCount??page?.lastSeq??0} 条</Typography.Text>{page&&page.nextSeq<page.lastSeq&&<Button aria-label="加载后续事件" aria-busy={pageBusy} loading={pageBusy} onClick={()=>void load(selected,page.nextSeq)}>加载后续事件</Button>}<Button disabled={pageBusy} onClick={()=>void load(selected)}>刷新此次执行</Button></Space>:currentId?<Button className="attempt-event-controls" onClick={()=>choose(currentId)}>查看完整事件</Button>:null;
 return <section className="task-execution-history" aria-label="任务执行与恢复">
  {task.recovery&&<div className="recovery-summary"><div><Typography.Text strong>{task.state==='recovering'?(task.recovery.mode==='manual'?'正在准备人工恢复':'等待自动恢复'):'恢复记录'}</Typography.Text><Typography.Paragraph type="secondary">{errorText(task.recovery.reason)} · 自动 {task.recovery.attempts} 次 · 人工 {task.recovery.manualAttempts??0} 次</Typography.Paragraph></div><div className="recovery-times">{task.state==='recovering'&&task.recovery.mode!=='manual'&&<span>下次重试 {date(task.recovery.nextRetryAt)}</span>}<span>最晚执行至 {date(task.recovery.deadline)}</span></div></div>}
  {task.state==='failed'&&<Alert type="warning" showIcon className="attempt-recovery-action" title="当前任务未完成" description={task.recoveryAction?.available?'可以在原 Session 中继续剩余工作，保留工作树和原截止时间；文件操作需要重新审批。':errorText(task.recoveryAction?.reason??'recovery_outcome_unconfirmed')} action={task.recoveryAction?.available?<Button aria-label="继续原 Session" icon={<ReloadOutlined/>} loading={busy} onClick={()=>void perform(recover)}>继续原 Session</Button>:undefined}/>}
  <div className="attempt-selector"><label htmlFor={`attempt-${task.id}`}><HistoryOutlined/> 执行记录</label><Select id={`attempt-${task.id}`} aria-label="选择执行记录" value={selected} loading={listBusy} onChange={choose} options={[{value:'',label:'当前执行 · 实时'},...(attempts?.items??[]).map((a,i)=>({value:a.attemptId,label:`第 ${i+1} 次执行 · ${states[a.state]??a.state} · ${a.issuedAt?date(a.issuedAt):'未记录时间'}`}))]}/>{attempts?.nextAfterAttemptId&&<Button loading={listBusy} onClick={()=>void moreAttempts()}>更多记录</Button>}<Button icon={<CodeOutlined/>} href={taskTerminalPath(run.id,task.id,selected||undefined)}>打开终端</Button></div>
  {listError&&<Alert type="error" title="执行列表加载失败" description={listError} action={<Button onClick={()=>setListRevision(v=>v+1)}>重试列表</Button>}/>}
  {selected&&<div className="attempt-readonly"><Typography.Text type="secondary">{history!==undefined&&history>=0?`第 ${history+1} 次执行`:'此次执行'}的只读快照 · 审批和文件均属于此次执行</Typography.Text><Button type="link" onClick={()=>choose('')}>返回当前执行</Button></div>}
  {viewed&&(selected||currentId)&&(viewed.observationIncident?.state==='open'||viewed.observationRecheck)&&<Space wrap className="attempt-event-controls"><Button aria-label={rechecking?'正在核查日志':'重新核查日志'} icon={<ReloadOutlined/>} loading={busy} disabled={rechecking||!!viewed.nodeHistory} onClick={()=>void perform(recheck)}>{rechecking?'正在核查日志':'重新核查日志'}</Button><Typography.Text type="secondary">读取本次执行已有的日志来源，不重新执行任务。</Typography.Text></Space>}
  {viewed?.nodeHistory&&<Alert type="info" showIcon title={viewed.nodeHistory.state==='released'?'节点日志来源已清理':'节点日志来源正在清理'} description="本机来源已进入保留期清理，无法再次从节点补取。平台已收到的事件、审批证据和任务结果仍可查看。"/>}
  {pageError&&<Alert type="error" title="执行详情加载失败" description={pageError} action={<Button disabled={pageBusy} onClick={()=>void load(selected,page?.nextSeq??0)}>重试详情</Button>}/>}
  {!viewed?<div className="attempt-loading">{pageBusy?<span className="node-task-loading" role="status"><Spin/><span>正在读取执行记录</span></span>:null}</div>:<TaskAttemptDetails key={selected||currentId||'pending'} task={viewed} runId={run.id} attemptId={selected||currentId} fullEvents={fullEvents}/>}
 </section>;
}

export function TaskExecutionHistory(props:{task:Task;run:Run;refresh:()=>Promise<void>}){return props.task.node.api?<ApiTaskDetails task={props.task} run={props.run}/>:<NativeTaskExecutionHistory {...props}/>;}
