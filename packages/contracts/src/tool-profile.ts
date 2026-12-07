import { HostControlError } from './host-control.ts';

/** Each name fixes the entire permission policy; new semantics require a new version. */
export type ToolProfile = 'fixed_files_v1' | 'workspace_development_v1';
export const workspaceProtectedDirectories=['.git','.codex','.agents','.claude'] as const;
export function parseToolProfile(value: unknown): ToolProfile {
  if (value !== 'fixed_files_v1' && value !== 'workspace_development_v1') throw new HostControlError('invalid_tool_profile');
  return value;
}
/** Only an absent field has legacy semantics. Null and unknown versions never default. */
export function effectiveToolProfile(value: unknown): ToolProfile {
  return value === undefined ? 'fixed_files_v1' : parseToolProfile(value);
}
export function optionalToolProfile(value: object): { toolProfile?: ToolProfile } {
  return Object.hasOwn(value, 'toolProfile')
    ? { toolProfile: parseToolProfile((value as {toolProfile: unknown}).toolProfile) } : {};
}
