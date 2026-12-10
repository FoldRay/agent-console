import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Spin, Typography } from 'antd';
import { CodeOutlined, DownOutlined, FolderOutlined, FullscreenExitOutlined, FullscreenOutlined, PlusOutlined, RightOutlined } from '@ant-design/icons';
import type { TerminalHandle } from '@wterm/react';
import type { TerminalTarget, TerminalTopic } from '@agent-console/contracts';
import { TerminalCaption } from './TerminalCaption';
import { TerminalHistory } from './TerminalHistory';
import { api, errorText } from './lib';
import { isTransientReadError } from './api';
import { rememberTerminals, savedTerminals, terminalAgentName } from './terminal-session';
import type { TerminalLaunch, TerminalWorkspace } from './terminal-session';

const DeviceTerminal = lazy(() => import('./DeviceTerminal'));

interface Panel {
  key: string;
  target: TerminalWorkspace;
  instance?: string;
  focus: boolean;
  number?: number;
  phase: 'restoring' | 'starting' | 'listed' | 'ended';
}

function reconcilePanels(panels: Panel[], targets: TerminalTarget[]): Panel[] {
  const next = panels.flatMap((panel): Panel[] => {
    const target = targets.find(target => target.id === panel.target.id);
    if (target?.unavailable) return [];
    const instance = target?.instances.find(item => item.id === panel.instance);
    // A close event can arrive before the daemon publishes its next directory.
    if (panel.phase === 'ended') return instance ? [panel] : [];
    if (instance) return panel.phase === 'listed' && panel.number === instance.number
      ? [panel] : [{...panel, phase:'listed', number:instance.number}];
    // Offline devices and older daemons may not supply a complete inventory.
    if (panel.phase === 'starting' || target?.historyCount === undefined) return [panel];
    return [];
  });
  return next.length === panels.length && next.every((p,i) => p === panels[i]) ? panels : next;
}

function TerminalTile({deviceId,label,topic,target,panel,onToggle,onAssigned,onEnded}:{
  deviceId:string; label:string; topic:TerminalTopic|undefined; target:TerminalWorkspace; panel:Panel|undefined;
  onToggle:()=>void; onAssigned:(id:string)=>void; onEnded:(id:string)=>void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const terminal = useRef<TerminalHandle>(null);
  const [view,setView] = useState<'tile'|'fullscreen'|'workspace'>('tile');
  const enlarged = view !== 'tile';
  const startingKey=panel?.phase==='starting' ? panel.key : undefined;
  useLayoutEffect(()=>{
    if(startingKey)frame.current?.scrollIntoView({block:'nearest',behavior:'instant'});
  },[startingKey]);
  const previousView = useRef(view);
  const scrollBeforeEnlarge = useRef({left:0,top:0});

  useLayoutEffect(()=>{
    if (view === previousView.current) return;
    previousView.current = view;
    terminal.current?.focus();
    if (view !== 'workspace') return;
    const position = scrollBeforeEnlarge.current;
    frame.current?.scrollIntoView({block:'start',behavior:'instant'});
    return ()=>window.scrollTo({...position,behavior:'instant'});
  },[view]);

  useEffect(()=>{
    const element = frame.current;
    function changed() {
      setView(document.fullscreenElement === element ? 'fullscreen' : 'tile');
    }
    element?.addEventListener('fullscreenchange',changed);
    return ()=>element?.removeEventListener('fullscreenchange',changed);
  },[]);

  useEffect(()=>{
    if (!panel && view==='workspace') setView('tile');
  },[panel,view]);

  async function enlarge() {
    const element = frame.current;
    if (!element) return;
    scrollBeforeEnlarge.current = {left:window.scrollX,top:window.scrollY};
    if (!panel) onToggle();
    if (document.fullscreenEnabled && element.requestFullscreen) {
      try { await element.requestFullscreen(); return; }
      catch { /* An embedded workbench can prohibit native fullscreen. */ }
    }
    if (element.isConnected) setView('workspace');
  }
  function restore() {
    if (document.fullscreenElement === frame.current) {
      void document.exitFullscreen().catch(()=>{
        if (document.fullscreenElement !== frame.current) setView('tile');
      });
    } else setView('tile');
  }
  return <section className={`terminal-tile${view==='workspace'?' terminal-tile-wide':''}`} aria-label={label}>
    <div ref={frame} className="terminal-frame">
      <header className="terminal-tile-header">
        {enlarged ? <div className="terminal-tile-heading"><CodeOutlined aria-hidden="true" className="terminal-tile-icon"/><TerminalCaption label={label} topic={topic}/>
          <span className="terminal-tile-workspace">{target.workspaceId}</span>
          <span className="terminal-esc-hint">Esc 透传终端</span></div> :
          <button type="button" className="terminal-tile-toggle" aria-expanded={!!panel} onClick={onToggle}>
            <CodeOutlined aria-hidden="true" className="terminal-tile-icon"/><TerminalCaption label={label} topic={topic}/>
            {panel?<DownOutlined aria-hidden="true"/>:<RightOutlined aria-hidden="true"/>}
          </button>}
        <Button type="text" size="small" className="terminal-view-button"
          icon={enlarged?<FullscreenExitOutlined aria-hidden="true"/>:<FullscreenOutlined aria-hidden="true"/>}
          onClick={enlarged?restore:enlarge}>{enlarged?'还原':'全屏'}</Button>
      </header>
      {panel && <Suspense fallback={<Spin size="small"/>}>
        <DeviceTerminal deviceId={deviceId} target={target} initialInstance={panel.instance} create={!panel.instance}
          focus={panel.focus} terminal={terminal} onAssigned={onAssigned} onEnded={onEnded}/>
      </Suspense>}
    </div>
  </section>;
}

export function DeviceTerminalList({deviceId,launch,onLaunchHandled}:{
  deviceId:string; launch?:TerminalLaunch|undefined; onLaunchHandled?:((key:string)=>void)|undefined;
}) {
  const [catalog,setCatalog] = useState<TerminalTarget[] | null>(null);
  const [error,setError] = useState('');
  const [panels,setPanels] = useState<Panel[]>(() => savedTerminals().filter(p=>p.deviceId===deviceId)
    .map(({target,instance})=>({key:instance,target,instance,focus:false,phase:"restoring"})));

  useEffect(() => {
    let disposed = false, timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const targets = await api<TerminalTarget[]>(`/api/devices/${deviceId}/terminals`);
        if (!disposed) {
          setCatalog(targets);
          setPanels(current => reconcilePanels(current, targets));
          setError('');
        }
      } catch (e) {
        if (!disposed) {
          setError(errorText(e));
          if (!isTransientReadError(e)) {
            setCatalog(null);
            setPanels([]);
          }
        }
      } finally {
        if (!disposed) timer = setTimeout(poll,document.hidden ? 10000 : 2000);
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  },[deviceId]);

  useEffect(() => {
    rememberTerminals(deviceId, panels.flatMap(({target,instance,phase})=>instance && phase !== 'ended' ? [{deviceId,target,instance}] : []));
  },[deviceId,panels]);

  const expand=useCallback((workspace:TerminalWorkspace, instances:(string | undefined)[], focus:boolean, startKey?:string)=>{
    const {id,registrationId,workspaceId,agentKind} = workspace;
    const additions = instances.map((instance): Panel => ({
      key:instance ?? startKey ?? crypto.randomUUID(), target:{id,registrationId,workspaceId,...(agentKind && {agentKind})}, ...(instance && {instance}), focus, phase:instance ? "listed" : "starting"
    }));
    setPanels(open=>[...open,...additions.filter(p=>!open.some(other=>other.key===p.key ||
      (p.instance && other.target.id===p.target.id && other.instance===p.instance)))]);
  },[]);

  useEffect(()=>{
    if(!launch || launch.deviceId!==deviceId)return;
    expand(launch.target,[undefined],true,launch.key);
    onLaunchHandled?.(launch.key);
  },[deviceId,launch,onLaunchHandled,expand]);

  const visiblePanels = panels.filter(p => p.phase !== "restoring" && p.phase !== "ended");
  const workspaces = new Map<string,TerminalWorkspace>();
  for (const target of catalog ?? []) workspaces.set(target.id,target);
  for (const {target} of visiblePanels) if (!workspaces.has(target.id)) workspaces.set(target.id,target);
  return <div className="terminal-workspaces">
    {error && <Alert type="warning" showIcon title={error}/>}
    {!workspaces.size && !error && (catalog === null ? <Spin size="small"/> :
      <span className="terminal-empty">未收到终端工作区。请确认设备已连接，并已为该工作区的 Agent 授予交互终端权限。</span>)}
    {Array.from(workspaces.values(), target => {
      const live = catalog?.find(t=>t.id===target.id);
      const open = visiblePanels.filter(p=>p.target.id===target.id);
      const ended = panels.filter(p=>p.target.id===target.id && p.phase==='ended');
      const rows = (live?.instances ?? []).filter(i=>!ended.some(p=>p.instance===i.id)).map(i=>({
        instance:i.id, number:i.number, topic:i, panel:open.find(p=>p.instance===i.id)
      }));
      const collapsed = rows.filter(row=>!row.panel);
      const tiles = [
        ...rows,
        ...open.filter(p=>!rows.some(row=>row.panel===p)).map(panel=>({instance:panel.instance,number:panel.number,topic:undefined,panel})),
      ];
      return <section key={target.id} className="terminal-workspace" aria-label={`${target.workspaceId} · ${target.registrationId}`}>
        <header className="terminal-workspace-header">
          <div className="terminal-workspace-name"><FolderOutlined/><strong>{target.workspaceId}</strong><span>{[terminalAgentName(target),target.registrationId].filter(Boolean).join(' · ')}</span></div>
          <div className="terminal-workspace-buttons">
            {rows.length>1 && <Button type="text" size="small" onClick={()=>{
              if(collapsed.length) expand(target,collapsed.map(row=>row.instance),false);
              else setPanels(all=>all.filter(p=>p.target.id!==target.id));
            }}>{collapsed.length?'全部展开':'全部收起'}</Button>}
            {live && !live.unavailable && <Button icon={<PlusOutlined aria-hidden="true"/>} size="small" onClick={()=>expand(target,[undefined],true)}>新建终端</Button>}
          </div>
        </header>
        {tiles.length ? <div className="terminal-grid">
          {tiles.map(({instance,number,topic,panel})=>{
            const label = number ? `终端 ${number}` : '新终端';
            return <TerminalTile key={panel?.key ?? instance} deviceId={deviceId} label={label} topic={topic} target={target} panel={panel}
              onToggle={()=>panel ? setPanels(all=>all.filter(p=>p.key!==panel.key)) : expand(target,[instance],true)}
              onEnded={id=>setPanels(all=>all.map(p=>p.key===panel?.key?{...p,instance:id,phase:'ended'}:p))}
              onAssigned={id=>setPanels(all=>all.map(p=>p.key===panel?.key?{...p,instance:id}:p))}/>;
          })}
        </div> : live?.unavailable ? <>
          <p className="terminal-empty">这台设备暂时无法启动 {terminalAgentName(target) || target.registrationId}。在设备上运行以下命令查看工作区状态。</p>
          <Typography.Paragraph className="observation-command" copyable><code>pnpm fleet agents list</code></Typography.Paragraph>
        </> : <p className="terminal-empty">暂无运行中的终端</p>}
        {live?.historyCount!==undefined && <TerminalHistory deviceId={deviceId} targetId={target.id} count={live.historyCount}/>}
      </section>;
    })}
  </div>;
}
