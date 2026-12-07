import {Typography} from 'antd';
import type {Approval} from './types';
import {CodeBlock} from './components';

export function ApprovalMaterials({approval}: {approval: Approval}) {
  const request=approval.request;
  return <div className="approval-materials">
    {request.interactionKind==='command_execution' ? <>
      <Typography.Text strong>执行命令</Typography.Text>
      <CodeBlock value={request.command}/>
      <Typography.Text strong>执行目录</Typography.Text>
      <CodeBlock value={request.cwd}/>
      <Typography.Text strong>申请原因</Typography.Text>
      <div className="approval-reason">{request.reason??'Agent 未提供原因'}</div>
    </> : <>
      <Typography.Text strong>写入文件</Typography.Text>
      <CodeBlock value={approval.paths}/>
    </>}
  </div>;
}
