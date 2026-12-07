import { useEffect, useRef, useState } from 'react';
import { Button, Popconfirm } from 'antd';
import { Terminal } from '@wterm/react';
import type { RefObject } from 'react';
import type { TerminalHandle } from '@wterm/react';
import '@wterm/react/css';
import { TERMINAL_PROTOCOL } from '@agent-console/contracts';
import type { TerminalControl, TerminalEvent } from '@agent-console/contracts';
import { terminalPaste } from './terminal-paste';
import { api, errorText } from './lib';
import { terminalAgentName, type TerminalWorkspace } from './terminal-session';

export default function DeviceTerminal({deviceId,target,initialInstance,create,focus,terminal,onAssigned,onEnded}:{
  deviceId:string; target:TerminalWorkspace; initialInstance:string|undefined; create:boolean;
  focus:boolean; terminal:RefObject<TerminalHandle|null>; onAssigned:(instance:string)=>void; onEnded:(instance:string)=>void;
}) {
  const focusOnReady=useRef(focus);
  const socket=useRef<WebSocket|null>(null);
  const paste = useRef<ReturnType<typeof terminalPaste> | null>(null);
  const [pasteNotice,setPasteNotice] = useState<{message:string;inProgress:boolean} | null>(null);
  const notifyPaste = (message:string,inProgress=false) => setPasteNotice(message ? {message,inProgress} : null);
  useEffect(()=>{
    if(!pasteNotice || pasteNotice.inProgress)return;
    const timeout=window.setTimeout(()=>setPasteNotice(null),5000);
    return ()=>window.clearTimeout(timeout);
  },[pasteNotice]);
  const instance=useRef(initialInstance);
  const allowStart=useRef(create),writable=useRef(false),size=useRef({cols:80,rows:24});
  const [mounted,setMounted]=useState(false),[status,setStatus]=useState('正在连接'),[active,setActive]=useState(false);
  const [retryKey,setRetryKey]=useState(0),[canRetry,setCanRetry]=useState(false);
  function send(control:TerminalControl) {
    if(writable.current && socket.current?.readyState===WebSocket.OPEN)socket.current.send(JSON.stringify(control));
  }
  useEffect(()=>{
    if(!mounted)return;
    let disposed=false,timer:ReturnType<typeof setTimeout>,ws:WebSocket|undefined;
    const activeState=(value:boolean)=>{writable.current=value;setActive(value);};
    const retry=()=>{activeState(false);setStatus('连接中断，正在接回');timer=setTimeout(connect,1800);};
    async function connect(){
      let reason='';
      try {
        const {ticket,instance:assigned}=await api<{ticket:string;instance:string}>(`/api/devices/${deviceId}/terminals`,{targetId:target.id,create:allowStart.current,instance:instance.current});
        if(disposed)return;
        const url=new URL('/terminal',location.origin);url.protocol=location.protocol==='https:'?'wss:':'ws:';
        const starting = allowStart.current;
        if (starting) instance.current=assigned;
        let ready = false;
        allowStart.current=false;
        ws=new WebSocket(url,[TERMINAL_PROTOCOL,ticket]);socket.current=ws;
        ws.onopen=()=>terminal.current?.write('\x1bc');
        ws.onmessage=event=>{
          if(disposed)return;
          const frame=JSON.parse(event.data) as TerminalEvent;
          if(frame.type==='ready'){
            ready=true;
            setPasteNotice(null);
            paste.current=terminalPaste(ws!,frame.imagePaste===true,notifyPaste);
            if (starting || !initialInstance) onAssigned(assigned);
            activeState(true);setStatus('已连接');
            send({type:'resize',...size.current});
            if(focusOnReady.current){terminal.current?.focus();focusOnReady.current=false;}
          }else if(frame.type==='imageAck'){
            paste.current?.ack(frame.error);
          }else if(frame.type==='output'){
            terminal.current?.write(Uint8Array.from(atob(frame.data),ch=>ch.charCodeAt(0)));
          }else if(frame.type==='closed'){
            reason=frame.reason;
            if (starting && !ready && ['terminal_busy','terminal_denied','terminal_limit','terminal_dependencies_missing'].includes(reason)) {
              allowStart.current=true;
              instance.current=undefined;
            }
            activeState(false);
            if(reason==='terminal_ended') onEnded(assigned);
          }
        };
        ws.onclose=()=>{
          if(disposed)return;
          if (paste.current?.close()) notifyPaste('图片传输中断，请重新粘贴。');
          paste.current=null;
          activeState(false);
          if(!reason||reason==='terminal_offline'){retry();return;}
          setStatus(errorText(reason));
          setCanRetry(['terminal_busy','terminal_denied','terminal_limit','terminal_dependencies_missing'].includes(reason));
        };
      } catch(e){
        if(disposed)return;
        if(e instanceof Error && e.message==='terminal_ended' && instance.current){onEnded(instance.current);return;}
        if(e instanceof Error && (e.message==='terminal_offline'||e instanceof TypeError)){retry();return;}
        setStatus(errorText(e));
        setCanRetry(e instanceof Error && ['terminal_busy','terminal_denied'].includes(e.message));
      }
    }
    setCanRetry(false);
    void connect();
    return ()=>{disposed=true;clearTimeout(timer);writable.current=false;paste.current?.close();paste.current=null;ws?.close();socket.current=null;};
  },[mounted,deviceId,target.id,retryKey]);
  return <>
    <div className="device-terminal-toolbar">
      <div className="device-terminal-actions">
        <span className="terminal-status-group">
          <span className={`terminal-status-dot ${active ? 'online' : canRetry ? 'error' : 'connecting'}`} aria-hidden="true" />
          <span role="status">{status}</span>
        </span>
        {pasteNotice && <span role="status" className="terminal-paste-notice">{pasteNotice.message}</span>}
        <div className="terminal-toolbar-buttons">
          {canRetry && <Button size="small" className="terminal-dark-btn" onClick={()=>{setStatus('正在连接');setRetryKey(n=>n+1);}}>重新连接</Button>}
          {active && <Popconfirm title="结束这个终端？" description="本机进程将停止，最后的输出可在历史终端回看。"
            getPopupContainer={trigger=>trigger.parentElement!} okText="结束" cancelText="取消" okButtonProps={{danger:true}}
            onConfirm={()=>send({type:'end'})}><Button size="small" danger className="terminal-dark-btn">结束会话</Button></Popconfirm>}
        </div>
      </div>
    </div>
    <Terminal className="device-terminal-screen" aria-label={[terminalAgentName(target),'终端输入'].filter(Boolean).join(' ')} autoResize ref={terminal}
      onReady={()=>setMounted(true)} onError={()=>setStatus('终端组件加载失败')}
      onPasteCapture={event=>{
        const files=Array.from(event.clipboardData.files).filter(file=>file.type.startsWith('image/'));
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (!writable.current) notifyPaste('请在终端连接后重新粘贴图片。');
        else paste.current?.images(files);
      }}
      onData={data=>{if (writable.current) paste.current?.text(data);}}
      onResize={(cols,rows)=>{size.current={cols:Math.max(2,Math.min(1000,cols)),rows:Math.max(1,Math.min(500,rows))};send({type:'resize',...size.current});}}/>
  </>;
}
