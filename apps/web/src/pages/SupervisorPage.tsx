import { executionAgents, executionAvailability, executionLabel, executionSummary, selectedExecutionMode } from '../execution-resources';
import { useEffect, useRef, useState, type ComponentRef } from "react";
import {
  Button,
  Alert,
  Card,
  Checkbox,
  Collapse,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,

  Select,
  Space,

  Tabs,
  Tag,
  Typography,
} from "antd";
import {
  ArrowRightOutlined,
  CheckCircleOutlined,
  FileTextOutlined,
  HistoryOutlined,
  RobotOutlined,
  SettingOutlined,
  PlayCircleOutlined,
  SaveOutlined,
} from "@ant-design/icons";
import type { PageProps, Run, SupervisorDefinition } from "../types";
import { date, latest, launchOnce, useDraft, useStored } from "../lib";
import { ModeSelect, PageHeader, Status, useAction } from "../components";
export default function SupervisorPage(props: PageProps) {
  const { state, catalog, refreshCatalog, openRun } = props,
    agents = executionAgents(state),
    roles = latest(catalog.roles);
  const create = (): SupervisorDefinition => ({
    name: "自主协作",
    description: "理解目标，委派合适的职责，并基于执行结果持续推进。",
    prompt:
      "先理解目标和完成条件，选择合适的职责委派任务。根据实际结果补充、审阅或汇总；缺少关键资料时询问用户。控制任务数量，避免无效循环，最终交付有依据的中文内容。",
    plannerAgentId: agents.find(a => executionAvailability(state, a.id).state === 'ready')?.id ?? agents[0]?.id ?? "",
    agentIds: agents.map((a) => a.id),
    roles: roles
      .filter((r) =>
        ["planner", "writer", "reviewer", "synthesizer"].includes(r.id),
      )
      .map((r) => ({ id: r.id, revision: r.revision })),
    maxRounds: 6,
    maxTasks: 10,
    maxMinutes: 30,
  });
  const editor = useDraft(
      "fleet-supervisor-drafts",
      catalog.supervisors,
      create,
      create,
    ),
    { draft, change } = editor,
    d = draft.definition;
  const firstReady = agents.find(agent => executionAvailability(state, agent.id).state === 'ready')?.id;
  useEffect(() => {
    if (!draft.revision && !d.plannerAgentId && firstReady) {
      change(previous => previous.plannerAgentId ? previous : {
        ...previous, plannerAgentId:firstReady, agentIds:previous.agentIds.length ? previous.agentIds : [firstReady],
      });
    }
  }, [change, draft.revision, d.plannerAgentId, firstReady]);
  const { busy, perform, message } = useAction();
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [configurationTab, setConfigurationTab] = useState("basic");
  const configure = (tab = "basic") => {
    setConfigurationTab(tab);
    setConfigurationOpen(true);
  };
  const recentRuns = state.runs
    .filter((run) => run.kind === "supervisor")
    .slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 3);
  const selectedRoles = d.roles.map((selection) => ({
    ...selection,
    definition: catalog.roles.find((r) => r.id === selection.id && r.revision === selection.revision)?.definition,
  }));
  const plannerAvailability = d.plannerAgentId ? executionAvailability(state, d.plannerAgentId) : null;
  const plannerMode = selectedExecutionMode(state,d.plannerAgentId);
  const selectedSummary = executionSummary(state, d.agentIds);
  const selectedOnline = state.executionResources?.filter(resource => d.agentIds.includes(resource.id) && resource.published && resource.online).length ?? 0;
  const [input, setInput] = useStored("fleet-supervisor-input", {
    goal: "",
    materials: "",
    criteria: "",
  });
  const [touched,setTouched]=useState({goal:false,criteria:false});
  const goalField = useRef<ComponentRef<typeof Input.TextArea>>(null);
  const criteriaField = useRef<ComponentRef<typeof Input.TextArea>>(null);
  const goalMissing = !input.goal.trim();
  const criteriaMissing = !input.criteria.trim();
  let launchHint = "";
  if (!d.plannerAgentId) launchHint = agents.length ? "请在执行设置中选择 Agent。" : "开始前需要连接一个可执行任务的 Agent。";
  else if (plannerAvailability?.state === "unavailable") launchHint = plannerAvailability.description;
  else if (!state.online) launchHint = "等待执行节点连接。";
  const agentOptions = [
    ...new Set([...agents.map((a) => a.id), d.plannerAgentId, ...d.agentIds]),
  ].filter(Boolean).map((id) => ({ value: id, label: executionLabel(state,id) }));
  const save = async () => {
    const saved = await editor.save("supervisors");
    refreshCatalog();
    return saved;
  };
  const form = (
    <Form layout="vertical">
      <Form.Item
        label="协作指令"
        required
        extra="定义它如何判断、委派和验收，每次运行的目标在主页面填写。"
      >
        <Input.TextArea
          aria-label="协作指令"
          value={d.prompt}
          maxLength={8000}
          autoSize={{ minRows: 7, maxRows: 14 }}
          onChange={(e) => change({ ...d, prompt: e.target.value })}
        />
      </Form.Item>
    </Form>
  );
  const capabilities = (
    <>
      <Typography.Paragraph type="secondary">
        限定可委派的职责与 Agent，版本随本次运行固定。
      </Typography.Paragraph>
      <div className="field-heading">允许委派的职责</div>
      <div className="role-choice-list">
        {roles.map((r) => {
          const chosen = d.roles.find((v) => v.id === r.id);
          return (
            <div className={`role-choice ${chosen ? "chosen" : ""}`} key={r.id}>
              <Checkbox
                checked={!!chosen}
                onChange={(e) =>
                  change({
                    ...d,
                    roles: e.target.checked
                      ? [...d.roles, { id: r.id, revision: r.revision }]
                      : d.roles.filter((v) => v.id !== r.id),
                  })
                }
              >
                <strong>{r.definition.name}</strong>
                <small>{r.definition.description}</small>
              </Checkbox>
              <Select
                size="small"
                aria-label={`${r.definition.name}版本`}
                disabled={!chosen}
                value={chosen?.revision ?? r.revision}
                options={catalog.roles
                  .filter((v) => v.id === r.id)
                  .map((v) => ({ value: v.revision, label: `v${v.revision}` }))}
                onChange={(revision) =>
                  change({
                    ...d,
                    roles: d.roles.map((v) =>
                      v.id === r.id ? { id: r.id, revision } : v,
                    ),
                  })
                }
              />
            </div>
          );
        })}
      </div>
      <Form layout="vertical">
        <Form.Item label="允许执行子任务的 Agent" required extra="各 Agent 沿用本机发布的执行模式；加入允许列表不会扩大权限。">
          <Select
            aria-label="执行 Agent 白名单"
            mode="multiple"
            value={d.agentIds}
            options={agentOptions}
            onChange={(agentIds) => change({ ...d, agentIds })}
          />
        </Form.Item>
        <Form.Item label="允许调用的工作流" extra="固定所选版本；流程内的 Agent 需在上方允许列表中，流程节点计入子任务预算。">
          <Select
            aria-label="允许调用的工作流"
            mode="multiple"
            placeholder="可选，复用已有流程"
            value={(d.workflows??[]).map(w=>`${w.id}@${w.revision}`)}
            options={[
              ...catalog.workflows.map(w=>({value:`${w.id}@${w.revision}`,label:`${w.definition.name} · v${w.revision}`})),
              ...(d.workflows??[]).filter(ref=>!catalog.workflows.some(w=>w.id===ref.id&&w.revision===ref.revision)).map(ref=>({value:`${ref.id}@${ref.revision}`,label:`${ref.id} · v${ref.revision}`})),
            ]}
            onChange={(values:string[])=>{
              const refs=values.map(value=>{const split=value.lastIndexOf('@');return{id:value.slice(0,split),revision:Number(value.slice(split+1))};});
              change({...d,workflows:[...new Map(refs.map(ref=>[ref.id,ref])).values()]});
            }}
          />
        </Form.Item>
      </Form>
    </>
  );
  const budgets = (
    <>
      <Typography.Paragraph type="secondary">
        达到预算后停止新增派生，已产生的任务和结果仍可查看。
      </Typography.Paragraph>
      <Form layout="vertical">
        {(
          [
            { key: "maxRounds", label: "最多决策轮次", max: 12 },
            { key: "maxTasks", label: "最多子任务", max: 30 },
            { key: "maxMinutes", label: "总时限（分钟）", max: 120 },
          ] as const
        ).map((f) => (
          <Form.Item key={f.key} label={f.label}>
            <InputNumber
              aria-label={f.label}
              min={1}
              max={f.max}
              value={d[f.key]}
              onChange={(value) =>
                value !== null && change({ ...d, [f.key]: value })
              }
              style={{ width: "100%" }}
            />
          </Form.Item>
        ))}
      </Form>
    </>
  );
  const saveConfiguration = () => void perform(async () => {
    await save();
    void message.success("执行设置已保存");
  });
  return (
    <div className="supervisor-workspace">
      <PageHeader title="自主协作" description="Agent 会按目标拆分任务，执行后汇总结果。" />
      <div className="supervisor-launch-grid">
        <Card className="goal-composer">
          <Form layout="vertical" onFinish={() => void perform(async () => {
            if (launchHint) return;
            if (goalMissing || criteriaMissing) {
              setTouched({ goal: true, criteria: true });
              (goalMissing ? goalField : criteriaField).current?.focus();
              return;
            }
            const values = { ...input, approvalMode: props.approvalMode };
            const saved = await save();
            const run = await launchOnce<Run>("fleet-supervisor-pending", "/api/supervisor-runs", {
              supervisorId: saved.id, revision: saved.revision, ...values,
            });
            openRun(run.id);
          })}>
            <Form.Item htmlFor="supervisor-goal" label="任务目标" required className="goal-field" validateStatus={touched.goal && goalMissing ? "error" : ""} help={touched.goal && goalMissing ? <span id="supervisor-goal-error">请填写任务目标</span> : undefined}>
              <Input.TextArea
                id="supervisor-goal" ref={goalField} aria-label="任务目标"
                aria-invalid={touched.goal && goalMissing} aria-describedby={touched.goal && goalMissing ? "supervisor-goal-error" : undefined}
                onBlur={()=>setTouched(t=>({...t,goal:true}))} value={input.goal} maxLength={6000}
                autoSize={{ minRows: 3, maxRows: 12 }}
                placeholder="例如：分析产品的使用场景，并整理一份可执行的入门方案…"
                onChange={(e) => setInput({ ...input, goal: e.target.value })}
              />
            </Form.Item>
            <Form.Item htmlFor="supervisor-criteria" label={<Space size={7}><CheckCircleOutlined />完成标准</Space>} required validateStatus={touched.criteria && criteriaMissing ? "error" : ""} help={touched.criteria && criteriaMissing ? <span id="supervisor-criteria-error">请填写完成标准</span> : undefined}>
              <Input.TextArea
                id="supervisor-criteria" ref={criteriaField} aria-label="完成标准"
                aria-invalid={touched.criteria && criteriaMissing} aria-describedby={touched.criteria && criteriaMissing ? "supervisor-criteria-error" : undefined}
                onBlur={()=>setTouched(t=>({...t,criteria:true}))} value={input.criteria} maxLength={2000}
                autoSize={{ minRows: 2, maxRows: 6 }}
                placeholder="怎样才算完成？描述需要交付的内容和要求。"
                onChange={(e) => setInput({ ...input, criteria: e.target.value })}
              />
            </Form.Item>
            <Collapse className="materials-collapse" ghost defaultActiveKey={input.materials ? ["materials"] : []}
              items={[{key: "materials", label: <Space size={8}><FileTextOutlined />参考材料<span className="optional-label">可选</span></Space>, children:
                <Input.TextArea aria-label="参考材料" value={input.materials} maxLength={10000}
                  autoSize={{ minRows: 3, maxRows: 9 }} placeholder="补充背景、约束或已有资料…"
                  onChange={(e) => setInput({ ...input, materials: e.target.value })}
                />,
              }]}
            />
            <div className="composer-footer">
              <div className="composer-launch-actions">
                <ModeSelect {...props} />
                <Button type="primary" htmlType="submit" size="large" icon={<PlayCircleOutlined aria-hidden="true" />}
                  loading={busy} disabled={!!launchHint} aria-describedby="launch-guidance"
                >开始协作</Button>
              </div>
              <p id="launch-guidance">{launchHint || (plannerAvailability?.state === "waiting" ? plannerAvailability.description : draft.dirty ? "启动时将保存当前配置。" : "")}
                {!agents.length && !d.plannerAgentId && <a href="/nodes?view=execution">接入执行 Agent</a>}
              </p>
            </div>
          </Form>
        </Card>
        <aside className="supervisor-summary" aria-label="执行设置摘要">
          <Card className="supervisor-profile">
            <div className="summary-heading"><span>执行设置</span><Button type="text" size="small" icon={<SettingOutlined />} onClick={() => configure()}>设置</Button></div>
            {agentOptions.length > 0 && <div className="supervisor-identity">
              <span className="supervisor-avatar"><RobotOutlined /></span>
              <Select<string> aria-label="使用的 Agent" placeholder="选择决策 Agent" value={d.plannerAgentId || null} options={agentOptions}
                onChange={(plannerAgentId) => change({ ...d, plannerAgentId })}
              />
            </div>}
            {plannerMode && <Typography.Paragraph type="secondary">{plannerMode.description}</Typography.Paragraph>}
            <div className="supervisor-revision">
              <Typography.Text type="secondary">{editor.hasConflict ? `服务端已更新至 v${editor.remote!.revision}（当前基于 v${draft.revision}）` : draft.dirty ? "有未保存修改" : `设置已保存${draft.revision ? ` · v${draft.revision}` : ""}`}</Typography.Text>
              {draft.dirty && !editor.hasConflict && <Button size="small" loading={busy} onClick={saveConfiguration}>保存设置</Button>}
            </div>
            <div className="summary-section">
              <div className="summary-heading"><span>协作能力 <small>{d.roles.length} 项职责</small></span><Button type="link" size="small" onClick={() => configure("capabilities")}>管理</Button></div>
              <div className="capability-tags">{selectedRoles.length ? selectedRoles.map((r) => <Tag key={r.id}>{r.definition?.name ?? r.id}<span>v{r.revision}</span></Tag>) : <Typography.Text type="secondary">尚未选择职责</Typography.Text>}</div>
              {d.agentIds.length > 0 && <p className="summary-caption">已选 {d.agentIds.length} 个执行 Agent · 在线 {selectedOnline} 个 · 在线代码开发 {selectedSummary.developmentOnline} 个</p>}
              {d.agentIds.length > 0 && plannerAvailability && selectedSummary.developmentOnline === 0 ? <Alert className="execution-readiness" showIcon type="info" title={selectedSummary.development ? '已选开发节点均离线' : '尚未选择代码开发节点'} description={selectedSummary.development ? '代码任务需要等待这些节点重新连接，或在能力范围中选择其他已发布节点。' : '当前执行范围不能直接修改项目并运行测试。接入并选择代码开发节点后即可委派开发任务。'} action={<Button size="small" onClick={() => configure('capabilities')}>配置执行节点</Button>} /> : null}
            </div>
            <div className="summary-section">
              <div className="summary-heading"><span>执行预算</span><Button type="link" size="small" onClick={() => configure("budgets")}>调整</Button></div>
              <div className="budget-summary">
                <div><strong>{d.maxRounds}<small>轮</small></strong><span>决策上限</span></div>
                <div><strong>{d.maxTasks}<small>个</small></strong><span>子任务上限</span></div>
                <div><strong>{d.maxMinutes}<small>分钟</small></strong><span>总时限</span></div>
              </div>
            </div>
          </Card>

        </aside>
      </div>
      <section className="supervisor-recent" aria-label="自主协作最近运行">
        <div className="recent-heading"><h2>最近运行</h2><a href="/runs?kind=supervisor">查看全部运行</a></div>
        <Card className="recent-runs-card">
          {recentRuns.length ? recentRuns.map((run) => (
            <div
              className="recent-run"
              key={run.id}
              role="button"
              tabIndex={0}
              onClick={() => openRun(run.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openRun(run.id);
                }
              }}
            >
              <span className="recent-run-icon"><HistoryOutlined /></span>
              <div className="recent-run-name"><strong>{run.name}</strong><span>{date(run.createdAt)}<i>·</i>{run.id.slice(0, 8)}</span></div>
              <Status value={run.state} />
              <span className="recent-run-progress">{run.completed} / {run.taskCount} 个任务已结束</span>
              <Button type="text" icon={<ArrowRightOutlined />} aria-label={`查看运行 ${run.id}`} onClick={(e) => { e.stopPropagation(); openRun(run.id); }} />
            </div>
          )) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有运行记录，提交一个目标开始协作" />}
        </Card>
      </section>
      <Drawer title="执行设置" open={configurationOpen} onClose={() => setConfigurationOpen(false)}
        size="min(560px, 100vw)" className="supervisor-settings"
        footer={<div className="settings-footer"><Typography.Text type="secondary">{editor.hasConflict ? `服务端已更新至 v${editor.remote!.revision}` : draft.dirty ? "有未保存修改" : "设置已保存"}</Typography.Text><Space>{(draft.dirty || editor.hasConflict) && <Button disabled={busy} onClick={() => editor.reset()}>{editor.hasConflict ? "同步最新版本" : "重置修改"}</Button>}<Button onClick={() => setConfigurationOpen(false)}>完成</Button><Button type="primary" icon={<SaveOutlined />} loading={busy} onClick={saveConfiguration}>保存设置</Button></Space></div>}
      >
        <Form layout="vertical">
          <Form.Item label="协作配置" htmlFor="supervisor-configuration">
            <div className="supervisor-configuration-picker">
              <Select id="supervisor-configuration" aria-label="协作配置" value={draft.id} onChange={editor.select}
                options={editor.options.map(option => ({value: option.id, label: option.definition.name + ('dirty' in option && option.dirty ? ' · 未保存' : '')}))} />
              <Button disabled={busy} onClick={() => editor.fresh({ ...structuredClone(d), name: `${d.name} 副本` })}>复制为新配置</Button>
            </div>
          </Form.Item>
        </Form>
        <Tabs activeKey={configurationTab} onChange={setConfigurationTab} items={[
          {key: "basic", label: "协作指令", children: form},
          {key: "capabilities", label: `能力范围 · ${d.roles.length}`, children: capabilities},
          {key: "budgets", label: "执行预算", children: budgets},
        ]} />
      </Drawer>
    </div>
  );
}
