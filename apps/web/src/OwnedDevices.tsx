import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Card, Descriptions, Empty, Form, Input, Modal, Popconfirm, Space, Spin, Tag, Typography } from 'antd';
import type { DeviceSummary, ManagedTaskPage } from '@agent-console/contracts';
import { api, date, errorText } from './lib';
import { CodeOutlined, DesktopOutlined } from '@ant-design/icons';
import { DeviceTerminalList } from './DeviceTerminalList';
import { supportsTerminals, type TerminalLaunch } from './terminal-session';
import {taskTerminalPath} from './workbench-route';
import {useWorkbenchResource} from './use-workbench-resource';
import { PageHeader, Status } from './components';
const platforms: Record<string,string> = { darwin:'macOS',win32:'Windows',linux:'Linux' };
interface Preview { id:string;code:string;name:string;platform:string;expiresAt:string }

function ScheduledTaskTerminals() {
  const {value,error}=useWorkbenchResource<ManagedTaskPage>('/api/node-tasks?view=active&pageSize=6',true,2500);
  if (!value?.items.length && !error) return null;
  return <section className="scheduled-terminals" aria-label="调度任务">
    <div className="scheduled-terminal-heading"><h2>调度任务</h2>
      {value && value.total>value.items.length && <a href="/nodes?view=tasks">查看全部 {value.total} 项</a>}
    </div>
    {error && <Alert type="warning" showIcon title="调度任务列表更新失败" description={error}/>}
    <ul>{value?.items.map(task=><li key={task.id}>
      <div><strong>{task.name}</strong><small>{task.runName}</small></div>
      <Status value={task.state}/>
      <Button size="small" icon={<CodeOutlined/>} href={taskTerminalPath(task.runId,task.id)}>打开终端</Button>
    </li>)}</ul>
  </section>;
}

export function OwnedDevices({terminalView=false,launch,onLaunchHandled}:{
  terminalView?:boolean; launch?:TerminalLaunch|undefined; onLaunchHandled?:(key:string)=>void;
}) {
  const [items,setItems]=useState<DeviceSummary[]|null>(null),[error,setError]=useState(''),[reload,setReload]=useState(0);
  const [open,setOpen]=useState(false),[code,setCode]=useState(''),[preview,setPreview]=useState<Preview|null>(null),[pairError,setPairError]=useState(''),[busy,setBusy]=useState(false),[revoking,setRevoking]=useState<string>();
  const [launchError,setLaunchError]=useState('');
  const {message}=App.useApp();
  useEffect(()=>{
    if(!launch)return;
    const missing=items && !items.some(device=>device.id===launch.deviceId && supportsTerminals(device));
    setLaunchError(missing?'所选设备已不可用，请重新选择终端。':'');
    if(missing || (!items && error))onLaunchHandled?.(launch.key);
  },[launch,items,error,onLaunchHandled]);
  const generation=useRef(0),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;generation.current++;};},[]);
  useEffect(()=>{
    let disposed=false;let timer:ReturnType<typeof setTimeout>;
    async function poll(){try{const next=await api<DeviceSummary[]>('/api/devices');if(!disposed){setItems(next);setError('');}}
    catch(e){if(!disposed)setError(errorText(e));}
    finally{if(!disposed)timer=setTimeout(()=>void poll(),document.hidden?15000:5000);}}
    void poll();return()=>{disposed=true;clearTimeout(timer);};
  },[reload]);
  function close(){generation.current++;setOpen(false);setBusy(false);}
  function begin(){generation.current++;setCode('');setPreview(null);setPairError('');setBusy(false);setOpen(true);}
  async function lookup(){const current=++generation.current;setBusy(true);setPairError('');setPreview(null);
    try{const value=await api<Preview>('/api/device-pairings/preview',{code});if(current===generation.current)setPreview(value);}
    catch(e){if(current===generation.current)setPairError(errorText(e));}finally{if(current===generation.current)setBusy(false);}}
  async function approve(){if(!preview)return;const current=++generation.current;setBusy(true);setPairError('');
    try{await api('/api/device-pairings/approve',{id:preview.id,code:preview.code});if(current===generation.current){close();void message.success('配对已批准，设备将自动接入');setReload(n=>n+1);}}
    catch(e){if(current===generation.current)setPairError(errorText(e));}finally{if(current===generation.current)setBusy(false);}}
  async function revoke(id:string){setRevoking(id);
    try{await api(`/api/devices/${encodeURIComponent(id)}/revoke`,{});if(mounted.current){setItems(rows=>rows?.filter(row=>row.id!==id)??null);setReload(n=>n+1);}}
    catch(e){if(mounted.current)setError(errorText(e));}finally{if(mounted.current)setRevoking(undefined);}}
  const feedback=error?<Alert type="warning" showIcon title="设备列表更新失败" description={error} action={<Button onClick={()=>setReload(n=>n+1)}>重试</Button>}/>:null;
  if(terminalView){
    const devices=items?.filter(supportsTerminals);
    return <div className="terminals-page">
      <PageHeader title="终端" />
      <ScheduledTaskTerminals/>
      {feedback}
      {launchError && <Alert type="warning" showIcon title={launchError}
        closable={{'aria-label':'关闭提示', onClose:()=>setLaunchError('')}}/>}
      {!devices?(!error && <Spin/>):!devices.length?
        <Empty description={items?.length ? "已绑定的设备暂不支持交互终端" : "还没有支持交互终端的设备"}><Button href="/nodes?view=devices">查看我的设备</Button></Empty>:devices.map(d=><section className="terminal-device" key={d.id} aria-label={d.name}>
          <h2><DesktopOutlined/>{d.name}<small>{platforms[d.platform]}</small></h2>
          <DeviceTerminalList deviceId={d.id} launch={launch?.deviceId===d.id?launch:undefined} onLaunchHandled={onLaunchHandled}/>
        </section>)}
    </div>;
  }
  return <>
    <Card title="我的设备" extra={<Button type="primary" onClick={begin}>配对设备</Button>}>
      {feedback}
      {!items?error?null:<div className="node-task-loading"><Spin/><span>正在读取设备</span></div>:!items.length?<Empty description="还没有完成配对的设备"/>:<div className="node-task-list">{items.map(item=><article className="node-task-row owned-device-row" key={item.id}>
        <div className="node-task-name"><Typography.Text strong>{item.name}</Typography.Text><Space wrap><Tag>{platforms[item.platform]}</Tag><Tag color={Date.parse(item.expiresAt)<=Date.now()?'warning':'default'}>{Date.parse(item.expiresAt)<=Date.now()?'凭据已过期':'已绑定'}</Tag></Space><Typography.Text type="secondary" className="owned-device-id">{item.id}</Typography.Text></div>
        <div className="node-task-sync"><span>绑定于 {date(item.createdAt)}</span><span>{Date.parse(item.expiresAt)<=Date.now()?'请在设备上重新配对':'凭据由本机后台自动续期'}</span></div>
        <Space wrap>
        <Popconfirm title="撤销这台设备？" description="撤销后不能继续同步。正在运行的本机 Agent 不会因此取消。" onConfirm={()=>revoke(item.id)} okText="撤销设备" cancelText="保留"><Button aria-label="撤销设备" danger disabled={!!revoking&&revoking!==item.id} loading={revoking===item.id}>撤销设备</Button></Popconfirm></Space>
        {supportsTerminals(item) && <div className="owned-device-terminals"><DeviceTerminalList deviceId={item.id}/></div>}
      </article>)}</div>}
    </Card>
    <Modal title="配对设备" open={open} onCancel={close} footer={preview?<Space><Button onClick={()=>{generation.current++;setPreview(null);setBusy(false);setPairError('');}}>重新输入</Button><Button aria-label="绑定设备" aria-busy={busy} type="primary" loading={busy} onClick={()=>void approve()}>绑定设备</Button></Space>:null} destroyOnHidden>
      {!preview?<Form layout="vertical" onFinish={()=>void lookup()}><Form.Item label="设备终端上的 10 位配对码"><Input disabled={busy} autoFocus aria-label="配对码" autoComplete="off" value={code} maxLength={12} placeholder="例如 ABCDE23456" onChange={event=>{setCode(event.target.value.toUpperCase().replace(/[\s-]/g,''));setPairError('');}}/></Form.Item><Button aria-label="查找设备" aria-busy={busy} htmlType="submit" type="primary" loading={busy} disabled={!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/.test(code)}>查找设备</Button></Form>:<Descriptions column={1} items={[{key:'name',label:'设备',children:preview.name},{key:'platform',label:'操作系统',children:platforms[preview.platform]},{key:'code',label:'配对码',children:preview.code}]}/>}
        {pairError?<Alert className="owned-device-error" type="error" showIcon title={pairError}/>:null}
    </Modal>
  </>;
}
