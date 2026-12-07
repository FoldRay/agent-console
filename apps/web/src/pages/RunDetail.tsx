import {taskTerminalPath} from '../workbench-route';
import {TaskExecutionHistory} from '../TaskExecutionHistory';
import {ApprovalMaterials} from '../ApprovalMaterials';
import { storageKey } from '../draft-storage';
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Collapse,
  Descriptions,
  Empty,
  Form,
  Input,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Timeline,
  Typography,
} from "antd";
import {
  CheckCircleOutlined,
  CodeOutlined,
  FileTextOutlined,
  DownloadOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  SendOutlined,
  StopOutlined,
} from "@ant-design/icons";
import type { PageProps, Run, Task } from "../types";
import {
  api,
  date,
  errorText,
  readStorage,
  terminal,
  useStored,
  writeStorage,
} from "../lib";
import { CodeBlock, PageHeader, Status, useAction } from "../components";
import { ResultReader } from "../ResultReader";
const auditLabels:Record<string,string> = {
  'run.accepted':'工作流已受理','supervisor.accepted':'自主协作已受理','run.cancel_requested':'已请求取消运行',
  'task.prepared':'任务已准备派发','task.accepted':'节点已接收任务','task.cancelled':'任务已取消',
  'run.succeeded':'运行已完成','run.failed':'运行失败','run.cancelled':'运行已取消',
  'decision.delegated':'已分派子任务','decision.asked_user':'等待用户补充','decision.workflow_called':'已调用子工作流',
  'run.title_generated':'运行标题已生成','supervisor.succeeded':'自主协作已完成',
};
function ApprovalPanel({
  run,
  refresh,
  view = "pending",
}: {
  run: Run;
  view?: "pending" | "history";
  refresh: () => Promise<void>;
}) {
  const { busy, perform, message } = useAction();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const all = run.tasks.flatMap((task) =>
    Object.entries(task.approvals).map(([id, approval]) => ({
      task,
      id,
      approval,
    })),
  );
  const pending = all.filter(
    ({ task, id, approval }) =>
      approval.status === "pending" &&
      !task.decisions[id] &&
      Date.parse(approval.request.expiresAt) > Date.now() &&
      !terminal.has(task.state) &&
      task.state !== "cancelling" &&
      !terminal.has(run.state) &&
      !run.cancelRequested,
  );
  const history = all.filter((item) => !pending.includes(item));
  return (
    <>
      {view === "pending" && pending.length > 0 && (
        <Card
          className="approval-card"
          title={
            <Space>
              <span className="connection-dot warning" />
              需要你的审批<Tag color="warning">{pending.length}</Tag>
            </Space>
          }
        >
          {pending.map(({ task, id, approval }) => (
            <div key={`${task.id}:${id}`} className="approval-item">
              <div className="approval-item-body">
                <strong>{task.node.name}</strong>
                <p>
                  {approval.request.interactionKind==='command_execution'?'命令执行':'文件写入'} · 截止{" "}
                  {date(approval.request.expiresAt)}
                </p>
                <ApprovalMaterials approval={approval} />
              </div>
              <div className="approval-actions">
                <Button
                  danger
                  disabled={busy}
                  loading={busy && activeKey === `${task.id}:${id}:deny`}
                  onClick={() => {
                    setActiveKey(`${task.id}:${id}:deny`);
                    void perform(async () => {
                      try {
                        await api(`/api/runs/${run.id}/decision`, {
                          taskId: task.id,
                          interactionId: id,
                          decision: "deny",
                          review: approval.request,
                        });
                        await refresh();
                        void message.success("已提交拒绝");
                      } finally {
                        setActiveKey(null);
                      }
                    });
                  }}
                >
                  拒绝
                </Button>
                <Button
                  type="primary"
                  disabled={busy}
                  loading={busy && activeKey === `${task.id}:${id}:allow`}
                  onClick={() => {
                    setActiveKey(`${task.id}:${id}:allow`);
                    void perform(async () => {
                      try {
                        await api(`/api/runs/${run.id}/decision`, {
                          taskId: task.id,
                          interactionId: id,
                          decision: "allow",
                          review: approval.request,
                        });
                        await refresh();
                        void message.success("已提交批准");
                      } finally {
                        setActiveKey(null);
                      }
                    });
                  }}
                >
                  {approval.request.interactionKind==='command_execution'?'仅批准本次':'批准'}
                </Button>
              </div>
            </div>
          ))}
        </Card>
      )}
      {view === "history" && history.length > 0 && (
        <Collapse
          className="approval-history"
          size="small"
          items={[
            {
              key: "history",
              label: `审批记录 · ${history.length} 项`,
              children: (
                <div>
                  {history.map(({ task, id, approval }) => (
                    <div
                      className="approval-history-row"
                      key={`${task.id}:${id}`}
                    >
                      <span>{task.node.name}</span>
                      <Tag>
                        {task.approvalSources?.[id] === "policy"
                          ? "策略自动批准"
                          : task.decisions[id]?.decision === "allow"
                            ? "人工批准"
                            : task.decisions[id]?.decision === "deny"
                              ? "人工拒绝"
                              : approval.status === "pending"
                                ? "已过期 / 任务已结束"
                                : approval.status}
                      </Tag>
                      <Typography.Text type="secondary">截止 {date(approval.request.expiresAt)}</Typography.Text>
                      <ApprovalMaterials approval={approval} />
                    </div>
                  ))}
                </div>
              ),
            },
          ]}
        />
      )}
    </>
  );
}
export default function RunDetail({
  id,
  openRun,
  initialTaskId = '',
  back, backLabel,
}: PageProps & { id: string; initialTaskId?: string; back: () => void; backLabel:string }) {
  const [run, setRun] = useState<Run | null>(null),
    [error, setError] = useState(""),
    [selected, setSelected] = useState(""),
    [tab, setTab] = useState("overview"),
    { busy, perform, message } = useAction();
  const [texts, setTexts] = useStored<Record<string, string>>(
      "fleet-run-message-drafts",
      {},
    ),
    text = texts[id] ?? "",
    fetchSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++fetchSeq.current;
    const value = await api<Run>(`/api/runs/${encodeURIComponent(id)}`);
    if (seq === fetchSeq.current) {
      setRun(value);
      setError("");
    }
  }, [id]);
  useEffect(() => {
    let disposed = false,
      timer: ReturnType<typeof setTimeout>;
    fetchSeq.current++;
    async function poll() {
      const seq = ++fetchSeq.current;
      try {
        const value = await api<Run>(`/api/runs/${encodeURIComponent(id)}`);
        if (!disposed && seq === fetchSeq.current) {
          setRun(value);
          setError("");
        }
      } catch (e) {
        if (!disposed && seq === fetchSeq.current) setError(errorText(e));
      } finally {
        if (!disposed) timer = setTimeout(() => void poll(), 1500);
      }
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [id]);
  useEffect(() => {
    if (initialTaskId) {
      setSelected(initialTaskId);
      setTab("tasks");
    }
  }, [initialTaskId]);
  if (!run)
    return error ? (
      <Alert
        type="error"
        title={error}
        action={<Button onClick={back}>返回{backLabel}</Button>}
      />
    ) : (
      <div className="page-loading">
        <Spin />
      </div>
    );
  const s = run.supervisor,
    done = terminal.has(run.state),
    name = run.name ?? s?.input.goal ?? run.workflow?.name ?? "运行详情";
  const task =
    run.tasks.find((t) => t.id === selected) ??
    run.tasks.find((t) => !terminal.has(t.state)) ??
    run.tasks[0];
  const control = async (action: string) => {
    await api(`/api/runs/${encodeURIComponent(id)}/control`, { action });
    await refresh();
  };
  const send = async () => {
    const key = `fleet-supervisor-message-${id}`,
      payload = {
        action: "message",
        text,
        ...(s?.question ? { questionId: s.question.id } : {}),
      };
    const previous = readStorage<{
      messageId: string;
      payload: typeof payload;
    } | null>(key, null);
    const pending =
      previous && JSON.stringify(previous.payload) === JSON.stringify(payload)
        ? previous
        : { messageId: crypto.randomUUID(), payload };
    writeStorage(key, pending);
    try {
      await api(`/api/runs/${encodeURIComponent(id)}/control`, {
        messageId: pending.messageId,
        ...pending.payload,
      });
      sessionStorage.removeItem(storageKey(key));
    } catch (e) {
      if ((e as { definitive?: boolean })?.definitive) {
        sessionStorage.removeItem(storageKey(key));
      }
      throw e;
    }
    setTexts((prev) => ({ ...prev, [id]: "" }));
    await refresh();
    void message.success("补充信息已记录");
  };
  const endedTasks = run.tasks.filter((t) => terminal.has(t.state)).length;
  const artifactCount = run.tasks.filter((t) => t.artifact).length;
  const runMetadata = (
<Card className="run-metadata-card">
          <Descriptions
            column={{ xs: 1, sm: 2, lg: 3 }}
            size="small"
            items={[
              {
                key: "id",
                label: "Run ID",
                children: (
                  <Typography.Text copyable className="break-word">
                    {id}
                  </Typography.Text>
                ),
              },
              {
                key: "type",
                label: "编排类型",
                children: s ? "自主协作" : "工作流",
              },
              {
                key: "config",
                label: "来源配置",
                children: run.configName ?? s?.config.definition.name ?? run.workflow?.name,
              },
              {
                key: "version",
                label: "配置版本",
                children: `v${s?.config.revision ?? run.workflow?.source?.revision ?? "—"}`,
              },
              ...(run.caller ? [
                {key:'caller',label:'调用服务',children:<span>{run.caller.name}<br/><Typography.Text type="secondary" copyable>{run.caller.id}</Typography.Text></span>},
                {key:'business-request',label:'业务请求号',children:<Typography.Text copyable>{run.caller.requestId}</Typography.Text>},
              ] : []),
              { key: "time", label: "创建时间", children: date(run.createdAt) },
              {
                key: "mode",
                label: "审批模式",
                children:
                  run.approvalMode === "auto_allowed_files"
                    ? "自动 · 已授权文件"
                    : "手动 · 逐次审批",
              },
              {
                key: "progress",
                label: "已结束任务",
                children: `${run.tasks.filter((t) => terminal.has(t.state)).length} / ${run.tasks.length}`,
              },
              ...(s
                ? [
                    {
                      key: "rounds",
                      label: "决策轮次",
                      children: `${s.rounds.length} / ${s.config.definition.maxRounds}`,
                    },
                    {
                      key: "budget",
                      label: "子任务预算",
                      children: `${run.tasks.filter((t) => t.purpose === "delegation").length} / ${s.config.definition.maxTasks}`,
                    },
                  ]
                : []),
            ]}
          />
        </Card>
  );
  const overview = (
    <div className={`run-overview-grid ${s && !done ? "with-message" : ""}`}>
      <div>
        {s && (
          <Card className="run-goal-card">
            <div className="run-goal-label"><FileTextOutlined />本次目标</div>
            <Typography.Paragraph>{s.input.goal}</Typography.Paragraph>
            <Collapse
              ghost
              items={[
                {
                  key: "criteria",
                  label: "完成标准与参考材料",
                  children: (
                    <>
                      <h4>完成标准</h4>
                      <p className="run-context-text">{s.input.criteria}</p>
                      <h4>参考材料</h4>
                      <p className="run-context-text">{s.input.materials || "未提供"}</p>
                    </>
                  ),
                },
              ]}
            />
          </Card>
        )}
        {s?.final ? (
          <Card
            className="final-result-card"
            title={<Space><CheckCircleOutlined />最终交付</Space>}
            extra={
              <Button
                icon={<DownloadOutlined />}
                href={`/api/runs/${encodeURIComponent(id)}/artifact`}
              >
                下载汇总
              </Button>
            }
          >
            <ResultReader text={s.final.text} />
            <div className="result-evidence">
            <Typography.Paragraph type="secondary">
              完成依据：{s.final.reason}
            </Typography.Paragraph>
            <Space wrap>
              {s.final.evidenceTaskIds.map((taskId) => (
                <Button
                  size="small"
                  key={taskId}
                  onClick={() => {
                    setSelected(taskId);
                    setTab("tasks");
                  }}
                >
                  查看引用任务 {taskId.slice(0, 8)}
                </Button>
              ))}
            </Space>
            </div>
          </Card>
        ) : (
          <Card title={s ? "执行进展" : "工作流结果"}>
            {run.tasks.length ? (
              <div className="task-results">
                {run.tasks.map((t) => (
                  <div key={t.id} className="result-summary">
                    <div className="result-summary-main">
                      <strong>{t.node.name}</strong>
                      <p>
                        {t.node.api?`API · ${t.node.api.definition.name}`:t.node.agentId} ·{" "}
                        {t.purpose === "decision"
                          ? "上层决策"
                          : t.purpose === "delegation"
                            ? "委派任务"
                            : "工作流节点"}
                      </p>
                    </div>
                    <div className="result-summary-actions">
                      <Status value={t.state} />
                      {!t.node.api && <Button size="small" icon={<CodeOutlined/>} href={taskTerminalPath(run.id,t.id)}>打开终端</Button>}
                      <Button
                        size="small"
                        className="btn-task-detail"
                        onClick={() => {
                          setSelected(t.id);
                          setTab("tasks");
                        }}
                      >
                        查看{t.artifact ? "产物" : "详情"}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Empty description="任务已受理，等待创建执行任务。" />
            )}
          </Card>
        )}
      </div>
      {s && !done && <div className="run-message-panel">
        {s && !done && (
          <Card title={s.question ? "回复 Agent 的问题" : "补充信息"}>
            {s.question && (
              <Alert
                type="info"
                showIcon
                title={s.question.text}
                className="global-alert"
              />
            )}
            <Form layout="vertical" onFinish={() => void perform(send)}>
              <Form.Item>
                <Input.TextArea
                  aria-label="补充信息"
                  placeholder="补充目标、回答问题或纠正方向…"
                  value={text}
                  rows={4}
                  maxLength={6000}
                  onChange={(e) => setTexts((prev) => ({ ...prev, [id]: e.target.value }))}
                />
              </Form.Item>
              <Button
                type="primary"
                htmlType="submit"
                icon={<SendOutlined />}
                loading={busy}
                disabled={!text.trim()}
              >
                发送补充信息
              </Button>
            </Form>
          </Card>
        )}
      </div>}
    </div>
  );
  const taskView = task ? (
    <div className="task-grid">
      <div className="task-rail">
        {run.tasks.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-current={t.id === task.id ? "true" : undefined}
            className={`task-nav ${t.id === task.id ? "active" : ""}`}
            onClick={() => setSelected(t.id)}
          >
            <small>
              {t.purpose === "decision"
                ? "上层决策"
                : t.purpose === "delegation"
                  ? "委派任务"
                  : "工作流节点"}
            </small>
            <strong>{t.node.name}</strong>
            <Status value={t.state} />
          </button>
        ))}
      </div>
      <Card className="task-main">
        <TaskExecutionHistory key={`${id}:${task.id}`} task={task} run={run} refresh={refresh} />
      </Card>
    </div>
  ) : (
    <Empty description="尚未创建任务" />
  );
  const rounds = s ? (
    <Card>
      <Timeline
        items={s.rounds.map((round) => {
          const decisionTask = run.tasks.find((t) => t.id === round.taskId);
          return {
            color: round.validationError
              ? "red"
              : round.decision
                ? "green"
                : "gray",
            content: (
              <div className="round-content">
                <div className="round-heading">
                  <strong>
                    第 {round.index} 轮 ·{" "}
                    {round.decision
                      ? ({
                          delegate: "委派任务",
                          call_api: "调用 API",
                          run_workflow: "调用工作流",
                          ask_user: "询问用户",
                          finish: "完成汇总",
                        }[round.decision.type] ?? round.decision.type)
                      : round.validationError
                        ? "校验失败"
                        : decisionTask && terminal.has(decisionTask.state)
                          ? "决策任务已结束"
                          : "正在形成决策"}
                  </strong>
                  <Typography.Text type="secondary">
                    {date(round.at)}
                  </Typography.Text>
                </div>
                <p>
                  {round.decision?.reason ??
                    errorText(
                      round.validationError ??
                        decisionTask?.error ??
                        "等待决策结果与归档",
                    )}
                </p>
                <Space wrap>
                  {(round.actionRunIds??[]).map(runId=><Button size="small" key={runId} onClick={()=>openRun(runId)}>查看子工作流</Button>)}
                  {[round.taskId, ...round.actionTaskIds].map((taskId) => (
                    <Button
                      size="small"
                      key={taskId}
                      onClick={() => {
                        setSelected(taskId);
                        setTab("tasks");
                      }}
                    >
                      {run.tasks.find((t) => t.id === taskId)?.node.name ??
                        taskId.slice(0, 8)}
                    </Button>
                  ))}
                </Space>
                <Collapse
                  size="small"
                  items={[
                    {
                      key: round.id,
                      label: "本轮上下文与结构化决策",
                      children: <CodeBlock value={round} />,
                    },
                  ]}
                />
              </div>
            ),
          };
        })}
      />
      {!s.rounds.length && <Empty description="等待首轮决策" />}
    </Card>
  ) : null;
  return (
    <div className="run-detail-page">
      {run.parent?<Button type="link" onClick={()=>openRun(run.parent!.runId)}>返回上层 Agent 运行</Button>:null}
      <PageHeader
        eyebrow={`${s ? "AGENT LOOP" : "WORKFLOW"} / ${id.slice(0, 8)}`}
        title={name}
        back={back}
        backLabel={backLabel}
        actions={
          <>
            <Status value={run.state} />
            {!done && (
              <>
                {s && (
                  <Button
                    disabled={busy}
                    icon={
                      s.paused ? (
                        <PlayCircleOutlined />
                      ) : (
                        <PauseCircleOutlined />
                      )
                    }
                    onClick={() =>
                      void perform(() => control(s.paused ? "resume" : "pause"))
                    }
                  >
                    {s.paused ? "继续协作" : "暂停派生"}
                  </Button>
                )}
                <Popconfirm
                  title="取消本次运行？"
                  description="系统会停止后续派发，并请求取消正在执行的任务。"
                  onConfirm={() =>
                    perform(async () => {
                      await api(`/api/runs/${encodeURIComponent(id)}/cancel`, {});
                      await refresh();
                    })
                  }
                >
                  <Button danger disabled={busy} icon={<StopOutlined />}>
                    取消运行
                  </Button>
                </Popconfirm>
              </>
            )}
          </>
        }
      />
      {!!run.observationSummary?.openIncidents&&<Alert className="global-alert" type="warning" showIcon title="运行过程记录不完整" description={`${run.observationSummary.openIncidents} 次执行仍有记录缺口或采集故障，包含历史尝试。请在执行任务中选择对应执行记录查看；新尝试不会覆盖旧记录的缺口。`}/>}
      {run.workflowRuns?.length?<Card title="调用的工作流" size="small" className="run-workflow-children">
        <Space orientation="vertical" className="stack-full">
          {run.workflowRuns.map(child=><Space key={child.id} wrap><Button type="link" onClick={()=>openRun(child.id)}>{child.name}</Button><Typography.Text type="secondary">v{child.workflowRevision}</Typography.Text><Status value={child.state}/><Typography.Text type="secondary">已结束 {child.completed} / {child.taskCount} 个节点</Typography.Text></Space>)}
        </Space>
      </Card>:null}
      <div className="run-facts">
        <div><span>{run.workflowRuns?.length?'本级已结束任务':'已结束任务'}</span><strong>{endedTasks}<small> / {run.tasks.length}</small></strong></div>
        <div><span>{run.workflowRuns?.length?'本级待结束任务':'待结束任务'}</span><strong>{run.tasks.length - endedTasks}</strong></div>
        <div><span>已归档任务产物</span><strong>{artifactCount}<small>份</small></strong></div>
        <div><span>{s ? "决策轮次" : "失败任务"}</span><strong>{s ? s.rounds.length : run.tasks.filter((t) => t.state === "failed").length}{s && <small> / {s.config.definition.maxRounds}</small>}</strong></div>
      </div>
      <Collapse className="run-metadata" size="small" ghost items={[{
        key: "info", label: `运行信息 · ${date(run.createdAt)} · ${run.approvalMode === "auto_allowed_files" ? "自动模式" : "手动审批"}`,
        children: runMetadata,
      }]} />
      {error && <Alert type="error" title={error} className="global-alert" />}
      {s && (s.error || s.stopReason) && (
        <Alert
          showIcon
          type="warning"
          title={errorText(s.stopReason ?? s.error)}
          className="global-alert"
        />
      )}
      {s?.paused && !done && (
        <Alert
          showIcon
          type="info"
          title="已暂停新增派生与派发，已有任务继续采集并等待审批。"
          className="global-alert"
        />
      )}
      <ApprovalPanel run={run} refresh={refresh} />
      {s?.question && !done && tab !== "overview" && (
        <Alert
          className="global-alert"
          type="info"
          showIcon
          title={s.question.text}
          action={<Button onClick={() => setTab("overview")}>回复问题</Button>}
        />
      )}
      <Tabs
        className="run-tabs"
        activeKey={tab}
        onChange={setTab}
        items={[
          { key: "overview", label: "运行概览", children: overview },
          {
            key: "tasks",
            label: `执行任务 · ${run.tasks.length}`,
            children: taskView,
          },
          ...(s
            ? [
                {
                  key: "rounds",
                  label: `决策历史 · ${s.rounds.length}`,
                  children: rounds,
                },
              ]
            : []),
          {
            key: "audit",
            label: "上下文与审计",
            children: (
              <Card title="上下文与审计" className="run-audit-card">
                <ApprovalPanel run={run} refresh={refresh} view="history" />
                <Collapse
                  items={[
                    {
                      key: "config",
                      label: "运行配置快照",
                      children: (
                        <CodeBlock
                          value={
                            s
                              ? {
                                  config: s.config,
                                  roles: s.roles,
                                  input: s.input,
                                }
                              : run.workflow
                          }
                        />
                      ),
                    },
                    {
                      key: "messages",
                      label: `用户补充记录 · ${s?.messages.length ?? 0}`,
                      children: s?.messages.length ? <><ul className="audit-entries">{s.messages.map(m =>
                        <li key={m.id}><time dateTime={m.at}>{date(m.at)}</time><span>{m.text}</span></li>
                      )}</ul><details><summary>原始记录</summary><CodeBlock value={s.messages}/></details></> : <Empty description="暂无用户补充"/>,
                    },
                    {
                      key: "audit",
                      label: `控制与状态记录 · ${run.audit.length}`,
                      children: run.audit.length ? <><ul className="audit-entries">{run.audit.map((entry,index) =>
                        <li key={index}><time dateTime={entry.at}>{date(entry.at)}</time><span title={entry.action}>{auditLabels[entry.action] ?? entry.action}</span></li>
                      )}</ul><details><summary>原始记录</summary><CodeBlock value={run.audit}/></details></> : <Empty description="暂无控制与状态记录"/>,
                    },
                  ]}
                />
              </Card>
            ),
          },
        ]}
      />
    </div>
  );
}
