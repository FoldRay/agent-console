import {Alert,Button,Descriptions,Empty,Space,Tabs,Tag,Typography} from 'antd';
import type {Run,Task} from './types';
import {CodeBlock,Status} from './components';
import {TaskArtifactFiles} from './TaskArtifactFiles';
import {ResultReader} from './ResultReader';
import {date,errorText} from './lib';
export function ApiTaskDetails({task,run}:{task:Task;run:Run}){
 const execution=task.apiExecution,capability=task.node.api!;
 return <section aria-label="API 任务执行"><h3>{task.node.name}</h3><Space wrap><Status value={task.state}/><Tag>API · {capability.definition.name} · v{capability.revision}</Tag></Space>
  {task.error&&<Alert className="global-alert" type="warning" title={errorText(task.error)}/>}
  {execution?.cancelRequested&&<Typography.Paragraph>已请求取消；以服务返回的终态为准。</Typography.Paragraph>}
  <Descriptions column={1} size="small" items={[{key:'remote',label:'远端任务',children:execution?.jobId??'等待提交或查询确认'},{key:'time',label:'最近有效观察',children:execution?.observedAt?date(execution.observedAt):'尚无有效观察'},{key:'progress',label:'服务进度',children:execution?.progress?`${execution.progress.completed} / ${execution.progress.total}`:'服务未提供确定进度'}]}/>
  <Tabs items={[{key:'result',label:'任务产物',children:task.artifacts?<TaskArtifactFiles runId={run.id} task={task}/>:task.artifact?<><Button href={`/api/runs/${run.id}/artifact?taskId=${task.id}`}>下载产物</Button><ResultReader text={task.artifact.text}/></>:<Empty description="等待执行完成与平台归档"/>},{key:'input',label:'实际输入',children:<CodeBlock value={task.input??'尚未派发'}/>},{key:'events',label:'执行记录',children:<CodeBlock value={execution??{state:task.state}}/>}]}/>
 </section>;
}
