import { Collapse, Typography } from 'antd';

export function AgentUpdateGuide() {
  return <Collapse className="agent-update-guide" items={[{
    key: 'update',
    label: 'Agent 更新后如何恢复授权？',
    children: <>
      <Typography.Paragraph>在运行该 Agent 的设备上查看恢复计划。</Typography.Paragraph>
      <Typography.Paragraph className="observation-command" copyable>
        <code>{'pnpm fleet agents recover <登记ID> --json'}</code>
      </Typography.Paragraph>
      <Typography.Paragraph>已有任务结束后，按计划为原有终端加上 <code>--apply --terminal</code>，或为原有任务授权加上 <code>--apply --execution</code>。</Typography.Paragraph>
    </>,
  }]}/>;
}
