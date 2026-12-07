import {useState} from 'react';
import {Alert,Button,Collapse,Descriptions,Empty,Space,Tabs,Typography} from 'antd';
import type {ControlEvidenceRecord,ApprovalEvidenceRecord,ExecutionEvidenceSummary} from '@agent-console/contracts';
import {api,date,errorText} from './lib';import {CodeBlock} from './components';
export const evidenceLabel={collecting:'关键证据收集中',unsupported:'节点未提供独立证据',verified:'控制与审批已核验',unknown:'关键证据待确认',conflict:'关键证据存在冲突'};
const reasons:Record<string,string>={control_and_approvals_verified:'平台已核对执行结束、进程停止与审批转换。结果仍需通过产物校验。',source_impact_unknown:'原生输出影响或停止原因尚无法确认。',evidence_pages_missing:'还有证据材料未收齐。',platform_decision_missing:'未找到匹配的平台审批决定。',approval_outcome_unknown:'审批投递结果或关闭状态尚无法确认。',approval_native_unknown:'缺少原生 Agent 的审批应用确认。',unsupported_control_event:'包含当前核验规则尚不支持的事件。',execution_not_successful:'执行结果不满足成功条件。',session_binding_unconfirmed:'原生会话归属尚无法确认。',cancellation_recorded:'执行期间存在取消记录。',tool_outcome_unknown:'工具执行尚无对应的完成记录。'};
type Kind='control'|'approval';type Page={items:Array<ControlEvidenceRecord|ApprovalEvidenceRecord>;nextAfterSeq:number|null};
function EvidenceRecords({base,kind}:{base:string;kind:Kind}){
 const [page,setPage]=useState<Page|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const load=async(after=0)=>{setBusy(true);setError('');try{const next=await api<Page>(`${base}&kind=${kind}&afterSeq=${after}&limit=16`);setPage(old=>({...next,items:after?[...(old?.items??[]),...next.items]:next.items}));}catch(e){setError(errorText(e));}finally{setBusy(false);}};
 return <>{error&&<Alert type="error" title="证据加载失败" description={error} showIcon/>}
 {!page?<Button loading={busy} onClick={()=>void load()}>查看{kind==='control'?'控制':'审批'}记录</Button>:<>
  {!page.items.length?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该执行没有此类证据记录"/>:<Collapse size="small" items={page.items.map(record=>({key:record.seq,label:`${record.seq} · ${'kind' in record?(record.kind==='message'?'普通消息（仅保存分类）':record.eventType):record.event}`,children:'kind' in record&&record.kind==='message'?<Typography.Paragraph>独立副本仅记录该序号属于普通消息，不含正文，不代表原日志已补齐。</Typography.Paragraph>:<CodeBlock value={record}/>}))}/>}
  <Space wrap style={{marginTop:12}}>{page.nextAfterSeq!==null&&<Button loading={busy} onClick={()=>void load(page.nextAfterSeq!)}>更多证据记录</Button>}<Button disabled={busy} onClick={()=>void load()}>刷新证据记录</Button></Space>
 </>}</>;
}
export function ExecutionEvidenceView({runId,taskId,attemptId,summary}:{runId:string;taskId:string;attemptId:string;summary:ExecutionEvidenceSummary}){
 const base=`/api/runs/${encodeURIComponent(runId)}/evidence?${new URLSearchParams({taskId,attemptId})}`;
 return <section aria-label="关键证据核验"><Alert type={summary.state==='verified'?'success':summary.state==='conflict'?'error':'info'} showIcon title={evidenceLabel[summary.state]} description={summary.assessment?(reasons[summary.assessment.reason]??'证据内容或顺序未通过核验，尚不能据此确认成功。'):summary.state==='unsupported'?'本次执行没有独立证据材料，沿用原有记录核对。':'节点封存后自动同步；材料收齐后由平台核验。'}/>
  <Descriptions size="small" column={1} style={{marginTop:16}} items={[
   {key:'control',label:'序号分类与控制记录',children:`${summary.controlReceived} / ${summary.controlTotal??'尚未封存'}`},
   {key:'approval',label:'审批转换记录',children:`${summary.approvalReceived} / ${summary.approvalTotal??'尚未封存'}`},
   ...(summary.assessment?[{key:'check',label:'最近核验',children:`${date(summary.assessment.checkedAt)} · 规则 v${summary.assessment.ruleVersion}`},{key:'missing',label:'核验时缺失的过程记录',children:`${summary.assessment.missingRecords} 条`}]:[]),
  ]}/>
  {summary.pendingAck&&<Typography.Paragraph type="secondary">证据同步尚未确认，连接恢复后自动继续。</Typography.Paragraph>}
  {summary.error==='source_unavailable'&&<Typography.Paragraph type="secondary">节点暂不可达，已保存的材料仍可查看。</Typography.Paragraph>}
  <Typography.Paragraph type="secondary">这些材料独立于过程日志。核验通过不会补造日志、消除记录缺口或改写已经结束的任务结果。</Typography.Paragraph>
  <Tabs items={(['control','approval'] as const).map(kind=>({key:kind,label:kind==='control'?'控制记录':'审批记录',children:<EvidenceRecords key={`${attemptId}:${kind}`} base={base} kind={kind}/>}))}/>
 </section>;
}
