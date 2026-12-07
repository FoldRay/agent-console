import { useEffect, useRef, useState } from 'react';
import { Button, Dropdown } from 'antd';
import type { MenuProps } from 'antd';
import { CodeOutlined } from '@ant-design/icons';
import type { DeviceSummary, TerminalTarget } from '@agent-console/contracts';
import { api, errorText } from './lib';
import { supportsTerminals, terminalAgentName } from './terminal-session';
import type { TerminalLaunch, TerminalWorkspace } from './terminal-session';
import { pushRoute } from './workbench-route';

interface Choice {
  deviceId:string;
  deviceName:string;
  target:TerminalWorkspace;
}

export function TerminalLauncher({pending,onStart}:{pending:boolean; onStart:(request:TerminalLaunch)=>void}) {
  const [open,setOpen]=useState(false);
  const [loading,setLoading]=useState(false);
  const [choices,setChoices]=useState<Choice[]>([]);
  const [error,setError]=useState('');
  const generation=useRef(0);
  useEffect(()=>()=>{generation.current++;},[]);

  function close() {
    generation.current++;
    setOpen(false);
  }
  function start({deviceId,target}:Choice) {
    close();
    onStart({key:crypto.randomUUID(),deviceId,target});
  }
  async function load() {
    const request=++generation.current;
    setOpen(true);
    setLoading(true);
    setError('');
    setChoices([]);
    try {
      const devices=(await api<DeviceSummary[]>('/api/devices')).filter(supportsTerminals);
      if(request!==generation.current)return;
      const results=await Promise.allSettled(devices.map(async device=>{
        const targets=await api<TerminalTarget[]>(`/api/devices/${device.id}/terminals`);
        return targets.map(({id,registrationId,workspaceId,agentKind,unavailable})=>({
          deviceId:device.id,deviceName:device.name,target:{id,registrationId,workspaceId,...(agentKind && {agentKind}),...(unavailable && {unavailable})},
        }));
      }));
      if(request!==generation.current)return;
      const available=results.flatMap(result=>result.status==='fulfilled'?result.value:[]);
      const failed=results.find(result=>result.status==='rejected');
      if(!failed && available.length===1 && !available[0]!.target.unavailable){start(available[0]!);return;}
      setChoices(available);
      if(failed)setError(errorText(failed.reason));
    } catch(e) {
      if(request===generation.current)setError(errorText(e));
    } finally {
      if(request===generation.current)setLoading(false);
    }
  }

  const items:MenuProps['items']=choices.map((choice,index)=>{
    const {target}=choice;
    const agent=terminalAgentName(target) || target.registrationId;
    const ambiguous=choices.some(other=>other!==choice && other.deviceId===choice.deviceId &&
      other.target.workspaceId===target.workspaceId && terminalAgentName(other.target)===agent);
    return {key:String(index),disabled:!!target.unavailable,label:<span className="terminal-launch-choice"><strong>{agent}</strong>
      <small>{choice.deviceName} · {target.workspaceId}{ambiguous && ' · '+target.registrationId}{target.unavailable && ' · 需在本机恢复登记'}</small></span>,
      onClick:()=>start(choice)};
  });
  if(loading)items.push({key:'loading',disabled:true,label:'正在读取可用终端…'});
  else if(error)items.push({key:'error',disabled:true,label:error},{key:'retry',label:'重新读取',onClick:()=>void load()});
  else if(!choices.length)items.push({key:'empty',disabled:true,label:'当前没有可启动的终端'},{key:'devices',label:'查看我的设备',onClick:()=>{close();pushRoute('nodes?view=devices');}});
  if (!loading && choices.length && choices.every(({target}) => target.unavailable)) {
    items.push({key:'terminals', label:'查看终端与恢复说明', onClick:()=>{close();pushRoute('terminals');}});
  }

  return <Dropdown open={open} trigger={['click']} placement="bottomRight" autoFocus
    onOpenChange={(next,info)=>{if(info.source==='trigger'){if(next)void load();else close();}}}
    menu={{items,'aria-label':'选择终端工作区'}} classNames={{root:'terminal-launch-menu'}}>
    <Button className="terminal-launch-button" loading={pending} disabled={pending} icon={<CodeOutlined aria-hidden="true"/>}
      aria-haspopup="menu" aria-expanded={open}>新建终端</Button>
  </Dropdown>;
}
