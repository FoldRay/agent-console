import {
  Alert,
  App,
  Button,
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  Select,
  Typography,
} from "antd";
import {
  EditOutlined,
  PlusOutlined,
  SearchOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import { useRef, useState } from "react";
import type { PageProps, RoleDefinition, Version } from "../types";
import { api, latest } from "../lib";
import { PageHeader, useAction } from "../components";
export default function RolesPage({ catalog, refreshCatalog }: PageProps) {
  const [search, setSearch] = useState(""),
    [baseRevision, setBaseRevision] = useState(0),
    [editing, setEditing] = useState<Version<RoleDefinition> | null>(null),
    { busy, perform, message } = useAction();
  const {modal}=App.useApp();
  const original=useRef<RoleDefinition|null>(null);
  function openEditor(version:Version<RoleDefinition>, revision=version.revision) {
    original.current=version.definition;
    setEditing(structuredClone(version));
    setBaseRevision(revision);
  }
  function leaveEditor(next:()=>void) {
    if(!editing || JSON.stringify(editing.definition)===JSON.stringify(original.current)){
      next();
      return;
    }
    modal.confirm({title:"放弃未保存的职责修改？",okText:"放弃修改",cancelText:"继续编辑",okButtonProps:{danger:true},onOk:next});
  }
  const allRoles = latest(catalog.roles);
  const latestRole = allRoles.find(role => role.id === editing?.id);
  const conflict = !!editing && !!latestRole && latestRole.revision > baseRevision;
  const query = search.trim().toLowerCase();
  const roles = allRoles.filter((r) =>
    `${r.definition.name} ${r.definition.description}`
      .toLowerCase()
      .includes(query),
  );
  const change = (part: Partial<RoleDefinition>) =>
    editing &&
    setEditing({ ...editing, definition: { ...editing.definition, ...part } });
  return (
    <>
      <PageHeader
        title="职责库"
        description="把常见职责沉淀为可复用的能力，在工作流与自主协作中共享。"
        actions={
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              openEditor({
                id: crypto.randomUUID(),
                revision: 0,
                definition: { name: "", description: "", prompt: "" },
              });
            }}
          >
            新建职责
          </Button>
        }
      />
      <div className="list-toolbar">
        <Input
          aria-label="搜索职责"
          prefix={<SearchOutlined />}
          placeholder="搜索职责名称或描述"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          allowClear
        />
        <Typography.Text type="secondary" className="toolbar-count">
          {query
            ? `匹配 ${roles.length} / ${allRoles.length} 个职责`
            : `共 ${roles.length} 个职责`}
        </Typography.Text>
      </div>
      {roles.length > 0 ? (
        <div className="role-grid">
          {roles.map((r, i) => {
            return (
              <Card key={r.id} className="role-card">
                <div className="role-card-top">
                  <div className={`role-icon tone-${i % 4}`}>
                    <TeamOutlined />
                  </div>
                  <span className="role-rev-tag">v{r.revision}</span>
                </div>
                <h3>{r.definition.name}</h3>
                <p>{r.definition.description || "暂未填写描述"}</p>
                <div className="role-card-footer">
                  <span className="role-version-count">
                    {catalog.roles.filter((v) => v.id === r.id).length} 个版本
                  </span>
                  <button
                    type="button"
                    className="role-edit-btn"
                    onClick={() => {
                      openEditor(r);
                    }}
                  >
                    <EditOutlined aria-hidden="true" />
                    <span>编辑职责</span>
                  </button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : (
        <Card className="empty-state-card">
          <Empty
            description={
              allRoles.length === 0
                ? "职责库暂无职责"
                : "没有找到匹配的职责"
            }
          >
            {allRoles.length > 0 && query ? (
              <Button onClick={() => setSearch("")}>清除搜索</Button>
            ) : null}
          </Empty>
        </Card>
      )}
      <Drawer
        title={editing?.revision ? "编辑职责" : "新建职责"}
        open={!!editing}
        onClose={() => {if(!busy)leaveEditor(()=>setEditing(null));}}
        size="min(560px, 100vw)"
        extra={
          <Button
            type="primary"
            loading={busy}
            disabled={
              conflict ||
              !editing?.definition.name.trim() ||
              !editing?.definition.prompt.trim()
            }
            onClick={() =>
              void perform(async () => {
                if (!editing) return;
                await api("/api/roles", {
                  id: editing.id,
                  expectedRevision: baseRevision,
                  definition: editing.definition,
                });
                refreshCatalog();
                setEditing(null);
                void message.success("职责新版本已保存");
              })
            }
          >
            保存新版本
          </Button>
        }
      >
        {editing && (
          <>
            {conflict && <Alert type="warning" showIcon title={`此职责已更新至 v${latestRole.revision}`}
              description="当前输入已保留。可以另存为新职责，或载入最新版本重新编辑。"
              action={<Button onClick={() => {
                setEditing({id:crypto.randomUUID(), revision:0, definition:{...editing.definition}});
                setBaseRevision(0);
              }}>另存为新职责</Button>}/>}
            {editing.revision > 0 && (
              <Form layout="vertical">
                <Form.Item label="参考版本">
                  <Select
                    aria-label="职责参考版本"
                    value={editing.revision}
                    options={catalog.roles
                      .filter((v) => v.id === editing.id)
                      .map((v) => ({
                        value: v.revision,
                        label: `v${v.revision}`,
                      }))}
                    disabled={busy || !editing.revision}
                    onChange={(revision) => {
                      const v = catalog.roles.find(
                        (v) => v.id === editing.id && v.revision === revision,
                      );
                      if (v) {
                        const latestRev = catalog.roles
                          .filter((item) => item.id === editing.id)
                          .reduce((max, item) => Math.max(max, item.revision), v.revision);
                        leaveEditor(()=>openEditor(v,latestRev));
                      }
                    }}
                  />
                </Form.Item>
              </Form>
            )}
            <Form layout="vertical">
              <Form.Item label="职责名称" required>
                <Input
                  aria-label="职责名称"
                  value={editing.definition.name}
                  maxLength={120}
                  onChange={(e) => change({ name: e.target.value })}
                />
              </Form.Item>
              <Form.Item label="描述">
                <Input.TextArea
                  aria-label="职责描述"
                  value={editing.definition.description}
                  rows={3}
                  maxLength={2000}
                  onChange={(e) => change({ description: e.target.value })}
                />
              </Form.Item>
              <Form.Item
                label="职责 Prompt"
                required
                extra="描述具体责任、工作方法和交付标准。保存为新版本，历史运行保持原快照。"
              >
                <Input.TextArea
                  aria-label="职责 Prompt"
                  value={editing.definition.prompt}
                  rows={12}
                  maxLength={16000}
                  onChange={(e) => change({ prompt: e.target.value })}
                />
              </Form.Item>
            </Form>
          </>
        )}
      </Drawer>
    </>
  );
}
