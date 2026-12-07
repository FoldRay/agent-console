import {Button} from 'antd';
import {ArrowDownOutlined, CodeOutlined} from '@ant-design/icons';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {TaskTerminalFrame, TaskTerminalInfo, TaskTerminalLine} from '@agent-console/contracts';
import {PageHeader, Status} from '../components';
import {terminal} from '../lib';

const channels:Record<TaskTerminalLine['kind'],string> = {
  agent:'Agent', tool:'工具', output:'输出', status:'进程', warning:'提示',
};
interface View {info:TaskTerminalInfo; firstSeq:number; lines:TaskTerminalLine[]}

export default function TaskTerminalPage({runId,taskId,attemptId,back,backLabel}:{
  runId:string; taskId:string; attemptId:string|null; back:()=>void; backLabel:string;
}) {
  const [view,setView] = useState<View|null>(null);
  const [connection,setConnection] = useState<'connecting'|'open'|'retrying'|'closed'>('connecting');
  const [following,setFollowing] = useState(true);
  const screen = useRef<HTMLDivElement>(null), follow = useRef(true);
  useEffect(()=>{
    const query = attemptId ? '?'+new URLSearchParams({attemptId}) : '';
    const source = new EventSource('/api/runs/'+encodeURIComponent(runId)+'/tasks/'+encodeURIComponent(taskId)+'/terminal'+query);
    source.onmessage = message=>{
      const frame:TaskTerminalFrame = JSON.parse(message.data);
      setConnection('open');
      setView(previous=>{
        const append = previous && !frame.reset && previous.info.attemptId===frame.info.attemptId;
        const lines = append ? [...previous.lines.filter(line=>line.seq>=frame.firstSeq),...frame.lines] : frame.lines;
        return {info:frame.info,firstSeq:frame.firstSeq,lines};
      });
    };
    source.onerror = ()=>setConnection(source.readyState===EventSource.CLOSED ? 'closed' : 'retrying');
    return ()=>{source.onmessage=null;source.onerror=null;source.close();};
  },[runId,taskId,attemptId]);
  useLayoutEffect(()=>{
    const box = screen.current;
    if (box && follow.current) box.scrollTop=box.scrollHeight;
  },[view]);
  function scrollToLatest() {
    const box=screen.current;
    follow.current=true;setFollowing(true);
    if (box) box.scrollTop=box.scrollHeight;
  }
  const info=view?.info;
  const detail='/run/'+encodeURIComponent(runId)+'?'+new URLSearchParams({task:taskId});
  const connectionText = connection==='closed' ? '无法打开任务终端，请核对任务和执行记录。'
    : connection==='retrying' ? '连接中断，正在重连…'
    : connection==='connecting' ? '正在连接任务…'
    : info?.waitingFor==='device' ? '设备离线，等待接回输出。'
    : info?.waitingFor==='worker' ? '调度器离线，等待恢复同步。' : '';
  return <div className="task-terminal-page">
    <PageHeader title="任务终端" back={back} backLabel={backLabel}/>
    <section className="terminal-tile task-terminal-tile" aria-label="任务终端">
      <header className="task-terminal-heading">
        <div className="task-terminal-title"><CodeOutlined aria-hidden="true"/><h2>{info?.name ?? '任务输出'}</h2></div>
        <div className="task-terminal-meta">
          {info && <Status value={info.state}/>}
          <span>只读</span>
        </div>
      </header>
      {info && <div className="task-terminal-context">
        <span>{[info.agent,info.workspace].filter(Boolean).join(' · ')}</span>
        {info.attemptId && <span title={info.attemptId}>{attemptId ? '指定执行' : '本次执行'} {info.attemptId.slice(0,8)}</span>}
        {info.state==='awaiting_approval' && !attemptId && <a href={detail}>处理审批</a>}
      </div>}
      <div ref={screen} className="task-terminal-output" role="log" aria-label="任务终端输出" aria-live="off" tabIndex={0}
        onScroll={event=>{
          const box=event.currentTarget;
          const pinned=box.scrollHeight-box.scrollTop-box.clientHeight<24;
          follow.current=pinned;setFollowing(pinned);
        }}>
        {view && view.firstSeq>1 && <p className="task-terminal-note">显示最近输出，从第 {view.firstSeq} 条开始。</p>}
        {view?.lines.map(line=><div className={'task-terminal-line channel-'+line.kind} key={line.seq} data-seq={line.seq}>
          <span className="task-terminal-channel">{channels[line.kind]}</span><span>{line.text}</span>
        </div>)}
        {!view?.lines.length && !connectionText && <p className="task-terminal-note">
          {info && terminal.has(info.state) ? '此次执行没有记录输出。' : info?.attemptId ? '等待 Agent 输出…' : '等待任务派发…'}
        </p>}
      </div>
      <footer className="task-terminal-footer">
        <span role="status">{connectionText || (info?.incomplete ? '部分执行输出存在采集缺口。' : info && terminal.has(info.state) ? '执行记录' : '实时输出')}</span>
        {!following && <Button type="text" size="small" icon={<ArrowDownOutlined/>} onClick={scrollToLatest}>跟随最新输出</Button>}
      </footer>
    </section>
  </div>;
}
