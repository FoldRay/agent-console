import { Collapse, Typography } from 'antd';

export function AgentUpdateGuide() {
  return <Collapse className="agent-update-guide" items={[{
    key: 'update',
    label: 'Agent 更新后如何查看连接状态？',
    children: <>
      <Typography.Paragraph>新开的个人终端使用已登记的命令。升级期间命令暂不可用时，可在这台设备上查看各工作区的连接状态。</Typography.Paragraph>
      <Typography.Paragraph className="observation-command" copyable>
        <code>pnpm fleet agents list</code>
      </Typography.Paragraph>
      <Typography.Paragraph>命令恢复后即可新建个人终端。如果自动调度的授权发生变化，用 <code>{'pnpm fleet agents recover <登记ID>'}</code> 查看该 Agent 的恢复步骤。</Typography.Paragraph>
    </>,
  }]}/>;
}
