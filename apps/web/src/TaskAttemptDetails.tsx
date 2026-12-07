import {ExecutionEvidenceView,evidenceLabel} from './ExecutionEvidenceView';
import {ObservationGapHistoryView} from './ObservationGapHistoryView';
import type {ReactNode} from 'react';
import {Alert,Button,Collapse,Descriptions,Empty,Space,Tabs,Tag,Typography} from 'antd';
import {DownloadOutlined} from '@ant-design/icons';
import type {Task} from './types';
import {date,errorText,terminal} from './lib';
import {CodeBlock,Status} from './components';
import {ResultReader} from './ResultReader';
import {TaskArtifactFiles} from './TaskArtifactFiles';
import {taskExecutionMode} from './execution-resources';
import {ApprovalMaterials} from './ApprovalMaterials';
import {ObservationSourceStatus} from './ObservationSourceStatus';
const approvalStates:Record<string,string>={pending:'等待处理',dispatching:'正在提交',delivery_unknown:'结果待确认',applied:'已生效',rejected:'已拒绝',expired:'已过期',closed:'已关闭'};
export function TaskAttemptDetails({ task, runId, attemptId, fullEvents }: { task: Task; runId: string; attemptId?:string|undefined; fullEvents?:ReactNode }) {
  const events = task.events ?? [];
  const receivedCount=task.eventHistory?.receivedCount??task.observationReceipt?.receivedRanges.reduce((n,[a,b])=>n+b-a+1,0)??task.cursor;
  const mode = taskExecutionMode(task);
  return (
    <>
      <div className="task-detail-heading">
        <div>
          <h3>{task.node.name}</h3>
          <Space wrap>
            <Status value={task.state} />
            <Tag>{task.node.agentId}</Tag>
            {task.executionEvidence&&<Tag color={task.executionEvidence.state==='verified'?'success':task.executionEvidence.state==='conflict'?'error':'default'}>{evidenceLabel[task.executionEvidence.state]}</Tag>}
            <Tag title={mode?.description}>{mode?.label??'执行模式待确定'}</Tag>
            {task.node.role && (
              <Tag>
                {task.node.role.name} · v{task.node.role.revision}
              </Tag>
            )}
          </Space>
        </div>
      </div>
      {task.error && (
        <Alert
          type="error"
          showIcon
          title={errorText(task.error)}
          className="global-alert"
        />
      )}
      {task.observationIncident && <Alert
        className="global-alert" showIcon type={task.observationIncident.state==='open'?'warning':'info'}
        title={task.observationIncident.state==='open'?'过程记录存在采集故障':'此前的采集故障已解除'}
        description={<><Typography.Paragraph className="para-tight">
          {task.observationIncident.state==='open'
            ?task.executionEvidence?.state==='verified'?'控制与审批证据已经独立核验，缺失的过程记录仍然保留标记。任务是否成功还取决于执行结果与必需产物。':'原执行记录尚待核验。关键证据不足时不会确认成功，也不会为补日志重新执行任务。'
            :'已重新收到连续记录。此状态只说明本次采集恢复，不代表完整审计或全部记录已封存。'}
        </Typography.Paragraph><Typography.Text type="secondary">
          最后检测：{date(task.observationIncident.lastDetectedAt)} · 检测次数：{task.observationIncident.failedReads} ·
          {task.observationIncident.verifyThroughSeq===null?'需核验范围尚不明确':`需核验事件 ${task.observationIncident.afterSeq+1}–${task.observationIncident.verifyThroughSeq}`}
        </Typography.Text></>}
      />}
      {task.evidenceClosure&&<Alert className="global-alert" type="warning" showIcon title="仅保留部分成果"
        description="原生执行已确认停止，任务因关键证据无法恢复而失败。下方文件仅供查看和下载，不代表任务已成功完成。"/>}
      <Tabs
        defaultActiveKey="result"
        items={[
          {
            key: "result",
            label: "任务产物",
            children: task.artifacts ? (<TaskArtifactFiles key={JSON.stringify([runId,task.id,attemptId,task.artifacts.collectionId])} runId={runId} task={task} attemptId={attemptId}/>) : task.artifact ? (
              <>
                <div className="artifact-heading">
                  <Typography.Text type="secondary">
                    {task.artifact.name} · {task.artifact.bytes} bytes
                  </Typography.Text>
                  <Button
                    size="small"
                    icon={<DownloadOutlined />}
                    href={`/api/runs/${runId}/artifact?taskId=${task.id}${attemptId?`&attemptId=${encodeURIComponent(attemptId)}`:''}`}
                  >
                    下载产物
                  </Button>
                </div>
                <ResultReader text={task.artifact.text} />
              </>
            ) : (
              <Empty
                description={
                  terminal.has(task.state)
                    ? "此任务已结束，没有可用产物。"
                    : "等待执行完成与结果归档。"
                }
              />
            ),
          },
          {
            key: "events",
            label: `执行事件 · ${receivedCount}`,
            children: (
              <>
                <Typography.Paragraph type="secondary">
                  本页展示 {events.length} 条可观察事件，累计已采集{" "}
                  {receivedCount} 条。
                </Typography.Paragraph>
                {!!task.eventHistory?.expiredCount&&<Alert type="info" showIcon title="部分日志正文已过保留期" description={<>{task.eventHistory.expiredCount} 条普通消息正文已清理；原序号、接收回执及关键事件仍保留，任务结果和采集缺口不受影响。{!!task.expiredRanges?.length&&<Typography.Paragraph className="para-flush">本页已过期序号：{task.expiredRanges.map(([a,b])=>a===b?String(a):`${a}–${b}`).join('、')}</Typography.Paragraph>}</>}/>}
                {fullEvents}
                {events.length ? (
                  <div className="event-list">
                    {events.map((e) => (
                      <div key={e.seq} className="event-row">
                        <span className="event-seq">{e.seq}</span>
                        <div>
                          <Tag {...(e.type === "skill.read" ? { color: "cyan" } : {})}>{e.type === "skill.read" ? "技能附件读取" : e.type}</Tag>
                          <CodeBlock value={e.text ?? e} />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty description={task.expiredRanges?.length?"本页普通消息正文已过期，可继续加载后续事件。":"暂无执行事件"} />
                )}
              </>
            ),
          },
          {
            key: 'approvals',label:`审批记录 · ${Object.keys(task.approvals).length}`,
            children:Object.keys(task.approvals).length?<div className="attempt-approvals">{Object.entries(task.approvals).map(([id,approval])=><div className="attempt-approval" key={id}><Space wrap><Tag>{task.approvalSources?.[id]==='policy'?'策略批准':task.decisions[id]?.decision==='allow'?'人工批准':task.decisions[id]?.decision==='deny'?'人工拒绝':'未提交决定'}</Tag><span>{approvalStates[approval.status]??approval.status}</span><Typography.Text type="secondary">截止 {date(approval.request.expiresAt)}</Typography.Text></Space><ApprovalMaterials approval={approval}/><Typography.Text type="secondary">请求 {id}</Typography.Text></div>)}</div>:<Empty description="此次执行没有审批记录"/>,
          },
          {
            key: "context",
            label: "输入与会话",
            children: (
              <>
                <Descriptions
                  bordered
                  column={1}
                  size="small"
                  items={[
                    {key:'mode',label:'执行模式',children:mode?<><Typography.Text strong>{mode.label}</Typography.Text><div>{mode.description}</div></>:'尚未确定执行目标'},
                    ...(task.executionTarget ? [{key:'target',label:'固定执行目标',children:<Space orientation="vertical" size={2}><span>设备 {task.executionTarget.deviceId}</span><span>{task.executionTarget.registrationId} · {task.executionTarget.workspaceId} · 授权 r{task.executionTarget.grantRevision}</span></Space>}] : []),
                    {
                      key: "id",
                      label: "Task ID",
                      children: (
                        <Typography.Text copyable>{task.id}</Typography.Text>
                      ),
                    },
                    {key:'attempt',label:'Attempt ID',children:<Typography.Text copyable className="break-word">{attemptId??task.command?.command.scope.attemptId??'尚未派发'}</Typography.Text>},
                    {
                      key: "session",
                      label: "原生 Session",
                      children: (
                        <span className="break-word">
                          {task.sessionId ?? "尚未建立"}
                        </span>
                      ),
                    },
                    {
                      key: "dir",
                      label: task.workspace?.kind === "directory" ? "独立任务目录" : "独立工作树",
                      children: (
                        <span className="break-word">
                          {task.workspace?.directory ?? "尚未准备"}
                        </span>
                      ),
                    },
                    {
                      key: "baseline",
                      label: task.workspace?.kind === "directory" ? "输入快照" : "基线提交",
                      children: <Typography.Text copyable className="break-word">{task.workspace?.snapshotId ?? task.workspace?.baseCommit ?? "尚未准备"}</Typography.Text>,
                    },
                    {
                      key: "parents",
                      label: "上游任务",
                      children: task.inputTaskIds?.join(", ") || "—",
                    },
                  ]}
                />
                {!!task.node.skills?.length && <><h4>本次技能快照</h4><Space wrap>{task.node.skills.map(s => <Tag key={s.id} color="cyan">{s.name} · v{s.revision}</Tag>)}</Space></>}
                {!!task.node.skills?.length && <><h4>技能文件下发</h4>{task.node.skills.map(s => { const receipt=task.skillDeliveries?.find(d=>d.id===s.id&&d.revision===s.revision); return <div key={s.id} className="skill-delivery-card"><Tag color={receipt?'green':'default'}>{receipt?'已下发':'待下发'}</Tag><span>{s.name} · v{s.revision}</span>{receipt&&<CodeBlock value={{directory:receipt.directory,deliveredAt:receipt.deliveredAt}}/>}</div>; })}<p className="muted">下发回执表示文件已写入任务目录，不代表 Agent 已读取或执行。</p></>}
                <h4>任务实际输入</h4>
                <CodeBlock value={task.input ?? "等待派发时生成"} />
                <Collapse
                  items={[
                    {
                      key: "snapshot",
                      label: "查看节点与执行命令快照",
                      children: (
                        <CodeBlock
                          value={{
                            node: task.node,
                            command: task.command,
                            roundId: task.roundId,
                            actionId: task.actionId,
                          }}
                        />
                      ),
                    },
                  ]}
                />
              </>
            ),
          },
          ...(task.executionEvidence&&attemptId?[{key:"evidence",label:"关键证据",children:<ExecutionEvidenceView runId={runId} taskId={task.id} attemptId={attemptId} summary={task.executionEvidence}/>}]:[]),
          ...((task.observationGaps?.length||task.sourceGapSummary?.receivedReports)&&attemptId?[{key:"gaps",label:`记录缺口 · ${(task.observationGaps??[]).filter(g=>g.state!=="resolved").length}`,children:<ObservationGapHistoryView runId={runId} taskId={task.id} attemptId={attemptId} gaps={task.observationGaps??[]} sourceSummary={task.sourceGapSummary??null}/>}]:[]),
        ]}
      />
      {task.observationSource&&<ObservationSourceStatus snapshot={task.observationSource}/>}
      {task.observationRecheck&&<Alert className="global-alert" type={task.observationRecheck.state==='failed'?'warning':'info'} showIcon
        title={{queued:'日志核查已排队',collecting:'正在读取原日志来源',completed:'本次日志核查完成',failed:'本次日志核查未完成'}[task.observationRecheck.state]}
        description={<><Typography.Paragraph className="para-tight">仅补取已有记录，原任务结果保持不变。{task.observationRecheck.error?({execution_history_expired:'节点来源已按保留策略清理，平台已收到的记录仍可查看。',records_missing:'仍有缺失记录。',native_impact_unknown:'原生输出影响仍无法确认。',source_unavailable:'来源暂不可达，未认定日志不存在。',source_recheck_unsupported:'节点版本尚不支持人工核查。',source_recheck_forbidden:'节点授权已变更，本次核查已停止。',observation_conflict:'来源或记录存在冲突，需要核对。'}[task.observationRecheck.error]??errorText(task.observationRecheck.error)):''}</Typography.Paragraph><Typography.Text type="secondary">{task.observationRecheck.node?`来源扫描至 ${task.observationRecheck.node.scannedThroughSeq}；节点连续保存至 ${task.observationRecheck.node.receivedThroughSeq}。`:''}截止时间：{date(new Date(task.observationRecheck.deadline).toISOString())}</Typography.Text></>}/>}
      {task.evidenceReview&&<Alert className="global-alert" type="info" showIcon
        title={task.evidenceReview.phase==='exhausted'?'证据核查已结束':'正在核查失败执行的证据'}
        description={`已完成 ${task.evidenceReview.checks.length} / 6 次来源核查；截止时间：${date(new Date(task.evidenceReview.deadline).toISOString())}。仅核查已有记录，关键证据仍无法确认。`}/>}
      {task.observationReceipt && <Typography.Paragraph type="secondary">
        已收到 {receivedCount} 条记录 · 连续收到序号 {task.observationReceipt.receivedThroughSeq} · 节点已知上界 {task.observationReceipt.sourceThroughSeq}
      </Typography.Paragraph>}
      {task.observationSeal && <Alert className="global-alert" type="info" showIcon
        title={task.observationSeal.seal.protocolVersion===2?'已收到失败执行的封存边界':task.observationSeal.verifiedAt?'封存边界已核验':'已收到封存边界，等待记录补齐'}
        description={<><Typography.Paragraph className="para-tight">
          {task.observationSeal.verifiedAt?'平台已核对声明范围内的连续记录和退出引用。':'执行节点已提交封存声明，平台正在核对自己的记录副本。'}
          {task.observationSeal.seal.protocolVersion===2?'原生执行已停止；封存只固定映射记录范围，不代表原生输出完整。':'此状态不代表全部业务证据已核验或完整审计。'}
        </Typography.Paragraph><Typography.Text type="secondary">
          记录范围：1–{task.observationSeal.seal.finalSeq} · 退出引用：{task.observationSeal.seal.exitSeq} ·
          封存时间：{date(task.observationSeal.seal.sealedAt)}
        </Typography.Text></>}/>}
    </>
  );
}
