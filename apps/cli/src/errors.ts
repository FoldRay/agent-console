import { ServiceError } from '@agent-console/local-runtime/service-error';
import { Errors } from '@oclif/core';
import { HostControlError } from '@agent-console/contracts';
export class CliFailure extends Error {
  readonly exitCode: number;
  constructor(code: string, exitCode: number) { super(code); this.exitCode = exitCode; }
}
const denied = new Set(['runtime_read_roots_changed','execution_workspace_denied','execution_authorization_changed','execution_root_changed','platform_authorization_required','observation_workspace_denied','observation_authorization_changed','observation_root_changed','unauthorized', 'workspace_disabled', 'agent_disabled', 'agent_removed', 'agent_workspace_denied', 'scope_mismatch']);
const unavailable = new Set(['platform_unavailable','platform_busy','host_disconnected', 'control_unavailable', 'daemon_stopping', 'daemon_unavailable', 'host_unavailable']);
const invalid = new Set(['sandbox_probe_model_unsupported','sandbox_probe_model_consent_required','development_sandbox_verification_required','invalid_execution_authorization','execution_revision_conflict','execution_grant_not_found','execution_grant_limit','invalid_platform_origin','invalid_platform_name','invalid_platform_response','invalid_platform_storage','platform_pairing_required','platform_pairing_expired','platform_pairing_exists','platform_already_paired','platform_conflict','observation_endpoint_invalid','observation_endpoint_changed','observation_endpoint_unsupported','observation_endpoint_unavailable','invalid_observation_input','observation_revision_conflict','observation_limit','observation_not_enabled','observation_cursor_changed','invalid_skill_directory','invalid_skill_file','skill_file_limit','skill_manifest_missing','skill_source_conflict','skill_source_not_found','invalid_request', 'invalid_daemon_descriptor', 'invalid_agent_registration', 'invalid_registration_input', 'invalid_limit',
  'workspace_not_registered', 'workspace_registration_conflict', 'directory_workspace_contains_git', 'registration_conflict', 'registration_changed', 'agent_not_registered',
  'task_not_found', 'task_not_started', 'invalid_cursor', 'unknown_host', 'control_limit', 'invalid_repository', 'repository_not_root',
  'invalid_workspace_id', 'invalid_workspace_input', 'repository_root_required', 'workspace_root_overlap', 'invalid_agent_command', 'absolute_executable_required', 'start_not_found']);
const errorMessages: Record<string, string> = {
  agent_enable_failed: '入口检查失败。请用 pnpm fleet agents inspect 核对入口和当前修订号，修复后再启用。',
  setup_config_required: '脚本和非交互终端请提供 --config <plan.json>。在交互终端运行 pnpm fleet setup 可使用向导。',
  setup_plan_write_failed: '接入计划未能保存。请核对节点目录中的 setup-plan.json 后继续。',
  agent_environment_action_required: '本机沙箱依赖需要处理。按诊断报告的提示配置后，再运行 pnpm fleet agents doctor。',
  sandbox_probe_model_consent_required: 'Claude 沙箱验证会使用本机模型账号。允许本次检查时请加 --allow-model，最多 2 轮、120 秒。',
  development_sandbox_verification_required: '请用 pnpm fleet agents verify-sandbox 验证当前登记和修订号后再开通开发执行权限。',
  runtime_read_roots_changed: '运行时读取路径已变化。用 pnpm fleet agents runtime inspect 核对路径，再用 pnpm fleet agents runtime configure 更新配置。重新验证沙箱后可恢复任务授权。',
  agent_sandbox_check_failed: '沙箱检查未通过。请查看本次检查结果。',
  doctor_checks_failed: '本机有必需检查未通过。',
  service_wait_timeout: '等待服务操作超时。用 pnpm fleet operations inspect 和原请求 ID 查看进度。',
  invalid_daemon_descriptor: '本机服务连接信息无效。请用 pnpm fleet daemon status 核对服务和节点目录。',
  agent_not_registered: '找不到这个登记 ID。运行 pnpm fleet agents list 查看本机 Agent。',
  workspace_not_registered: '找不到这个工作区。运行 pnpm fleet workspaces list 查看可用 ID。',
  observation_not_enabled: '请用 pnpm fleet observe inspect 核对该 Agent 的采集授权。',
  registration_changed: '登记修订号已变化。请用 pnpm fleet agents inspect 核对最新修订号。',
};
// A lost reply can follow a committed change. Only these side-effect-free queries are safe to repeat.
const repeatableQueries = new Set(['runtime', 'doctor', 'daemon:status', 'workspaces:list', 'workspaces:inspect',
  'agents:list', 'agents:inspect', 'agents:doctor', 'agents:runtime:inspect', 'terminal:list', 'execution:list',
  'platform:status', 'platform:inspect', 'observe:inspect', 'observe:list', 'observe:hook-config', 'skills:list', 'tasks:list',
  'tasks:attempts', 'tasks:inspect', 'logs', 'starts:inspect', 'operations:inspect']);
export function cliError(error: unknown, command?: string) {
  let code = 'command_failed', exitCode = 1;
  let details: unknown;
  if (error instanceof ServiceError) {
    code = error.message; exitCode = error.exitCode; details = error.details;
  }
  else if (error instanceof CliFailure) { code = error.message; exitCode = error.exitCode; }
  else if (error instanceof HostControlError) {
    const reason = error.message;
    if (denied.has(reason) || reason === 'terminal_scope_conflict') { code = reason; exitCode = 3; }
    else if (reason === 'terminal_unsupported') { code = reason; exitCode = 4; }
    else if (unavailable.has(reason)) { code = reason; exitCode = 5; }
    else if (invalid.has(reason)) { code = reason; exitCode = 2; }
    else if (reason === 'git_operation_failed') { code = reason; }
    else if (reason === 'invalid_tool_profile' || reason === 'invalid_runtime_read_roots') { code = reason; exitCode = 2; }
    else if (reason === 'execution_tool_profile_mismatch') { code = reason; exitCode = 3; }
    else if (reason === 'unsupported_operation' || reason === 'execution_tool_profile_unsupported') { code = reason; exitCode = 4; }
  }
  else if (error instanceof Error && error.name === 'ExitPromptError') { code = 'interrupted'; exitCode = 130; }
  else if (error instanceof Errors.CLIError) { code = 'invalid_arguments'; exitCode = 2; }
  const query = repeatableQueries.has(command ?? '');
  const byExit: Record<number, string> = {
    2: '请核对参数、资源 ID 和修订号。命令的 --help 提供完整用法。',
    3: '当前本机授权或任务范围不允许此操作。请核对 Agent 和工作区。',
    4: '当前后台服务不支持此操作。用 pnpm fleet runtime 和 pnpm fleet daemon status 核对客户端与服务。',
    5: query ? '查询未收到答复。请确认后台服务和节点目录后重试。'
      : '操作结果未确认。请先用对应的 inspect 或 status 命令核对原请求，再决定是否重试。',
    130: 'CLI 已中断等待。请按原资源 ID 查询任务或服务状态。',
  };
  const message = errorMessages[code] ?? byExit[exitCode] ?? '命令未完成。请运行 pnpm fleet doctor 查看本机诊断。';
  return { exitCode, error: { code, message, retryable: exitCode === 5 && details === undefined && query,
    ...(details === undefined ? {} : { details }) } };
}
