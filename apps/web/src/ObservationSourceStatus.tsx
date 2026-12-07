import {Alert,Descriptions,Typography} from 'antd';
import type {ObservationSourceSnapshot} from '@agent-console/contracts';
import {date} from './lib';
const phases={waiting:'等待下一次回查',reading:'正在回查历史记录',resolved:'缺口已补齐',exhausted:'本轮修复已结束'};
export function ObservationSourceStatus({snapshot}:{snapshot:ObservationSourceSnapshot}){
  const {repair,stop,loss,scannedThroughSeq}=snapshot.source;
  if(!repair&&!stop&&!loss)return null;
  const stopped=!!stop?.receipt?.stoppedAt;
  return <Alert className="global-alert" showIcon type={loss||stop||repair?.phase==='exhausted'?'warning':'info'}
    title={loss?'原生输出处理异常':repair?phases[repair.phase]:'采集故障停止处理'}
    description={<>
      <Descriptions size="small" layout="vertical" column={{xs:1,sm:2,lg:3}} items={[
        ...(loss?[{key:'loss',label:'影响范围',children:'无法确认；异常发生在原生输出处理阶段，不能按日志序号推算缺失条数'},
          {key:'detected',label:'发现时间',children:date(loss.detectedAt)}]:[]),
        ...(repair?[{key:'attempts',label:'历史回查',children:`已尝试 ${repair.attempts} / 6 次 · 已扫描至序号 ${scannedThroughSeq}`},
          {key:'deadline',label:'本轮截止',children:date(new Date(repair.deadline).toISOString())},
          ...(repair.phase==='waiting'?[{key:'retry',label:'下次回查',children:date(new Date(repair.nextRetryAt).toISOString())}]:[])]:[]),
        ...(stop?[{key:'stop',label:'故障停止',children:stopped?'原生执行已确认停止':stop.receipt?'节点已接收，等待停止确认':'待节点接收'},
          ...(stopped?[{key:'stopped',label:'停止时间',children:date(stop.receipt!.stoppedAt!)}]:[])]:[]),
        {key:'received',label:'最近收到状态',children:date(snapshot.receivedAt)},
      ]}/>
      <Typography.Paragraph type="secondary" style={{marginBottom:0}}>
        {repair?.phase==='exhausted'?'当前修复预算已结束，尚未证明缺失记录不存在。':'这里显示节点最近一次传回的修复状态。'}
        {loss?'连续收到日志也不能解除这项异常；该报告不代表已确认停止。':stop?'这是采集故障触发的停止；结果证据仍需核验。':'补传只读取原有记录，不会重新执行任务。'}
      </Typography.Paragraph>
    </>}/>;
}
