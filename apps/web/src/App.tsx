import { TerminalLauncher } from './TerminalLauncher';
import type { TerminalLaunch } from './terminal-session';
import { executionSummary } from './execution-resources';
import { readEdit, persistEdit, temporaryEditsPresent, subscribeToStorage } from './draft-storage';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Alert,
  Button,
  Layout,
  Menu,
  Spin,
} from "antd";
import type { MenuProps } from "antd";
import {
  ApartmentOutlined,
  ClusterOutlined,
  CodeOutlined,
  CloseOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import type { Catalog, PageProps, PlatformState } from "./types";
import { runIdFromRoute, openRunRoute, pushRoute, runSource, useWorkbenchRoute } from "./workbench-route";
import { useWorkbenchResource } from "./use-workbench-resource";
const RunsPage = lazy(() => import("./pages/RunsPage"));
const TerminalDevices = lazy(() => import("./OwnedDevices").then(m=>({default:m.OwnedDevices})));
const NodesPage = lazy(() => import("./pages/NodesPage"));
const RolesPage = lazy(() => import("./pages/RolesPage"));
const WorkflowPage = lazy(() => import("./pages/WorkflowPage"));
const SupervisorPage = lazy(() => import("./pages/SupervisorPage"));
const TaskTerminalPage = lazy(() => import("./pages/TaskTerminalPage"));
const RunDetail = lazy(() => import("./pages/RunDetail"));
const nav = [
  { key: "supervisors", icon: <RobotOutlined aria-hidden="true" />, label: "自主协作" },
  { key: "workflows", icon: <ApartmentOutlined aria-hidden="true" />, label: "工作流" },
  { key: "roles", icon: <SafetyCertificateOutlined aria-hidden="true" />, label: "职责库" },
  { key: "runs", icon: <HistoryOutlined aria-hidden="true" />, label: "运行记录" },
  { key: "terminals", icon: <CodeOutlined aria-hidden="true"/>, label: "终端" },
  { key: "nodes", icon: <ClusterOutlined aria-hidden="true" />, label: "节点与 Agent" },
];
const initialState: PlatformState = {online:false, inventory:null, runs:[]};
export default function App() {
  const [launch,setLaunch]=useState<TerminalLaunch>();
  const launchHandled=useCallback((key:string)=>setLaunch(current=>current?.key===key ? undefined : current),[]);
  const page = useWorkbenchRoute();
  const basePage = page.split("?")[0]!;
  useEffect(()=>{if(basePage!=="terminals")setLaunch(undefined);},[basePage]);
  const headerRef = useRef<HTMLElement>(null);
  useEffect(()=>{
    const header=headerRef.current;
    const layout=header?.closest<HTMLElement>(".fleet-layout");
    if(!header || !layout)return;
    const measure=()=>layout.style.setProperty("--topbar-height",header.getBoundingClientRect().height+"px");
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(header);
    return ()=>observer.disconnect();
  },[]);
  const temporaryEdits = useSyncExternalStore(subscribeToStorage, temporaryEditsPresent);
  const navToggle = useRef<HTMLButtonElement>(null);
  const [collapsed, setCollapsed] = useState(
      () => innerWidth < 992 && innerWidth >= 768,
    ),
    [mobileNavOpen, setMobileNavOpen] = useState(false),
    [isMobile, setIsMobile] = useState(() => innerWidth < 768);
  const platform = useWorkbenchResource<PlatformState>("/api/state");
  const needsCatalog = ["supervisors","workflows","roles"].includes(basePage);
  const usesCatalog = needsCatalog || basePage === "runs";
  const directory = useWorkbenchResource<Catalog>("/api/catalog", usesCatalog, 10000);
  const state = platform.value ?? initialState;
  const catalog = directory.value;
  const resources = executionSummary(state);
  const isOnline = !platform.error && resources.online > 0;
  const [connectionLabel, compactConnectionLabel] = platform.error ? ["连接状态未知", "状态未知"]
    : !platform.value ? ["正在读取连接状态", "读取中"]
    : resources.online ? [`${resources.online} 个执行资源在线`, `${resources.online} 个在线`]
    : ["等待执行节点连接", "等待连接"];
  const [approvalMode, setMode] = useState<PageProps["approvalMode"]>(() =>
    readEdit("fleet-approval-mode") === "manual"
      ? "manual"
      : "auto_allowed_files",
  );
  const navigate = (next: string) => {
    pushRoute(next);
    setMobileNavOpen(false);
  };
  useEffect(() => { window.scrollTo(0, 0); }, [basePage]);
  useEffect(() => { setMobileNavOpen(false); }, [page]);
  useEffect(() => {
    let previousWidth = window.innerWidth;
    const onResize = () => {
      const width = window.innerWidth;
      const mobile = width < 768;
      const compact = width < 992;
      setIsMobile(mobile);
      if (!mobile) {
        setMobileNavOpen(false);
        if (previousWidth < 768 || compact !== (previousWidth < 992)) {
          setCollapsed(compact);
        }
      }
      previousWidth = width;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    if (!isMobile || !mobileNavOpen) return;
    const rail = document.getElementById("workspace-navigation")!;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    (rail.querySelector<HTMLElement>(".ant-menu-item-selected") ?? rail.querySelector<HTMLElement>(".brand"))?.focus();
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") { event.preventDefault(); setMobileNavOpen(false); }
      if (event.key !== "Tab") return;
      const controls = Array.from(rail.querySelectorAll<HTMLElement>('a[href], button:enabled, [tabindex="0"]'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && last?.contains(document.activeElement)) { event.preventDefault(); first?.focus(); }
    }
    rail.addEventListener("keydown", handleKey);
    return () => {
      rail.removeEventListener("keydown", handleKey);
      document.body.style.overflow = previousOverflow;
      navToggle.current?.focus({preventScroll:true});
    };
  }, [isMobile, mobileNavOpen]);
  const openRun = (id: string) => openRunRoute(`run/${encodeURIComponent(id)}`);
  const pending = state.runs.filter((r) => r.pendingApprovals > 0),
    pendingCount = pending.reduce((n, r) => n + r.pendingApprovals, 0);
  const siderCollapsed = isMobile ? false : collapsed;
  const toMenuItem = (item: (typeof nav)[number]) => {
    const showPending = item.key === "runs" && pendingCount > 0;
    const title = showPending ? `${item.label}（${pendingCount} 项待审批）` : item.label;
    if (siderCollapsed) {
      return {
        ...item,
        label: null,
        "aria-label": title,
        title,
        className: showPending ? "nav-has-pending" : "",
      };
    }
    return {
      ...item,
      title,
      label: showPending ? (
        <span className="nav-item-with-badge">
          <span>{item.label}</span>
          <span className="nav-badge">{pendingCount}</span>
        </span>
      ) : (
        item.label
      ),
    };
  };
  const menuItems: MenuProps["items"] = nav.map(toMenuItem);
  const props: PageProps = {
    state,
    catalog: catalog ?? { roles: [], workflows: [], supervisors: [], skills: [] },
    refreshCatalog: () => { void directory.refresh(); },
    openRun,
    approvalMode,
    setApprovalMode: (value) => {
      persistEdit("fleet-approval-mode", value);
      setMode(value);
    },
  };
  const activeRunId = runIdFromRoute(basePage);
  const runQuery = new URLSearchParams(page.split("?")[1]);
  const taskId = runQuery.get("task") ?? "";
  const watchingTask = !!activeRunId && !!taskId && runQuery.get("view") === "terminal";
  const selected = watchingTask ? "terminals" : activeRunId ? "runs" : basePage;
  const activeRun = activeRunId
    ? state.runs.find((r) => r.id === activeRunId)
    : undefined;
  const currentLabel = nav.find(item => item.key === selected)?.label ?? "工作台";
  useEffect(() => {
    document.title = `${activeRun?.name ?? currentLabel} · Agent Console`;
  }, [activeRun?.name, currentLabel]);
  const source = runSource();
  const backLabel = nav.find(item => item.key === source)?.label ?? (source?.startsWith("run/") ? "上一个运行" : "运行记录");
  const needsState = ["supervisors","workflows"].includes(selected) || basePage === "runs";
  const waiting = (needsCatalog && !catalog) || (needsState && !platform.value);
  const loadFailed = (needsCatalog && !catalog && directory.error) || (needsState && !platform.value && platform.error);
  const toggleNav = () => {
    if (isMobile) {
      setMobileNavOpen((open) => !open);
    } else {
      setCollapsed((c) => !c);
    }
  };
  return (
    <Layout
      className={`fleet-layout ${siderCollapsed ? "is-collapsed" : ""} ${mobileNavOpen ? "mobile-nav-open" : ""}`}
    >
      <div
        className={`nav-scrim ${isMobile && mobileNavOpen ? "visible" : ""}`}
        aria-hidden="true"
        onClick={() => setMobileNavOpen(false)}
      />
      <Layout.Sider
        id="workspace-navigation"
        inert={isMobile && !mobileNavOpen}
        role={isMobile && mobileNavOpen ? "dialog" : undefined}
        aria-modal={isMobile && mobileNavOpen || undefined}
        aria-label="工作空间导航"
        width={isMobile ? "min(270px, 84vw)" : 240}
        collapsedWidth={84}
        collapsed={siderCollapsed}
        className="fleet-sider"
      >
        <a
          className="brand"
          href="/"
          aria-label="Agent Console 工作台首页"
          onClick={() => setMobileNavOpen(false)}
        >
          <span className="brand-mark">
            <ClusterOutlined />
          </span>
          {!siderCollapsed && (
            <span className="brand-text">
              <strong>Agent Console</strong>
            </span>
          )}
        </a>
        {isMobile && mobileNavOpen && <Button className="drawer-close" type="text" icon={<CloseOutlined/>} aria-label="关闭导航" onClick={()=>setMobileNavOpen(false)}/>}
        <Menu
          mode="inline"
          inlineCollapsed={false}
          inlineIndent={siderCollapsed ? 0 : 12}
          tooltip={false}
          aria-label="工作空间导航"
          selectedKeys={[selected]}
          items={menuItems}
          onClick={({ key }) => navigate(key)}
        />
      </Layout.Sider>
      <Layout className="main-layout" inert={isMobile && mobileNavOpen}>
        <Layout.Header ref={headerRef} className="topbar">
          <div className="topbar-left">
            <Button
              type="text"
              ref={navToggle}
              aria-controls="workspace-navigation"
              className="nav-toggle-btn"
              aria-label={
                isMobile
                  ? mobileNavOpen
                    ? "关闭导航"
                    : "展开导航"
                  : siderCollapsed
                    ? "展开导航"
                    : "折叠导航"
              }
              aria-expanded={isMobile ? mobileNavOpen : !siderCollapsed}
              icon={
                isMobile
                  ? mobileNavOpen
                    ? <MenuFoldOutlined />
                    : <MenuUnfoldOutlined />
                  : siderCollapsed
                    ? <MenuUnfoldOutlined />
                    : <MenuFoldOutlined />
              }
              onClick={toggleNav}
            />
            <span className="crumb-current">
              {currentLabel}
            </span>
            {activeRun && (
              <>
                <span className="crumb-divider crumb-sub-divider">/</span>
                <span className="crumb-sub">{activeRun.name}</span>
              </>
            )}
          </div>
          <div className="topbar-right">
            <TerminalLauncher key={page} pending={!!launch} onStart={request=>{
              setLaunch(request);
              navigate("terminals");
            }}/>
            <a href={"/nodes?view=execution"} className={`topbar-tag ${isOnline ? "online" : ""}`} title={connectionLabel+" · 查看节点与执行资源"} aria-label={connectionLabel}>
              <span className={`connection-dot ${isOnline ? "online" : ""}`} />
              <span className="connection-label">{connectionLabel}</span>
              <span className="connection-label-compact" aria-hidden="true">{compactConnectionLabel}</span>
            </a>
          </div>
        </Layout.Header>
        <main className="page-content">
          {temporaryEdits && <Alert className="global-alert" type="warning" showIcon title="浏览器存储不可用，本次编辑仅保存在当前页面。请在刷新前保存。"/>}
          {((needsState || selected === "nodes" || selected === "runs") && platform.error) &&
            <Alert type="warning" showIcon title="运行状态更新失败" description={platform.error} className="global-alert"/>}
          {needsCatalog && directory.error &&
            <Alert type="warning" showIcon title="配置目录更新失败" description={directory.error} className="global-alert"/>}
          {!watchingTask && state.worker && (!state.worker.available || state.worker.pending > 0) && (
            <Alert
              className="global-alert"
              type={state.worker.available ? "info" : "warning"}
              showIcon
              title={state.worker.available ? `${state.worker.pending} 项操作正在等待处理` : "调度服务暂时不可用"}
              description={state.worker.available ? "已提交的操作正在排队，处理完成后页面会自动更新，请勿重复提交。" : `运行记录仍可查看。${state.worker.pending ? `已保存 ${state.worker.pending} 项待处理操作，` : "已提交的操作会保留，"}调度服务恢复后继续处理。设备连接状态单独显示在右上角。`}
            />
          )}
          {!watchingTask && pendingCount > 0 && selected !== "runs" && (
            <Alert
              className="global-alert pending-global-alert"
              type="warning"
              showIcon
              title={`${pendingCount} 项权限请求等待审批`}
              action={<Button size="small" onClick={()=>navigate("runs?status=pending")}>查看请求</Button>}
            />
          )}
          <Suspense
            fallback={
              <div className="page-loading">
                <span className="node-task-loading" role="status"><Spin/><span>正在加载工作台…</span></span>
              </div>
            }
          >
            {loadFailed ? null : waiting ? (
              <div className="page-loading">
                <Spin />
              </div>
            ) : watchingTask ? (
              <TaskTerminalPage key={page} runId={activeRunId} taskId={taskId} attemptId={runQuery.get("attempt")}
                backLabel={source?.startsWith("run/") || !source ? "运行详情" : backLabel}
                back={() => source ? history.back() : navigate("run/"+encodeURIComponent(activeRunId)+"?"+new URLSearchParams({task:taskId}))}/>
            ) : page.startsWith("run/") ? (
              <RunDetail
                key={activeRunId}
                {...props}
                id={activeRunId}
                initialTaskId={taskId}
                backLabel={backLabel}
                back={() => source ? history.back() : navigate("runs")}
              />
            ) : basePage === "workflows" ? (
              <WorkflowPage {...props} />
            ) : basePage === "roles" ? (
              <RolesPage {...props} />
            ) : basePage === "runs" ? (
              <RunsPage {...props} mobile={isMobile} />
            ) : basePage === "terminals" ? (
              <TerminalDevices terminalView launch={launch} onLaunchHandled={launchHandled}/>
            ) : basePage === "nodes" ? (
              <NodesPage state={state} statusCurrent={!!platform.value && !platform.error} />
            ) : (
              <SupervisorPage {...props} />
            )}
          </Suspense>

        </main>
      </Layout>
    </Layout>
  );
}
