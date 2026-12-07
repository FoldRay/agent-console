import {useState} from 'react';
import {Alert,Button,Collapse,Space,Tag,Typography} from 'antd';
import type {SourceGapSummary,SourceGapHistoryPage,ObservationGapSummary} from '@agent-console/contracts';
import {api,date,errorText} from './lib';
const states={open:'待核查',repairing:'正在修复',unrecoverable:'本轮未恢复',resolved:'来源已补齐'};
export function SourceGapHistoryView({base,summary,gaps}:{base:string;summary:SourceGapSummary;gaps:ObservationGapSummary[]}) {
 const [page,setPage]=useState<SourceGapHistoryPage|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const load=async(after=0)=>{setBusy(true);setError('');try{const value=await api<SourceGapHistoryPage>(`${base}&afterSeq=${after}&limit=4`);setPage(old=>({...value,items:after?[...(old?.items??[]),...value.items]:value.items}));}catch(e){setError(errorText(e));}finally{setBusy(false);}};
 return <section aria-label="节点缺口报告"><Typography.Title level={5}>节点缺口报告</Typography.Title>
  <Typography.Paragraph type="secondary">已保存 {summary.receivedReports} / {summary.knownReports} 次来源修订{summary.pendingAck?'，等待节点确认回执':''}。下方是节点保存的变化，平台是否补齐仍以实际收到的记录为准。</Typography.Paragraph>
  {summary.error&&<Alert type="warning" showIcon title={summary.error==='source_gap_conflict'?'来源报告存在冲突':'来源报告暂未同步'} description="已保存的修订仍可查看。"/>}
  {error&&<Alert type="error" title="节点报告加载失败" description={error}/>}
  {!page?<Button loading={busy} onClick={()=>void load()}>查看节点报告</Button>:<>
   <Collapse size="small" items={page.items.map(report=>({key:report.reportSeq,label:`报告 ${report.reportSeq} · ${report.kind==='sequence'?'记录缺失':'原生输出异常'} · ${states[report.state]}`,children:<>
    <Space wrap><Tag>来源修订 {report.revision}</Tag><Typography.Text type="secondary">{date(report.updatedAt)}</Typography.Text></Space>
    <Typography.Paragraph style={{marginTop:12,overflowWrap:'anywhere',maxHeight:240,overflowY:'auto'}}>{report.ranges===null?'影响范围未知':report.ranges.length?`节点缺失序号：${report.ranges.map(([a,b])=>a===b?String(a):`${a}–${b}`).join('、')}`:'节点原有缺失序号已补齐'}</Typography.Paragraph>
    <Typography.Paragraph>{gaps.some(g=>g.kind===report.kind)?`对应下方${report.kind==='sequence'?'缺失记录':'原生输出异常'}的平台核对结果，条数不重复累计。`:'平台尚未取得该类缺口的独立核对结果。'}</Typography.Paragraph>
    <Typography.Paragraph type="secondary">{report.source.repair?`自动回查 ${report.source.repair.attempts} / 6 次。`:''}{report.recheck?` 已记录人工核查 ${report.recheck.state==='completed'?'完成':report.recheck.state==='failed'?'结束':'进行中'}。`:''}这份报告不会替代平台记录或任务结果。</Typography.Paragraph>
   </>}))}/><Space wrap style={{marginTop:12}}>{page.nextAfterSeq!==null&&<Button loading={busy} onClick={()=>void load(page.nextAfterSeq!)}>更多节点报告</Button>}<Button disabled={busy} onClick={()=>void load()}>刷新节点报告</Button></Space>
  </>}
 </section>;
}
