import { Badge, Card, Empty, Space, Table, Tag, Typography } from 'antd';
import type { ExecutionResource } from './types';
import { AgentUpdateGuide } from './AgentUpdateGuide';
import { executionState, executionMode } from './execution-resources';
export function ExecutionResources({resources,statusCurrent}:{resources:ExecutionResource[];statusCurrent:boolean}) {
  return <Card title="执行资源" extra={<Typography.Text type="secondary">{resources.length} 个授权工作区</Typography.Text>}>
    <Typography.Paragraph type="secondary">不同设备可并行执行，同一设备一次执行一个任务。</Typography.Paragraph>
    {!resources.length ? <Empty description="还没有已发布的执行资源"><Typography.Paragraph type="secondary">在项目目录运行 <code>pnpm connect codex /path/to/project --access tasks</code>。使用 Claude Code 时将 codex 换成 claude。</Typography.Paragraph></Empty> : <Table<ExecutionResource> rowKey="id" dataSource={resources} pagination={{pageSize:10,hideOnSinglePage:true}} scroll={{x:1000}} columns={[
      {title:'设备',key:'device',width:200,render:(_,r)=><Space orientation="vertical" size={2}><Typography.Text strong>{r.deviceName}</Typography.Text><Typography.Text type="secondary">{({darwin:'macOS',win32:'Windows',linux:'Linux'} as Record<string,string>)[r.platform]??r.platform} · {r.deviceId.slice(0,8)}</Typography.Text></Space>},
      {title:'Agent',key:'agent',render:(_,r)=><Space orientation="vertical" size={2}><Typography.Text>{r.registrationId}</Typography.Text><Typography.Text type="secondary">{r.kind==='codex'?'Codex':'Claude Code'} · {r.version??'版本未上报'}</Typography.Text></Space>},
      {title:'工作区',dataIndex:'workspaceId',render:v=><Typography.Text>{v}</Typography.Text>},
      {title:'执行模式',key:'mode',width:140,render:(_,r)=><Tag title={executionMode(r.toolProfile).description}>{executionMode(r.toolProfile).label}</Tag>},
      {title:'授权',key:'grant',render:(_,r)=><Tag color={r.published?'blue':'default'}>{r.published?`已发布 · r${r.grantRevision}`:'已撤回'}</Tag>},
      {title:'连接',key:'connection',render:(_,r)=><Badge status={statusCurrent && r.online?'success':'default'} text={!statusCurrent?'未知':r.online?'在线':'离线'}/>},
      {title:'调度状态',key:'ready',render:(_,r)=><Tag color={!statusCurrent?'default':r.ready?'success':r.occupied?'processing':'default'}>{statusCurrent?executionState(r):'未知'}</Tag>}
    ]}/>}
    <AgentUpdateGuide/>
  </Card>;
}
