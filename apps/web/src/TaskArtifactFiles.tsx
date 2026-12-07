import {useEffect,useRef,useState} from 'react';
import {Alert,Button,Space,Tag,Typography} from 'antd';
import {DownloadOutlined,FileTextOutlined} from '@ant-design/icons';
import type {Task} from './types';
import {api,errorText} from './lib';
import {ResultReader} from './ResultReader';
import {CodeBlock} from './components';
interface Preview{path:string;text?:string;truncated?:boolean;bytes:number;mediaType?:string;url?:string}
const issues:Record<string,string>={missing:'未生成',path_rejected:'路径或文件类型不允许',file_limit:'文件超过8MiB',collection_limit:'输出总量超过32MiB',file_changed:'收集时文件发生变化',read_failed:'读取失败'};
const size=(bytes:number)=>bytes<1024?`${bytes} B`:bytes<1024*1024?`${(bytes/1024).toFixed(1)} KiB`:`${(bytes/1024/1024).toFixed(1)} MiB`;
export function TaskArtifactFiles({runId,task,attemptId}:{runId:string;task:Task;attemptId?:string|undefined}){
 const view=task.artifacts!;
 const [preview,setPreview]=useState<(Preview & {candidateId:string})|null>(null);
 const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState('');
 const generation=useRef(0);
 const accessible=(file:{state:string;accessState?:string})=>(file.accessState??file.state)==='available';
 const invalidPreview=!!preview&&!view.files.some(f=>f.candidateId===preview.candidateId&&accessible(f));
 const invalidRequest=!!busy&&!view.files.some(f=>f.candidateId===busy&&accessible(f));
 useEffect(()=>{
   setPreview(null);setBusy(null);setError('');
   return ()=>{generation.current++;};
 },[runId,task.id,attemptId,view.collectionId]);
 useEffect(()=>{
   if(invalidPreview)setPreview(null);
   if(invalidRequest){generation.current++;setBusy(null);}
 },[invalidPreview,invalidRequest]);
 const path=(candidateId:string)=>`/api/runs/${runId}/artifact?taskId=${task.id}&candidateId=${candidateId}${attemptId?`&attemptId=${encodeURIComponent(attemptId)}`:''}`;
 const show=async(candidateId:string)=>{const current=++generation.current;setBusy(candidateId);setError('');try{const data=await api<Preview>(path(candidateId)+'&preview=1');if(current===generation.current)setPreview({...data,candidateId,...(data.mediaType?{url:path(candidateId)+'&inline=1'}:{})});}catch(e){if(current===generation.current)setError(errorText(e));}finally{if(current===generation.current)setBusy(null);}};
 const current: Preview|null=(preview && !invalidPreview ? preview : null)??(task.artifact&&view.files.some(file=>file.path===task.artifact!.name&&accessible(file))?{path:task.artifact.name,text:task.artifact.text,truncated:task.artifact.truncated??false,bytes:task.artifact.bytes}:null);
 return <div className="task-artifact-files">
  <div className="artifact-heading"><Typography.Text strong>输出文件</Typography.Text><Typography.Text type="secondary">{view.files.filter(f=>f.state==='available').length} / {view.files.length} 已归档</Typography.Text></div>
  {view.nodeCleanup&&<Typography.Text type="secondary">{view.nodeCleanup.state==='released'?'节点暂存副本已清理；服务器归档按其保留策略提供访问。':'节点暂存副本等待清理，服务器归档不受影响。'}</Typography.Text>}
  {view.expiration&&<Alert type="info" showIcon title="输出文件已过保留期" description={view.expiration.cleanupState==='deleted'?'文件已清理；原任务结果、摘要和审批历史仍保留。':'文件已停止提供访问，后台正在清理；原任务结果不变。'}/>}
  {view.files.some(file=>file.accessState==='missing')&&<Alert type="warning" showIcon title="部分归档文件无法读取" description="文件缺失或存储异常，与保留期到期不同；请联系平台管理员检查存储。"/>}
  <div className="artifact-file-list">{view.files.map(file=><div className="artifact-file-row" key={file.candidateId}>
   <div className="artifact-file-name"><Typography.Text strong>{file.path}</Typography.Text><Space size="small" wrap><Typography.Text type="secondary">{size(file.bytes)}</Typography.Text><Tag>{file.required?'必需':'可选'}</Tag><Tag color={file.accessState==='missing'?'error':file.accessState==='expired'?'default':file.state==='available'?'success':'processing'}>{file.accessState==='expired'?'已过期':file.accessState==='missing'?'文件缺失':file.state==='available'?'已归档':['succeeded','failed','cancelled','skipped'].includes(task.state)?'归档未完成':'等待上传'}</Tag></Space></div>
   <Space wrap><Button size="small" icon={<FileTextOutlined/>} disabled={!accessible(file)} loading={busy===file.candidateId} onClick={()=>void show(file.candidateId)} aria-label={`预览 ${file.path}`}>预览</Button><Button size="small" icon={<DownloadOutlined/>} disabled={!accessible(file)} {...(accessible(file)?{href:path(file.candidateId)}:{})} aria-label={`下载 ${file.path}`}>下载</Button></Space>
  </div>)}{view.issues.map(issue=><div className="artifact-file-row" key={issue.path}><div className="artifact-file-name"><Typography.Text>{issue.path}</Typography.Text><Typography.Text type={issue.required?'danger':'secondary'}>{issues[issue.code]??issue.code}</Typography.Text></div><Tag color={issue.required?'error':'default'}>{issue.required?'必需文件缺失':'可选文件未归档'}</Tag></div>)}</div>
  {error&&<Alert type="info" showIcon title={error}/>}
  {current&&<section className="artifact-preview"><div className="artifact-heading"><Typography.Text strong>{current.path}</Typography.Text>{preview&&<Button size="small" type="text" onClick={()=>setPreview(null)}>返回摘要</Button>}</div>{current.truncated&&<Alert type="info" showIcon title="这里只显示部分内容，下载可查看完整文件。"/>}{current.mediaType?.startsWith('image/')?<img src={current.url} alt={current.path} className="artifact-media-preview"/>:current.mediaType?.startsWith('video/')?<video src={current.url} controls preload="metadata" aria-label={current.path} className="artifact-media-preview"/>:/\.md$/i.test(current.path)?<ResultReader text={current.text??''}/>:<CodeBlock value={current.text??''}/>}</section>}
 </div>;
}
