import {SourceGapHistoryView} from './SourceGapHistoryView';
import {useRef,useState} from 'react';
import {Alert,Button,Collapse,Descriptions,Space,Tag,Typography} from 'antd';
import type {ObservationGapHistory,ObservationGapSummary,SourceGapSummary} from '@agent-console/contracts';
import {api,date,errorText} from './lib';
const states={open:'待补齐',repairing:'正在修复',unrecoverable:'本轮未恢复',resolved:'已补齐'};
const reasons={records_missing:'已扫描范围内仍缺少记录',repair_budget_exhausted:'本轮自动修复预算已结束',recheck_incomplete:'重新核查后仍未补齐',native_impact_unknown:'原生输出影响范围无法确认',records_restored:'实际记录已补齐'};
function GapHistory({gap,base}:{gap:ObservationGapSummary;base:string}) {
  const [page,setPage]=useState<ObservationGapHistory|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const generation=useRef(0);
  const load=async(after=0)=>{
    const token=++generation.current;setBusy(true);setError('');
    try{const value=await api<ObservationGapHistory>(`${base}&gapId=${encodeURIComponent(gap.gapId)}&afterRevision=${after}&limit=8`);
      if(token===generation.current)setPage(prior=>({...value,items:after?[...(prior?.items??[]),...value.items]:value.items}));
    }catch(e){if(token===generation.current)setError(errorText(e));}finally{if(token===generation.current)setBusy(false);}
  };
  return <section aria-label={gap.kind==='sequence'?'序号缺口历史':'原生输出异常历史'}>
    <Space wrap style={{marginBottom:12}}><Typography.Text strong>{gap.kind==='sequence'?'缺失记录':'原生输出异常'}</Typography.Text><Tag color={gap.state==='resolved'?'success':'warning'}>{states[gap.state]}</Tag><Typography.Text type="secondary">修订 {gap.revision} · {date(gap.updatedAt)}</Typography.Text></Space>
    <Typography.Paragraph>{gap.missingCount===null?'无法按序号确认范围和条数。':gap.missingCount?`当前缺少 ${gap.missingCount} 条记录，分布在 ${gap.rangeCount} 个区间。`:'此前缺少的序号已由真实记录补齐。'}</Typography.Paragraph>
    {!page&&<Button loading={busy} onClick={()=>void load()}>查看修订历史</Button>}
    {error&&<Alert type="error" title="缺口历史加载失败" description={error} action={<Button disabled={busy} onClick={()=>void load(page?.nextAfterRevision??0)}>重试</Button>}/>}
    {page&&<><Collapse size="small" items={page.items.map(item=>({key:item.revision,label:`修订 ${item.revision} · ${states[item.state]} · ${date(item.updatedAt)}`,children:<>
      <Typography.Paragraph>{reasons[item.reason]}</Typography.Paragraph>
      <Typography.Paragraph style={{maxHeight:240,overflowY:'auto',overflowWrap:'anywhere'}}>{item.ranges===null?'范围未知':item.ranges.length?`缺失序号：${item.ranges.map(([a,b])=>a===b?String(a):`${a}–${b}`).join('、')}`:'没有剩余缺失序号'}</Typography.Paragraph>
      <Descriptions size="small" column={1} items={[{key:'scan',label:'平台已扫描至',children:item.evidence.scannedThroughSeq},{key:'source',label:'来源状态修订',children:item.evidence.sourceRevision??'未收到'},{key:'first',label:'平台首次建案',children:date(item.detectedAt)}]}/>
    </>}))}/><Space wrap style={{marginTop:12}}>{page.nextAfterRevision!==null&&<Button loading={busy} onClick={()=>void load(page.nextAfterRevision!)}>更多修订</Button>}<Button disabled={busy} onClick={()=>void load()}>刷新修订</Button></Space></>}
  </section>;
}
export function ObservationGapHistoryView({runId,taskId,attemptId,gaps,sourceSummary}:{runId:string;taskId:string;attemptId:string;gaps:ObservationGapSummary[];sourceSummary:SourceGapSummary|null}) {
  const base=`/api/runs/${runId}/gaps?taskId=${encodeURIComponent(taskId)}&attemptId=${encodeURIComponent(attemptId)}`;
  return <Space orientation="vertical" size="large" style={{width:'100%'}}>
    <Typography.Paragraph type="secondary">仅记录平台实际核对到的缺口变化。“本轮未恢复”不表示来源上的记录永久不存在；后续仍可补传，任务原有结果保持不变。</Typography.Paragraph>
    {sourceSummary&&sourceSummary.receivedReports>0&&<SourceGapHistoryView base={base.replace("/gaps?","/gap-sources?")} summary={sourceSummary} gaps={gaps}/>}
    {gaps.map(gap=><GapHistory key={gap.gapId} gap={gap} base={base}/>)}
  </Space>;
}
