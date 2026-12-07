import {ArtifactOutputsEditor,invalidArtifactOutputs} from '../ArtifactOutputsEditor';
import { executionAgents, executionAvailability, executionLabel, selectedExecutionMode } from '../execution-resources';
import { useCallback, useState, useMemo } from "react";
import {
  App,
  Button,
  Card,
  Collapse,
  Empty,
  Form,
  Input,
  Tooltip,
  Select,
  Space,
  Tag,
  Typography,
} from "antd";
import {
  ApartmentOutlined,
  CopyOutlined,
  DeleteOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
} from "@ant-design/icons";
import { validateGraph } from "@agent-console/workflow";
import type { Edge, StudioNode } from "@agent-console/workflow";
import type { PageProps, Run, WorkflowDefinition } from "../types";
import { errorText, latest, launchOnce, useDraft, readStorage } from "../lib";
import { migrateLegacyWorkflow } from "../workflow-draft";
import { ModeSelect, PageHeader, Revision, useAction } from "../components";
import { WorkflowCanvas } from "../workflow/WorkflowCanvas";
import { commitPositions, nextNodePosition } from "../workflow/canvas-state";
import type { PositionCommit } from "../workflow/canvas-state";
export default function WorkflowPage(props: PageProps) {
  const { catalog, state, refreshCatalog, openRun } = props,
    roles = latest(catalog.roles),
    agents = executionAgents(state);
  const agentLabels = useMemo(()=>Object.fromEntries((state.executionResources??[]).map(r=>[r.id,`${r.deviceName} · ${r.registrationId} · ${r.workspaceId}${r.published?'':'（已撤回）'}`])),[state.executionResources]);
  const editor = useDraft<WorkflowDefinition>(
      "fleet-studio-drafts",
      catalog.workflows,
      () => ({ name: "新的工作流", nodes: [], edges: [] }),
      () =>
        migrateLegacyWorkflow(
          readStorage("fleet-demo-draft", null),
          roles.find((r) => r.id === "writer")?.revision ?? 1,
        ) ?? { name: "新的工作流", nodes: [], edges: [] },
    ),
    { draft, change } = editor,
    d = draft.definition;
  const [selected, setSelected] = useState<string | null>(null),
    { busy, perform, message } = useAction(),
    { modal } = App.useApp();
  const node = d.nodes.find((n) => n.id === selected),
    role = node
      ? catalog.roles.find(
          (r) => r.id === node.roleId && r.revision === node.roleRevision,
        )
      : null;
  const updateNode = (part: Partial<StudioNode>) =>
    node &&
    change({
      ...d,
      nodes: d.nodes.map((n) => (n.id === node.id ? { ...n, ...part } : n)),
    });
  const setEdges = useCallback((edges: Edge[]) => {
    try {
      validateGraph(d.nodes, edges);
      change({ ...d, edges });
    } catch (e) {
      void message.error(errorText(e));
    }
  }, [d, change, message]);
  const commitNodePositions = useCallback((positions: PositionCommit[]) => {
    change((current) => commitPositions(current, positions));
  }, [change]);
  const deleteEdge = useCallback((edge: Edge) => {
    modal.confirm({
      title: "删除这条依赖？",
      content: "下游节点将不再等待该上游节点。",
      onOk: () => setEdges(d.edges.filter((v) => v.from !== edge.from || v.to !== edge.to)),
    });
  }, [d.edges, setEdges, modal]);
  const deleteNode = useCallback((id: string) => {
    modal.confirm({
      title: "删除当前节点及其连线？",
      okText: "删除", cancelText: "取消", okButtonProps: {danger:true},
      onOk: () => {
        change(current => ({...current, nodes: current.nodes.filter(n => n.id !== id),
          edges: current.edges.filter(e => e.from !== id && e.to !== id)}));
        setSelected(null);
      },
    });
  }, [change, modal]);
  const addNode = () => {
    const r = roles[0];
    if (!r) return;
    const n = {
      id: crypto.randomUUID(),
      name: r.definition.name,
      roleId: r.id,
      roleRevision: r.revision,
      agentId: agents[0]?.id ?? "",
      prompt: "",
      ...nextNodePosition(d.nodes),
    };
    change({ ...d, nodes: [...d.nodes, n] });
    setSelected(n.id);
  };
  const example = () => {
    const preferred = ["planner", "writer", "reviewer", "synthesizer"];
    const nodes = preferred.map((id, i) => {
      const r = roles.find((v) => v.id === id) ?? roles[0]!;
      return {
        id: crypto.randomUUID(),
        name: r.definition.name,
        roleId: r.id,
        roleRevision: r.revision,
        agentId: agents[0]?.id ?? "",
        prompt:
          i === 0 ? "分析当前项目的使用场景" : "结合上游材料完成你的职责",
        x: [40, 360, 360, 680][i]!,
        y: [190, 60, 320, 190][i]!,
      };
    });
    change({
      name: d.name,
      nodes,
      edges: [
        { from: nodes[0]!.id, to: nodes[1]!.id },
        { from: nodes[0]!.id, to: nodes[2]!.id },
        { from: nodes[1]!.id, to: nodes[3]!.id },
        { from: nodes[2]!.id, to: nodes[3]!.id },
      ],
    });
    setSelected(nodes[0]!.id);
  };
  const badOutputNodes = d.nodes.filter(n => invalidArtifactOutputs(n.outputs));
  const unnamedNodeIndex = d.nodes.findIndex(n => !n.name.trim());
  const unavailableAgents = d.nodes.filter(n => !n.api &&
    executionAvailability(state,n.agentId ?? '').state === 'unavailable');
  const executionIssues = [node && badOutputNodes.includes(node) && "输出路径无效",
    node && unavailableAgents.includes(node) && "Agent 不可用"].filter(Boolean).join("、");
  const definitionIssue = !d.name.trim() ? "请填写工作流名称" :
    !d.nodes.length ? "请先添加一个节点" :
    unnamedNodeIndex >= 0 ? `请填写第 ${unnamedNodeIndex + 1} 个节点的名称` :
    badOutputNodes.length ? `请修正「${badOutputNodes[0]!.name}」的输出文件配置` : "";
  const runUnavailable = definitionIssue ? definitionIssue :
    !state.online && d.nodes.some(n=>!n.api) ? "等待执行节点连接" :
    unavailableAgents.length ? `请为「${unavailableAgents[0]!.name}」选择可用的 Agent` :
    "";
  const save = async () => {
    const saved = await editor.save("workflows");
    refreshCatalog();
    return saved;
  };
  const select = (id: string) => {
    editor.select(id);
    setSelected(null);
  };
  return (
    <>
      <PageHeader
        title="工作流"
        description="连接可复用的职责，让任务沿明确的依赖关系协作执行。"
        actions={
          <>
            <Button
              icon={<PlusOutlined />}
              disabled={busy}
              onClick={() => {
                editor.fresh();
                setSelected(null);
              }}
            >
              新建工作流
            </Button>
            <Button
              icon={<SaveOutlined />}
              disabled={!!definitionIssue}
              title={definitionIssue || undefined}
              loading={busy}
              onClick={() =>
                void perform(async () => {
                  await save();
                  void message.success("工作流已保存");
                })
              }
            >
              保存
            </Button>
            <Tooltip title={runUnavailable}>
              <span tabIndex={runUnavailable ? 0 : undefined} aria-label={runUnavailable || undefined}><Button
              type="primary"
              icon={<PlayCircleOutlined />}
              loading={busy}
              disabled={!!runUnavailable}
              onClick={() =>
                void perform(async () => {
                  const mode = props.approvalMode;
                  const saved = await save();
                  const run = await launchOnce<Run>(
                    "fleet-demo-pending",
                    "/api/runs",
                    {
                      workflowId: saved.id,
                      revision: saved.revision,
                      approvalMode: mode,
                    },
                  );
                  openRun(run.id);
                })
              }
            >
              运行工作流
            </Button></span></Tooltip>
          </>
        }
      />
      <div className="configuration-bar">
        <Select
          className="workflow-picker"
          aria-label="选择工作流"
          value={draft.id}
          onChange={select}
          options={editor.options.map((v) => ({
            value: v.id,
            label: v.definition.name + ('dirty' in v && v.dirty ? ' · 未保存' : ''),
          }))}
        />
        <Revision revision={draft.revision} dirty={draft.dirty} />
        <Button
          type="text"
          icon={<CopyOutlined />}
          disabled={busy}
          onClick={() =>
            editor.fresh({ ...structuredClone(d), name: `${d.name} 副本` })
          }
        >
          复制
        </Button>
        {(draft.dirty || editor.hasConflict) && (
          <Button
            type="text"
            disabled={busy}
            onClick={() => {
              editor.reset();
              setSelected(null);
            }}
          >
            {editor.hasConflict ? `同步最新版本 (v${editor.remote!.revision})` : "重置修改"}
          </Button>
        )}
        <ModeSelect {...props} />
      </div>
      <div className="studio-grid">
        <Card
          className="canvas-card"
          styles={{ body: { padding: 0 } }}
          title={
            <Space>
              <ApartmentOutlined />
              <span>编排画布</span>
              <Tag>{d.nodes.length} 个节点</Tag>
            </Space>
          }
          extra={
            <Space>
              <Button
                size="small"
                disabled={!roles.length}
                onClick={() =>
                  d.nodes.length
                    ? modal.confirm({
                        title: "替换为分支汇合示例？",
                        content:
                          "当前画布将替换为四个节点，保存后才更新配置版本。",
                        onOk: example,
                      })
                    : example()
                }
              >
                分支示例
              </Button>
              <Button
                size="small"
                icon={<PlusOutlined />}
                disabled={!roles.length || d.nodes.length >= 20}
                onClick={addNode}
              >
                添加节点
              </Button>
            </Space>
          }
        >
          <div className="graph-canvas">
            <WorkflowCanvas
              key={draft.id}
              agentLabels={agentLabels}
              definitionNodes={d.nodes}
              definitionEdges={d.edges}
              roles={catalog.roles}
              selected={selected}
              onSelect={setSelected}
              onPositionsCommit={commitNodePositions}
              onEdgesChange={setEdges}
              onNodeDelete={deleteNode}
              onEdgeDelete={deleteEdge}
            />
            {!d.nodes.length && (
              <div className="canvas-empty">
                <Empty description={roles.length ? "从一个职责节点开始编排" : "职责库中还没有可添加的职责"}>
                  {roles.length ? <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={addNode}
                  >
                    添加第一个节点
                  </Button> : <Button href="/roles">前往职责库</Button>}
                </Empty>
              </div>
            )}
          </div>
          <div className="canvas-footer">
            <span>从右侧圆点连接下游 · 点击连线查看或删除</span>
            <span>{d.edges.length} 条依赖</span>
          </div>
        </Card>
        <Card
          title={node ? "节点属性" : "工作流属性"}
          className="node-properties"
          extra={
            node && (
              <Button type="text" danger aria-label="删除节点" icon={<DeleteOutlined />} onClick={() => deleteNode(node.id)}/>
            )
          }
        >
          <Form layout="vertical">
            <Form.Item label="工作流名称" required>
              <Input
                aria-label="工作流名称"
                value={d.name}
                maxLength={120}
                onChange={(e) => change({ ...d, name: e.target.value })}
              />
            </Form.Item>
            {node ? (
              <Collapse className="node-property-groups" defaultActiveKey={["basic","role","execution"]} items={[
                {
                  key: "basic", label: "基础信息",
                  extra: !node.name.trim() && <Typography.Text type="danger">缺少节点名称</Typography.Text>,
                  children: (<>
                    <Form.Item label="节点名称" required validateStatus={node.name.trim() ? "" : "error"}>
                      <Input
                        aria-label="节点名称"
                        aria-invalid={!node.name.trim()}
                        value={node.name}
                        maxLength={120}
                        onChange={(e) => updateNode({ name: e.target.value })}
                      />
                    </Form.Item>
                    <Form.Item
                      label="本次任务要求"
                      extra="与职责 Prompt 合并，上游结果会自动传入。"
                    >
                      <Input.TextArea
                        aria-label="本次任务要求"
                        value={node.prompt}
                        rows={4}
                        maxLength={16000}
                        onChange={(e) => updateNode({ prompt: e.target.value })}
                      />
                    </Form.Item>
                  </>),
                },
                {
                  key: "role", label: "职责",
                  children: (<>
                    <Form.Item label="应用职责" required>
                      <Select
                        aria-label="应用职责"
                        value={node.roleId}
                        options={roles.map((r) => ({
                          value: r.id,
                          label: r.definition.name,
                        }))}
                        onChange={(roleId) => {
                          const r = roles.find((v) => v.id === roleId)!;
                          updateNode({
                            roleId,
                            roleRevision: r.revision,
                            name:
                              node.name === role?.definition.name
                                ? r.definition.name
                                : node.name,
                          });
                        }}
                      />
                    </Form.Item>
                    <Form.Item label="职责版本">
                      <Select
                        aria-label="职责版本"
                        value={node.roleRevision}
                        options={catalog.roles
                          .filter((r) => r.id === node.roleId)
                          .map((r) => ({
                            value: r.revision,
                            label: `v${r.revision}`,
                          }))}
                        onChange={(roleRevision) => updateNode({ roleRevision })}
                      />
                    </Form.Item>
                    {role && (
                      <div className="role-preview">
                        <Typography.Text type="secondary">
                          {role.definition.description}
                        </Typography.Text>
                        <details>
                          <summary>查看职责 Prompt</summary>
                          <p>{role.definition.prompt}</p>
                        </details>
                      </div>
                    )}
                  </>),
                },
                {
                  key: "execution", label: "执行与输出",
                  extra: executionIssues && <Typography.Text type="danger">{executionIssues}</Typography.Text>,
                  children: (<>
                    <Form.Item label="执行 Agent" required extra={executionAvailability(state,node.agentId!).state==='unavailable'?executionAvailability(state,node.agentId!).description:(selectedExecutionMode(state,node.agentId!)?.description??'所选资源不可用，请选择已发布的 Agent。')}>
                      <Select aria-label="执行 Agent" placeholder="选择执行 Agent" value={node.agentId || null} options={[...new Set([...agents.map(a=>a.id),node.agentId!])].filter(Boolean).map(id=>({value:id,label:executionLabel(state,id)}))} onChange={(agentId:string)=>updateNode({agentId})}/>
                    </Form.Item>
                    <Form.Item label="输出文件"><ArtifactOutputsEditor value={node.outputs} onChange={outputs=>updateNode({outputs})}/></Form.Item>
                  </>),
                },
                {
                  key: "upstream", label: "上游依赖",
                  children: (<>
                    <Form.Item label="等待上游节点">
                      <Select
                        aria-label="等待上游节点"
                        mode="multiple"
                        value={d.edges
                          .filter((e) => e.to === node.id)
                          .map((e) => e.from)}
                        options={d.nodes
                          .filter((n) => n.id !== node.id)
                          .map((n) => ({ value: n.id, label: n.name }))}
                        onChange={(parents) =>
                          setEdges([
                            ...d.edges.filter((e) => e.to !== node.id),
                            ...parents.map((from) => ({ from, to: node.id })),
                          ])
                        }
                      />
                    </Form.Item>
                  </>),
                },
              ]} />
            ) : (
              <div className="property-hint">
                <ApartmentOutlined />
                <p>点击画布中的节点，配置职责、执行 Agent 和任务要求。</p>
                <Typography.Text type="secondary">
                  工作流版本在运行时固定，可以同时发起多个独立运行。
                </Typography.Text>
              </div>
            )}
          </Form>
        </Card>
      </div>
    </>
  );
}
