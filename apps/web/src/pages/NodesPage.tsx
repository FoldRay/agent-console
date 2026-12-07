import { Tabs } from 'antd';
import { ExecutionResources } from '../ExecutionResources';
import { NodeTasks } from '../NodeTasks';
import { OwnedDevices } from '../OwnedDevices';
import { PageHeader } from '../components';
import type { PlatformState } from '../types';
import { pushRoute, useWorkbenchRoute } from '../workbench-route';

export default function NodesPage({state, statusCurrent}: {state:PlatformState; statusCurrent:boolean}) {
  const requested = new URLSearchParams(useWorkbenchRoute().split('?')[1]).get('view');
  const tabs = [
    { key:'execution', label:'执行资源', children:<ExecutionResources resources={state.executionResources ?? []} statusCurrent={statusCurrent}/> },
    { key:'devices', label:'我的设备', children:<OwnedDevices/> },
    { key:'tasks', label:'平台任务', children:<NodeTasks state={state} statusCurrent={statusCurrent}/> },
  ];
  return <div className="nodes-page">
    <PageHeader title="节点与 Agent"/>
    <Tabs activeKey={tabs.find(tab => tab.key === requested)?.key ?? 'execution'}
      onChange={key => pushRoute('nodes?view=' + key)} items={tabs}/>
  </div>;
}
