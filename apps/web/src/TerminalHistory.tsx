import { useEffect, useState } from 'react';
import { Alert, Button, Spin } from 'antd';
import type { TerminalHistoryPage, TerminalSnapshot } from '@agent-console/contracts';
import { TerminalCaption } from './TerminalCaption';
import { api, date, errorText } from './lib';

interface Scope { deviceId:string; targetId:string }

function useHistoryRead<T>({deviceId,targetId}:Scope, before:number|undefined, instance:string|undefined, revision:number) {
  const [value,setValue]=useState<T|null>(null);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    let current=true;
    setError('');setValue(null);
    api<T>(`/api/devices/${deviceId}/terminals/history`,{targetId,before,instance})
      .then(result=>{if(current)setValue(result);})
      .catch(e=>{if(current)setError(errorText(e));});
    return ()=>{current=false;};
  },[deviceId,targetId,before,instance,revision,retry]);
  const feedback=error ? <Alert type="warning" title={error} action={<Button onClick={()=>setRetry(n=>n+1)}>重试</Button>}/> : <Spin size="small"/>;
  return {value,feedback};
}

function Snapshot({deviceId,targetId,instance}:{instance:string}&Scope) {
  const {value,feedback}=useHistoryRead<TerminalSnapshot>({deviceId,targetId},undefined,instance,0);
  if(!value)return feedback;
  if(!value.text)return <p className="terminal-empty">{value.text===null?'此实例未留下可回看的屏幕内容':'结束时屏幕为空'}</p>;
  return <pre className="terminal-history-output" tabIndex={0} aria-label="最后的终端输出">{value.text}</pre>;
}

function HistoryPage({deviceId,targetId,count}:Scope & {count:number}) {
  const [cursors,setCursors]=useState<number[]>([]);
  const [selected,setSelected]=useState('');
  const {value,feedback}=useHistoryRead<TerminalHistoryPage>({deviceId,targetId},cursors.at(-1),undefined,count);
  if(!value)return feedback;
  return <>
    <ul className="terminal-history-rows">
      {value.items.map(row=><li key={row.id}>
        <button type="button" aria-expanded={selected===row.id} className="terminal-history-row"
          onClick={()=>setSelected(id=>id===row.id?'':row.id)}>
          <TerminalCaption label={`终端 ${row.number}`} topic={row}/>
          <span>结束于 <time dateTime={new Date(row.endedAt).toISOString()}>{date(new Date(row.endedAt).toISOString())}</time></span>
          <span>{selected===row.id?'收起':'回看'}</span>
        </button>
        {selected===row.id && <Snapshot deviceId={deviceId} targetId={targetId} instance={row.id}/>}
      </li>)}
    </ul>
    {(cursors.length>0 || value.next!==null) && <div className="terminal-workspace-buttons">
      <Button size="small" disabled={!cursors.length} onClick={()=>setCursors(stack=>stack.slice(0,-1))}>上一页</Button>
      <Button size="small" disabled={value.next===null} onClick={()=>setCursors(stack=>[...stack,value.next!])}>下一页</Button>
    </div>}
  </>;
}

export function TerminalHistory({deviceId,targetId,count}:Scope & {count:number}) {
  const [open,setOpen]=useState(false);
  return <details className="terminal-history" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>历史终端 <span>{count}</span></summary>
    {open && (count ? <HistoryPage deviceId={deviceId} targetId={targetId} count={count}/> : <p className="terminal-empty">暂无已结束的终端</p>)}
  </details>;
}
