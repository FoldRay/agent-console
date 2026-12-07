import { api } from './api.ts';
import { storageKey, readEdit, persistEdit } from './draft-storage.ts';
export { api };
import { useCallback, useEffect, useRef, useState } from "react";
import type { Draft, Version } from "./types";
export const terminal = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "skipped",
]);
export const states: Record<string, string> = {
  queued: "排队中",
  dispatching: "正在派发",
  running: "执行中",
  awaiting_approval: "等待审批",
  archiving: "归档中",
  recovering: "恢复中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
  unknown: "状态待核对",
  cancelling: "取消中",
  deciding: "决策中",
  waiting_tasks: "等待子任务",
  waiting_user: "等待补充",
  paused: "已暂停",
  needs_attention: "需要处理",
};
const errors: Record<string, string> = {
  request_storage_unavailable:'浏览器无法保存请求编号，操作尚未提交。请释放浏览器存储空间后重试',
  control_wait_timeout:'操作已提交，仍在等待确认，请稍后查看结果',
  invalid_control_receipt:'无法核验操作回执，请刷新查看最新状态',
  artifact_history_expired:'输出文件已过保留期',
  artifact_object_missing:'归档文件无法读取，请联系平台管理员',
  invalid_terminal_request:'终端请求无效，请重新打开实例',
  operation_unconfirmed:'操作结果尚未确认',
  context_budget_exhausted:'已达到可用上下文上限',
  terminal_limit:'工作区已打开 32 个终端，请先结束一个会话',
  terminal_ended:'终端进程已结束',terminal_busy:'另一窗口正在操作此终端',
  terminal_denied:'终端访问授权已变更',terminal_offline:'设备暂时离线',
  terminal_start_failed:'无法启动本机终端',terminal_dependencies_missing:'设备需要安装 tmux 和 Python 3',
  terminal_detached:'已断开终端连接',
  request_failed:'请求暂未完成，请重试',
  'Failed to fetch':'网络连接中断，请检查连接',
  terminal_history_unavailable:'设备暂时无法提供终端历史',
  failed: '原生执行未完成，请查看此次执行事件',
  provider_unavailable: '模型服务暂时不可用',
  invalid_recovery_request:'恢复请求不完整，请刷新后重试',
  recovery_request_conflict:'该恢复请求已用于其他执行，请刷新运行详情',
  recovery_cancelled:'任务已取消，不能恢复；需要继续时请新建运行',
  recovery_task_not_failed:'当前任务尚未确认失败，请等待状态核对',
  recovery_session_unavailable:'此次执行没有可恢复的原 Session，或派发未成功，请检查节点后新建运行',
  recovery_capability_or_authorization_changed:'原设备离线、版本不支持恢复或授权已变化，请检查原节点；授权变化需新建运行',
  recovery_decision_consumed:'该任务已被后续决策使用，不能回溯；请在当前决策中补充要求',
  recovery_tool_outcome_unconfirmed:'有文件操作的执行结果尚未确认，暂不能恢复',
  recovery_outcome_unconfirmed:'尚未获得完整的执行结束证据，暂不能恢复',
  recovery_predecessor_changed:'当前执行已变化，请刷新并查看最新记录',
  recovery_predecessor_unconfirmed:'本机当前执行与平台记录不一致，需先核对节点状态',
  recovery_deadline_expired:'原任务截止时间已过，请新建运行继续',
  recovery_budget_exhausted:'原任务剩余时间不足以启动恢复，请新建运行',
  recovery_outputs_not_preserved:'旧文件尚未安全保存，恢复已暂停，请检查节点的文件状态',
  recovery_rejection_unconfirmed:'恢复派发被拒绝，本机执行状态仍待核对',

  observation_not_found: "这条会话记录已撤回或超过保留期限，请返回列表",
  invalid_observation_filter: "会话筛选条件无效，请重新选择",
  pairing_not_found: "配对码不存在、已过期或已被确认，请检查本机终端中的配对码",
  pairing_already_claimed: "配对码已使用，请在设备上重新发起配对",
  invalid_pairing: "配对信息不完整，请重新输入配对码",
  device_request_limit: "操作过于频繁，请稍后再试",
  device_limit: "最多绑定 32 台有效设备，请先撤销不再使用的设备",
  device_not_found: "设备不存在或已撤销，请刷新列表",
  invalid_skill_source: "请检查 GitHub 仓库地址、目录和版本，或本地文件夹名称",
  invalid_skill_file: "文件包包含非法路径、隐藏文件、符号链接或重复文件，请精简后重试",
  skill_file_limit: "单个技能限 64 个文件、512 KiB，且文件夹根目录必须包含 SKILL.md",
  skill_directory_required: "仓库中有多个 Skill，请在「技能目录」填写要安装的目录，例如 skills/eli5",
  skill_manifest_missing: "所选目录中没有 SKILL.md，请选择技能目录本身",
  invalid_skill_manifest: "SKILL.md 格式无效，需要 YAML name、description 和正文",
  skill_folder_mismatch: "文件夹名称必须与 SKILL.md 的 name 一致",
  skill_context_too_large: "所选技能指令和文本参考资料合计超过 24000 字符，请减少绑定或精简技能",
  skill_version_conflict: "职责与节点绑定了同一技能的不同版本，请统一版本",
  invalid_skill_references: "请检查技能引用，每个节点最多绑定 8 个不同技能",
  skill_source_unavailable: "无法读取公开 GitHub 来源，请检查网络、仓库、Ref 和目录后重试",
  skill_source_rate_limited: "GitHub 公开接口已限流，请稍后重试或下载到本地后同步",
  skill_tree_too_large: "仓库文件树过大，请改用本地文件夹同步",
  invalid_skill_reference_encoding: "references 文本资料必须使用 UTF-8 编码",
  skill_archived: "技能已归档，请先恢复或移除绑定后再发起运行",
  skill_preview_expired: "预览已过期或页面会话已更换，请重新检查内容",
  skill_preview_limit: "未完成的预览过多，请稍后重试",
  skill_repository_manifest_missing: "仓库中未发现 SKILL.md，这可能不是 Agent Skill 仓库",
  skill_bundle_corrupt: "技能文件校验失败，请检查服务器存储",
  skill_bundle_conflict: "这个固定版本的文件与已有内容冲突，未覆盖原文件",
  skill_source_not_found: "节点技能未登记、已撤销或不属于当前工作区",
  node_unavailable: "本机节点未连接或工作区未启用，请检查节点服务",
  skill_delivery_unconfirmed: "尚未确认技能文件下发，Agent 暂未启动",
  skill_task_started: "任务已启动，不能再替换技能文件",
  skills_not_found: "技能版本不存在，请刷新技能库后重新选择",

  execution_offline: "目标设备离线，等待原设备重新连接",
  execution_disconnected: "目标设备连接中断，将核对原任务，不会转派到其他设备",
  execution_tool_profile_unsupported: "设备尚不支持此执行配置，请检查节点版本",
  execution_resource_unavailable: "所选执行资源暂不可用，请检查设备连接与本机授权",
  execution_authorization_changed: "本机执行授权已变化，任务仍固定在原设备，请查看本机授权状态",
  execution_queue_full: "目标设备请求较多，稍后将重试",
  node_offline: "节点离线，正在等待重连",
  node_timeout: "节点响应超时，将核对原任务",
  invalid_artifact_contract: "输出文件配置无效，请检查重复路径、隐藏文件及保留名称",
  required_output_missing_or_invalid: "Agent 已结束，但必需输出缺失或无法归档，请查看文件清单",
  artifact_archive_deadline: "结果归档超时，已归档文件仍可下载",
  artifact_staging_corrupt: "本机固定的结果副本已损坏，不能用当前工作树替换",
  artifact_preview_unsupported: "此文件不支持文本预览，请下载查看",
  artifact_upload_unconfirmed: "上传尚未确认，平台将继续核对同一份结果",
  required_result_missing_or_invalid: "执行结束，但 result.md 缺失或不可归档",
  approval_expired:
    "审批已超时，原生任务已中断。时限内可补充信息继续协作；已结束的运行需重新提交。",
  agent_or_workspace_unavailable: "Agent 或工作区不可用",
  capacity_busy: "节点执行名额已占用，任务尚未启动",
  registration_changed: "Agent 登记版本已变化，请新建运行",
  interrupted: "Agent 已中断，未产生完整结果",
  execution_failed: "Agent 执行失败，请查看事件",
  draft_conflict_recovered: "已载入最新版本。你的编辑已保存在列表中的未保存副本。",
  revision_conflict:
    "已有更新的版本。请复制为新配置，或重新选择最新版本后编辑。",
  graph_cycle: "依赖形成循环，请调整连线",
  invalid_edge: "不能连接自身或重复连线",
  invalid_workflow: "请填写名称，并至少添加一个节点",
  invalid_workflow_node: "请检查节点名称、职责和 Agent",
  invalid_role: "请填写职责名称和 Prompt",
  invalid_supervisor_definition: "请检查名称、职责、Agent 和预算",
  invalid_supervisor_input: "请填写目标和完成标准",
  native_sandbox_startup_denied: "Agent 启动被本机沙箱拒绝，请检查本机运行时依赖和执行权限后再重试",
  native_state_unavailable:
    "本机 Agent 状态库无法初始化。请从用户主机终端启动 Fleet 后台，并确认状态目录可访问。",
  native_spawn_failed: "本机 Agent 无法启动，请检查可执行文件与权限",
  round_budget_exhausted: "已达到决策轮数上限",
  task_budget_exhausted: "子任务预算已用完",
  time_budget_exhausted: "本次运行时限已到",
  decision_execution_failed: "决策任务未成功，请检查错误，或补充信息后继续",
  approval_review_required: "请刷新页面，查看完整操作后再审批",
  approval_review_changed: "审批请求已变化，请刷新后核对最新操作",
  approval_unavailable: "此审批已失效或任务已结束，请刷新查看状态",
  approval_manual_required: "此操作需要人工审批",
  invalid_decision_json: "上层 Agent 未输出有效 JSON，原始产物已保留",
  finish_evidence_required: "完成决策缺少有效产物依据",
  api_endpoint_unavailable:'API 服务未配置或当前不可用',
  recovery_observation_unconfirmed:'原执行记录存在未核验缺口，暂不能恢复会话',
  observation_seal_pending:'执行已结束，等待核验过程记录的封存边界',
  observation_evidence_pending:'执行记录仍有缺口，等待核验原始记录',
  evidence_unavailable:'执行已停止，但关键证据无法恢复；已保存文件仅作为部分成果',
  observation_failure:'采集故障已触发停止处理，等待核验停止与结果证据',
  worker_lease_lost:'调度服务正在接管，请等待原操作处理结果',
  worker_gateway_unavailable:'调度连接暂时中断，已保存的操作会继续等待处理',
  control_request_conflict:'此请求已提交，但内容不同，请确认原操作的处理结果',
  invalid_api_capability:'API 能力配置无效，请检查名称、服务和能力标识',
  api_capability_forbidden:'该 API 能力版本或职责不在本次运行的允许范围内',
  duplicate_api_call:'相同 API 请求已完成远端执行，不能重复提交；请检查已有结果和归档状态',
  api_capability_snapshot_conflict:'API 能力快照与固定版本不一致',
  api_media_archive_not_connected:'此历史任务的媒体归档未接入，文件尚未交付',
  api_output_name_conflict:'服务返回的文件名与平台摘要冲突，请调整服务输出',
  api_archive_unavailable:'平台文件归档暂不可用，将在归档期限内重试',
  external_download_failed:'文件下载中断，将在归档期限内重试',
  external_download_timeout:'文件下载超时，将在归档期限内重试',
  external_download_size_mismatch:'文件大小与服务声明不一致，尚未归档',
  external_download_limit:'文件超过声明大小，已停止下载',
  external_redirect_refused:'服务返回了不允许的重定向',
  artifact_content_mismatch:'文件内容校验未通过，尚未归档',
  api_recovery_not_supported:'API 任务按原请求查询状态，不使用本机 Session 恢复',
  external_unavailable:'外部服务暂不可用，保留原请求继续核对',
  external_request_timeout:'请求超时，继续核对原任务',
  external_job_input_limit:'API 输入超过大小限制',
  workflow_capability_forbidden: "工作流或版本未获允许，请检查工作流选择及其 Agent 是否在允许列表中",
  duplicate_workflow_call: "该工作流已用相同输入成功执行，请引用已有结果",
  workflow_input_limit: "调用材料与节点指令合计过长，请精简材料或拆分工作流",
  execution_or_observation_failure: "原生执行或事件采集失败",
};
export const errorText = (value: unknown) => {
  const code = value instanceof Error ? value.message : String(value ?? "");
  return errors[code] ?? code;
};
export function readStorage<T>(key: string, fallback: T): T {
  try {
    const value = readEdit(key);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
}
export function writeStorage(key: string, value: unknown) {
  const serialized = JSON.stringify(value);
  try { sessionStorage.setItem(storageKey(key), serialized); }
  catch { throw new Error("request_storage_unavailable"); }
}
export function useStored<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => readStorage(key, fallback));
  const update = useCallback(
    (next: T | ((previous: T) => T)) => {
      setValue((previous) => {
        const resolved =
          typeof next === "function"
            ? (next as (prev: T) => T)(previous)
            : next;
        persistEdit(key, JSON.stringify(resolved));
        return resolved;
      });
    },
    [key],
  );
  return [value, update] as const;
}
export function latest<T>(versions: Version<T>[]) {
  const byId = new Map<string, Version<T>>();
  for (const version of versions) {
    if (version.revision >= (byId.get(version.id)?.revision ?? 0)) byId.set(version.id, version);
  }
  return [...byId.values()];
}
export const date = (value: string) =>
  new Date(value).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
export function useDraft<T>(
  key: string,
  versions: Version<T>[],
  create: () => T,
  initial: () => T = create,
) {
  const selectedKey =
    key === "fleet-studio-drafts"
      ? "fleet-studio-selected"
      : "fleet-supervisor-selected";
  const findLatest = useCallback(
    (targetId: string) =>
      versions.reduce<Version<T> | undefined>(
        (best, v) =>
          v.id === targetId && (!best || v.revision >= best.revision)
            ? v
            : best,
        undefined,
      ),
    [versions],
  );
  const [drafts, setDrafts] = useState<Record<string, Draft<T>>>(() =>
    readStorage(key, {}),
  );
  const remoteVersions = latest(versions);
  const forEditor = (id: string) => {
    const stored = drafts[id], remote = remoteVersions.find(v => v.id === id);
    if (stored?.dirty) return remote ? stored : { ...stored, revision: 0 };
    if (remote) return stored && stored.revision > remote.revision ? stored : remote;
    return stored && { ...stored, revision: 0, dirty: true };
  };
  const [id, setId] = useState(
    () => readEdit(selectedKey) ?? versions[0]?.id ?? "",
  );
  const [draft, setDraft] = useState<Draft<T>>(() => {
    return (
      forEditor(id) ?? remoteVersions[0] ?? {
        id: crypto.randomUUID(),
        revision: 0,
        definition: initial(),
        dirty: true,
      }
    );
  });
  const current = useRef(draft);
  current.current = draft;
  useEffect(() => {
    const remote = findLatest(draft.id);
    if (!draft.dirty && remote && remote.revision > draft.revision) {
      setDraft(remote);
    }
  }, [findLatest, draft.id, draft.dirty, draft.revision]);
  useEffect(() => {
    setId(draft.id);
    persistEdit(selectedKey, draft.id);
    setDrafts((all) => {
      const next = { ...all, [draft.id]: draft };
      for (const item of Object.values(next)) {
        const remote = findLatest(item.id);
        if (!item.dirty && remote && remote.revision >= item.revision) delete next[item.id];
      }
      if (Object.keys(all).length === Object.keys(next).length &&
          Object.entries(next).every(([key,item]) => all[key] === item)) return all;
      return next;
    });
  }, [draft, findLatest, selectedKey]);
  useEffect(() => { persistEdit(key, JSON.stringify(drafts)); }, [drafts,key]);
  const select = (nextId: string) => {
    const next = forEditor(nextId);
    if (next) setDraft(next);
  };
  const change = useCallback((update: T | ((previous: T) => T)) => {
    setDraft((previous) => {
      const definition = typeof update === "function"
        ? (update as (value: T) => T)(previous.definition)
        : update;
      return definition === previous.definition ? previous : { ...previous, definition, dirty: true };
    });
  }, []);
  const fresh = (definition = create()) =>
    setDraft({ id: crypto.randomUUID(), revision: 0, definition, dirty: true });
  const remote = findLatest(draft.id);
  const hasConflict = !!remote && remote.revision > draft.revision;
  const reset = () => {
    const latestRemote = findLatest(draft.id);
    if (latestRemote) {
      setDraft({ ...structuredClone(latestRemote), dirty: false });
    } else {
      setDraft({ id: draft.id, revision: 0, definition: create(), dirty: true });
    }
  };
  const options = [
    ...new Map(
      [...remoteVersions, ...Object.values(drafts).filter((v) => v.dirty), draft].map(
        (v) => [v.id, v],
      ),
    ).values(),
  ];
  const save = async (kind: 'workflows' | 'supervisors') => {
    const snapshot = structuredClone(current.current);
    if (!snapshot.dirty && snapshot.revision) return snapshot;
    let saved: Version<T>;
    try {
      saved = await api<Version<T>>(`/api/${kind}`, {
        id: snapshot.id, expectedRevision: snapshot.revision, definition: snapshot.definition,
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'revision_conflict') throw error;
      const catalog = await api<Record<typeof kind, Version<T>[]>>('/api/catalog');
      const newest = latest(catalog[kind]).find(version => version.id === snapshot.id);
      if (!newest || newest.revision <= snapshot.revision) throw error;
      const active = current.current;
      const copyId = crypto.randomUUID();
      setDrafts(all => {
        const local = active.id === snapshot.id ? active : all[snapshot.id] ?? snapshot;
        if (!local.dirty || local.revision !== snapshot.revision) return all;
        const next = { ...all, [snapshot.id]: newest, [copyId]: { id: copyId, revision: 0, definition: local.definition, dirty: true } };
        return next;
      });
      setDraft(now => now.id === snapshot.id && now.revision === snapshot.revision ? newest : now);
      throw new Error('draft_conflict_recovered');
    }
    setDrafts((all) => {
      const existing = all[snapshot.id] ?? snapshot;
      const updated: Draft<T> = {
        ...existing,
        revision: saved.revision,
        dirty:
          JSON.stringify(existing.definition) !==
          JSON.stringify(snapshot.definition),
      };
      const next = { ...all, [snapshot.id]: updated };
      return next;
    });
    setDraft((now) =>
      now.id !== snapshot.id
        ? now
        : {
            ...now,
            revision: saved.revision,
            dirty:
              JSON.stringify(now.definition) !==
              JSON.stringify(snapshot.definition),
          },
    );
    return saved;
  };
  return { draft, change, fresh, reset, remote, hasConflict, select, options, save };
}
export async function launchOnce<T>(
  key: string,
  path: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const old = readStorage<{
    requestId: string;
    payload?: Record<string, unknown>;
    [key: string]: unknown;
  } | null>(key, null);
  const oldPayload =
    old?.payload ??
    (old
      ? Object.fromEntries(
          Object.entries(old).filter(([k]) => k !== "requestId"),
        )
      : null);
  const pending =
    old && JSON.stringify(oldPayload) === JSON.stringify(payload)
      ? { requestId: old.requestId, payload }
      : { requestId: crypto.randomUUID(), payload };
  writeStorage(key, pending);
  try {
    const result = await api<T>(path, {
      requestId: pending.requestId,
      ...payload,
    });
    sessionStorage.removeItem(storageKey(key));
    return result;
  } catch (e) {
    if ((e as { definitive?: boolean })?.definitive) {
      sessionStorage.removeItem(storageKey(key));
    }
    throw e;
  }
}
