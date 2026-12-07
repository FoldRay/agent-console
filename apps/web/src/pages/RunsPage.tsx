import { useState } from "react";
import { replaceRoute, setPageFilter, useWorkbenchRoute } from "../workbench-route";
import {
  Button,
  Card,
  Empty,
  Input,
  Pagination,
  Progress,
  Select,
  Segmented,
  Table,
  Tag,
} from "antd";
import {
  ApartmentOutlined,
  ArrowRightOutlined,
  RobotOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { PageProps, RunSummary } from "../types";
import { date, latest, states, terminal } from "../lib";
import { PageHeader, Status } from "../components";
export default function RunsPage({ state, catalog, openRun, mobile }: PageProps & { mobile:boolean }) {
  const query = new URLSearchParams(useWorkbenchRoute().split("?")[1]);
  const search = query.get("q") ?? "", kind = query.get("kind") ?? "all",
    status = query.get("status") ?? "all", config = query.get("config") ?? "all";
  const [composing, setComposing] = useState<string | null>(null);
  const page = Math.max(1, Number.parseInt(query.get("page") ?? "1", 10) || 1);
  function filter(key: string, value: string, defaultValue: string) {
    setPageFilter("runs", query, key, value, defaultValue);
  }
  const setPage = (value: number) => filter("page", String(value), "1");
  const oldestFirst = query.get("sort") === "oldest";
  const configs = new Map<string,string>();
  for (const run of state.runs) {
    const id = run.workflowId ?? run.supervisorId;
    if (id && !configs.has(id)) configs.set(id, run.configName ?? id);
  }
  for (const version of [...latest(catalog.workflows), ...latest(catalog.supervisors)]) {
    configs.set(version.id, version.definition.name);
  }
  const pageSize = 10;
  const runs = state.runs.filter(
    (r) =>
      (kind === "all" || r.kind === kind) &&
      (config === "all" ||
        r.workflowId === config ||
        r.supervisorId === config) &&
      (status === "all" ||
        (status === "pending"
          ? r.pendingApprovals > 0
          : status === "active"
            ? !terminal.has(r.state)
            : r.state === status)) &&
      `${r.name} ${r.goalPreview ?? ""} ${r.configName ?? ""} ${r.id} ${r.caller?.name ?? ""} ${r.caller?.id ?? ""} ${r.caller?.requestId ?? ""}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const sortedRuns = [...runs].sort((a, b) =>
    oldestFirst ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt),
  );
  const safePage = Math.min(
    page,
    Math.max(1, Math.ceil(sortedRuns.length / pageSize)),
  );
  const pagedRuns = sortedRuns.slice(
    (safePage - 1) * pageSize,
    safePage * pageSize,
  );
  const pendingTotal = state.runs.reduce((n, r) => n + r.pendingApprovals, 0);
  const stats = [
    {
      status: "all",
      label: "全部运行",
      value: state.runs.length,
      warn: false,
    },
    {
      status: "active",
      label: "正在进行",
      value: state.runs.filter((r) => !terminal.has(r.state)).length,
      warn: false,
    },
    {
      status: "pending",
      label: "待审批请求",
      value: pendingTotal,
      warn: pendingTotal > 0,
    },
    {
      status: "succeeded",
      label: "已完成",
      value: state.runs.filter((r) => r.state === "succeeded").length,
      warn: false,
    },
  ];
  const hasFilters = !!(search || kind !== "all" || status !== "all" || config !== "all");
  const emptyText = state.runs.length
    ? "没有符合当前筛选条件的运行，试试调整筛选。"
    : "还没有运行记录。";
  const empty = <Empty description={emptyText}>{hasFilters ?
    <Button onClick={()=>replaceRoute("runs")}>清除筛选</Button> :
    <Button href="/supervisors">发起自主协作</Button>}</Empty>;
  return (
    <div className="runs-page">
      <PageHeader
        title="运行记录"
        description="跟进每一次协作，从执行进度到最终交付。"
      />
      <div className="stat-strip run-statistics">
        {stats.map((stat) => (
          <button type="button"
            aria-pressed={status === stat.status && !search && kind === "all" && config === "all"}
            onClick={() => replaceRoute(stat.status === "all" ? "runs" : `runs?status=${stat.status}`)}
            className={`stat-cell run-statistic ${stat.warn ? "is-warn" : ""}`}
            key={stat.label}
          >
            <span className="stat-label">{stat.label}</span>
            <strong className="stat-value">{stat.value}<small>{stat.status === "pending" ? "项" : "次"}</small></strong>
          </button>
        ))}
      </div>
      <Card className="table-card run-history-card">
        <div className="history-heading">
          <Segmented
            aria-label="运行类型"
            value={kind}
            onChange={(next) => {
              filter("kind", String(next), "all");
            }}
            options={[
              { value: "all", label: "全部运行" },
              { value: "supervisor", label: "自主协作" },
              { value: "workflow", label: "工作流" },
            ]}
          />
          <span className="history-count">共 {sortedRuns.length} 次运行</span>
        </div>
        <div className="table-toolbar">
          <Input
            aria-label="搜索运行"
            prefix={<SearchOutlined />}
            placeholder="搜索标题、服务、请求号或 Run ID"
            value={composing ?? search}
            onCompositionStart={e => setComposing(e.currentTarget.value)}
            onCompositionEnd={e => { setComposing(null); filter("q", e.currentTarget.value, ""); }}
            onChange={(e) => {
              if (composing !== null) setComposing(e.target.value);
              else filter("q", e.target.value, "");
            }}
            allowClear
          />
          <Select
            aria-label="运行状态"
            value={status}
            onChange={(next) => {
              filter("status", next, "all");
            }}
            options={[
              { value: "all", label: "全部状态" },
              { value: "active", label: "正在进行" },
              { value: "pending", label: "待审批" },
              ...["succeeded", "failed", "cancelled"].map((value) => ({
                value,
                label: states[value],
              })),
            ]}
          />
          <Select
            aria-label="来源配置"
            value={config}
            onChange={(next) => {
              filter("config", next, "all");
            }}
            showSearch
            optionFilterProp="label"
            options={[
              { value: "all", label: "全部配置" },
              ...Array.from(configs, ([value,label])=>({value,label})),
            ]}
          />
          {(search || kind !== "all" || status !== "all" || config !== "all") && (
            <Button
              type="text"
              onClick={() => replaceRoute("runs")}
            >
              重置筛选
            </Button>
          )}
        </div>
        {!mobile ? <div className="runs-desktop-table">
          <Table<RunSummary>
            rowKey="id"
            dataSource={sortedRuns}
            scroll={{ x: 760 }}
            onRow={(r) => ({
              tabIndex: 0,
              onClick: (e) => {
                if (
                  (e.target as HTMLElement).closest("button, a, .ant-pagination")
                )
                  return;
                openRun(r.id);
              },
              onKeyDown: (e) => {
                if (
                  (e.target as HTMLElement).closest("button, a") &&
                  e.target !== e.currentTarget
                )
                  return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openRun(r.id);
                }
              },
              className: "run-clickable-row",
            })}
            onChange={(_, __, sorting, action) => {
              if (action.action === "sort" && !Array.isArray(sorting))
                filter("sort", sorting.order === "ascend" ? "oldest" : "newest", "newest");
            }}
            pagination={{
              current: safePage,
              pageSize,
              onChange: setPage,
              showSizeChanger: false,
              showTotal: (total) => `共 ${total} 次运行`,
            }}
            columns={[
              {
                title: "运行",
                key: "name",
                width: 300,
                render: (_, r) => (
                  <div className="run-name-cell">
                    <span className={`run-type-icon ${r.kind}`}>
                      {r.kind === "supervisor" ? (
                        <RobotOutlined />
                      ) : (
                        <ApartmentOutlined />
                      )}
                    </span>
                    <div className="run-name-body">
                      <Button
                        className="table-name"
                        type="link"
                        onClick={() => openRun(r.id)}
                      >
                        {r.name}
                      </Button>
                      {r.goalPreview && r.goalPreview !== r.name && (
                        <div className="run-goal-preview" title={r.goalPreview}>
                          {r.goalPreview}
                        </div>
                      )}
                      {r.caller && (
                        <div className="table-subtitle" title={r.caller.id}>
                          服务：{r.caller.name} · 请求：{r.caller.requestId}
                        </div>
                      )}
                      <div className="table-subtitle">
                        {r.configName ? `${r.configName} · ` : ""}
                        {r.kind === "supervisor" ? "自主协作" : "工作流"} ·{" "}
                        <span className="mono-id">{r.id.slice(0, 8)}</span> ·{" "}
                        <span className="mono-id">
                          {r.revision ? `v${r.revision}` : "未版本化"}
                        </span>
                      </div>
                    </div>
                  </div>
                ),
              },
              {
                title: "当前状态",
                width: 140,
                key: "state",
                render: (_, r) => (
                  <div className="run-state-stack">
                    <Status value={r.state} />
                    {!!r.observationSummary?.openIncidents && (
                      <Tag color="warning">记录不完整</Tag>
                    )}
                    {r.pendingApprovals > 0 && (
                      <button
                        type="button"
                        className="pending-inline-link"
                        onClick={() => openRun(r.id)}
                      >
                        {r.pendingApprovals} 项待审批
                      </button>
                    )}
                  </div>
                ),
              },
              {
                title: "任务进展",
                key: "progress",
                width: 165,
                render: (_, r) => (
                  <div className="run-progress-cell">
                    <div className="run-progress-caption">
                      <strong>
                        {r.completed}
                        <span> / {r.taskCount}</span>
                      </strong>
                      <small>已结束</small>
                    </div>
                    <Progress
                      percent={
                        r.taskCount
                          ? Math.round((r.completed / r.taskCount) * 100)
                          : 0
                      }
                      showInfo={false}
                      size="small"
                      strokeColor={r.state === "failed" ? "var(--af-red)" : "var(--af-brand)"}
                    />
                  </div>
                ),
              },
              {
                title: "创建时间",
                dataIndex: "createdAt",
                width: 145,
                render: (val: string) => (
                  <span className="run-date-cell">{date(val)}</span>
                ),
                sorter:true,
                sortOrder: oldestFirst ? "ascend" : "descend",
                sortDirections:["descend","ascend","descend"],
              },
              {
                title: "",
                key: "open",
                width: 52,
                align: "right",
                render: (_, r) => (
                  <Button
                    aria-label={`查看运行 ${r.id}`}
                    type="text"
                    className="run-arrow-btn"
                    icon={<ArrowRightOutlined />}
                    onClick={() => openRun(r.id)}
                  />
                ),
              },
            ]}
            locale={{ emptyText: empty }}
          />
        </div> : <div className="mobile-run-list" aria-label="移动端运行列表">
          {pagedRuns.length === 0 ? (
            <div className="mobile-run-empty">
              {empty}
            </div>
          ) : (
            <>
              {pagedRuns.map((r) => (
                <article
                  key={r.id}
                  className="mobile-run-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => openRun(r.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openRun(r.id);
                    }
                  }}
                >
                  <span className="arrow" aria-hidden="true">
                    <ArrowRightOutlined />
                  </span>
                  <div className="run-name-cell">
                    <span className={`run-type-icon ${r.kind}`}>
                      {r.kind === "supervisor" ? (
                        <RobotOutlined />
                      ) : (
                        <ApartmentOutlined />
                      )}
                    </span>
                    <div className="run-name-body">
                      <div className="mobile-run-title">{r.name}</div>
                      {r.goalPreview && r.goalPreview !== r.name && (
                        <div className="run-goal-preview">{r.goalPreview}</div>
                      )}
                      {r.caller && (
                        <div className="table-subtitle">
                          服务：{r.caller.name} · 请求：{r.caller.requestId}
                        </div>
                      )}
                      <div className="table-subtitle">
                        {r.configName ? `${r.configName} · ` : ""}
                        {r.kind === "supervisor" ? "自主协作" : "工作流"} ·{" "}
                        <span className="mono-id">{r.id.slice(0, 8)}</span> ·{" "}
                        <span className="mono-id">
                          {r.revision ? `v${r.revision}` : "未版本化"}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="mobile-run-meta">
                    <div className="mobile-run-badges">
                      <Status value={r.state} />
                      {!!r.observationSummary?.openIncidents && (
                        <Tag color="warning">记录不完整</Tag>
                      )}
                      {r.pendingApprovals > 0 && (
                        <span className="pending-inline-link">
                          {r.pendingApprovals} 项待审批
                        </span>
                      )}
                    </div>
                    <span className="run-date-cell">{date(r.createdAt)}</span>
                  </div>
                  <div className="mobile-run-progress">
                    <div className="run-progress-caption">
                      <strong>
                        {r.completed}
                        <span> / {r.taskCount}</span>
                      </strong>
                      <small>已结束</small>
                    </div>
                    <Progress
                      percent={
                        r.taskCount
                          ? Math.round((r.completed / r.taskCount) * 100)
                          : 0
                      }
                      showInfo={false}
                      size="small"
                      strokeColor={r.state === "failed" ? "var(--af-red)" : "var(--af-brand)"}
                    />
                  </div>
                </article>
              ))}
              {sortedRuns.length > pageSize && (
                <div className="mobile-run-pagination">
                  <Pagination
                    simple
                    current={safePage}
                    pageSize={pageSize}
                    total={sortedRuns.length}
                    onChange={setPage}
                    showSizeChanger={false}
                  />
                </div>
              )}
            </>
          )}
        </div>}
      </Card>
    </div>
  );
}
