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
export function cliError(error: unknown) {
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
  const message = code === 'agent_enable_failed' ? 'Entry check failed; the registration remains disabled. Inspect error.details.registration and retry with its current revision after fixing the entry.' : code === 'setup_config_required' ? 'Use setup --config <plan.json> with --json/--no-interactive or outside a TTY. In a terminal, omit --config to start the wizard.' : code === 'setup_plan_write_failed' ? 'The setup plan could not be saved without overwriting an existing file. Inspect setup-plan.json in the data directory before retrying.' : code === 'agent_environment_action_required' ? '本机 Agent 的沙箱环境尚未就绪。请按 error.details.checks 中的 nextAction 完成一次性配置，再运行 agents doctor；检查不调用模型或修改系统。' : code === 'sandbox_probe_model_consent_required' ? 'Claude sandbox verification uses the local model account. Add --allow-model for one bounded check (up to 2 turns/120 seconds); no execution grant is created.' : code === 'development_sandbox_verification_required' ? 'Run fleet agents verify-sandbox for this registration and its current revision before authorizing development execution.' : code === 'runtime_read_roots_changed' ? 'A configured runtime dependency changed. Inspect and explicitly configure runtime read paths again, then verify the sandbox and reauthorize execution.' : code === 'agent_sandbox_check_failed' ? 'Sandbox check did not pass. Inspect error.details.registration.sandboxCheck; no execution authorization was changed.' : code === 'doctor_checks_failed' ? 'Required local checks failed. Review error.details.checks and their nextAction values.' : exitCode === 5 ? 'Daemon connection unavailable or reply lost. Do not automatically repeat a write; inspect the same resource ID first.'
    : exitCode === 2 ? 'Check command arguments, resource ID and revision. Use the command with --help.'
    : exitCode === 3 ? 'Local authorization or Task/Attempt scope rejected the request.'
    : exitCode === 130 ? 'CLI observation interrupted; no task cancellation was sent. Inspect the same resource ID before repeating a write.'
    : exitCode === 4 ? 'Operation is not supported by this daemon.' : 'Command failed; inspect local daemon diagnostics.';
  return { exitCode, error: { code, message, retryable: exitCode === 5 && details === undefined, ...(details === undefined ? {} : { details }) } };
}
