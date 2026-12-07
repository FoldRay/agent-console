import { setPageFilter, useWorkbenchRoute, taskTerminalPath } from "./workbench-route";
import { executionLabel } from './execution-resources';
import type { PlatformState } from './types';
import { useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, Pagination, Select, Space, Spin, Tag, Typography } from 'antd';
import type { ManagedTaskPage, ManagedTaskSummary } from '@agent-console/contracts';
import { api, date, errorText, states } from './lib';
import { CodeOutlined } from '@ant-design/icons';
import { Status } from './components';

const observations: Record<ManagedTaskSummary['observation'], string> = {
  recorded: '结束状态已记录', current: '同步正常', stale: '信息已过期', offline: '节点离线', pending: '尚未派发',
};

export function NodeTasks({state,statusCurrent}:{state:PlatformState;statusCurrent:boolean}) {
  const query = new URLSearchParams(useWorkbenchRoute().split("?")[1]);
  const view = query.get("status") ?? "active", agent = query.get("agent") || undefined;
  const page = Math.max(1, Number.parseInt(query.get("page") ?? "1", 10) || 1);
  const setPage = (value:number) => setPageFilter("nodes", query, "page", String(value), "1");
  const [data, setData] = useState<ManagedTaskPage | null>(null), [error, setError] = useState(''), [reload, setReload] = useState(0);
  useEffect(() => {
    setData(null);
    setError('');
  }, [view, agent, page]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const params = new URLSearchParams({ view, page: String(page), ...(agent ? { agent } : {}) });
        const next = await api<ManagedTaskPage>(`/api/node-tasks?${params}`);
        if (!disposed) {
          if (page > 1 && !next.items.length && next.total <= (page - 1) * next.pageSize) setPage(Math.max(1, Math.ceil(next.total / next.pageSize)));
          setData(next); setError('');
        }
      } catch (e) {
        if (!disposed) {
          setError(errorText(e));
        }
      }
      finally { if (!disposed) timer = setTimeout(() => void poll(), document.hidden ? 15000 : 5000); }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [view, agent, page, reload]);

  return <Card className="node-tasks" title="平台任务">
    <div className="node-task-filters">
      <div className="node-task-views" role="group" aria-label="任务状态筛选">{[
        { value: 'active', label: '进行中' }, { value: 'attention', label: '需要处理' }, { value: 'finished', label: '已结束' }, { value: 'all', label: '全部' },
      ].map(option => <Button key={option.value} aria-pressed={view === option.value} type={view === option.value ? 'primary' : 'default'} onClick={() => setPageFilter("nodes", query, "status", option.value, "active")}>{option.label}</Button>)}</div>
      <Select aria-label="筛选 Agent" className="node-task-agent" allowClear placeholder="全部 Agent" value={agent} onChange={value => setPageFilter("nodes", query, "agent", value ?? "", "")} options={(data?.agents ?? (agent ? [agent] : [])).map(value => ({ value, label: executionLabel(state,value,statusCurrent) }))} />
    </div>
    {error ? <Alert type="warning" showIcon title="任务状态同步失败" description={data ? `下方保留上次结果，当前状态未经确认。${error}` : error} action={<Button onClick={() => setReload(n => n + 1)}>重试</Button>} /> : data && !data.online ? <Alert type="warning" showIcon title="节点离线" description="保留最后记录，正在执行的任务状态需要等待节点重连后核对。" /> : null}
    {!data ? error ? null : <div className="node-task-loading" role="status"><Spin /><span>正在读取任务</span></div> : <>
      {!data.items.length ? <Empty description={view === 'active' ? '没有进行中的 Fleet 任务' : '没有符合筛选条件的任务'} /> : <div className="node-task-list">
        {data.items.map(task => {
          const href = `/run/${encodeURIComponent(task.runId)}?task=${encodeURIComponent(task.id)}`;
          return <article className="node-task-row" key={`${task.runId}:${task.id}`}>
            <div className="node-task-name">
              <a className="node-task-title" href={href}>{task.name}</a>
              <span className="node-task-run">{task.runName}</span>
              <Space wrap size={[8, 4]}><Tag style={{whiteSpace:'normal',overflowWrap:'anywhere'}}>{executionLabel(state,task.agentId,statusCurrent)}</Tag><span className="node-task-id">{task.id.slice(0, 8)}</span></Space>
              <span className="node-task-run">工作区：{task.workspaceId ?? '尚未记录'}</span>
            </div>
            <div className="node-task-state">
              <Status value={task.state} />
              {task.waitReason && <span>{{dependencies:'等待上游任务完成',resource:'等待执行资源可用',capacity:'等待节点空闲'}[task.waitReason]}</span>}
              {!['succeeded', 'failed', 'cancelled', 'skipped'].includes(task.state) && ['paused', 'waiting_user'].includes(task.runState) && <span>运行{states[task.runState]}</span>}
            </div>
            <div className="node-task-sync">
              <div className="node-task-sync-meta">
                <span>{error && task.observation === 'current' ? '同步中断 · 状态待确认' : observations[task.observation]}</span>
                <span>{task.observedAt ? `最近同步 ${date(task.observedAt)}` : '尚无任务同步记录'}</span>
              </div>
              <Space wrap><Button size="small" icon={<CodeOutlined/>} href={taskTerminalPath(task.runId,task.id)}>打开终端</Button><a className="btn-task-detail" href={href}>查看详情</a></Space>
            </div>
          </article>;
        })}
      </div>}
      <div className="node-task-footer"><Typography.Text type="secondary">共 {data.total} 项任务 · 每 5 秒刷新</Typography.Text><Pagination simple current={page} pageSize={data.pageSize} total={data.total} onChange={setPage} showSizeChanger={false} hideOnSinglePage /></div>
    </>}
  </Card>;
}
