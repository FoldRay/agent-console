import { CLAUDE_SKILL_TOOL_NAME } from './skill-tool.ts';
import { parseApprovalResponse, parseFileApprovalRequest, parseCommandApprovalRequest, sameApprovalScope, parseSessionResume, effectiveToolProfile } from '@agent-console/contracts';
import type { ApprovalRequest, ApprovalResponse, ToolProfile } from '@agent-console/contracts';
import type { BridgeOptions, LocalBridge } from './bridge.ts';
import { denyPermission } from './claude-permission.ts';
import type { PermissionDecision } from './claude-permission.ts';
import {bindClaudeTool,claudeToolOutput,foregroundBashResult} from './claude-tools.ts';
import type {ClaudeToolBinding} from './claude-tools.ts';

export interface ClaudeTransport {
  messages: AsyncIterable<unknown>;
  sendPrompt(prompt: string): void;
  exit: Promise<{ code: number | null; signal: string | null; spawnFailed: boolean }>;
  terminate(): Promise<unknown>;
}
interface Pending {
  request: ApprovalRequest; toolId: string; input: Record<string, unknown>; path: string|null;
  resolve: (decision: PermissionDecision) => void; sent?: 'allow' | 'deny';
}
function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_native_object');
  return value as Record<string, any>;
}

/** MCP request IDs and original tool inputs remain private to this Bridge. */
export class ClaudeBridge implements LocalBridge {
  #transport: ClaudeTransport; #options: BridgeOptions; #session: string;
  #pending = new Map<string, Pending>(); #toolIds = new Set<string>();
  #development:boolean; #tools=new Map<string,ClaudeToolBinding>(); #skills=new Map<string,boolean>(); #unknownEffects=false;
  #started = false; #stopping = false; #ended = false; #result?: 'completed' | 'failed';
  #assistantError: unknown; #providerUnavailable = false;
  #stop?: Promise<unknown>; #reject!: (error: Error) => void;
  readonly done: Promise<void>;
  readonly drained: Promise<void>;
  constructor(transport: ClaudeTransport, options: BridgeOptions, session: string) {
    this.#development=effectiveToolProfile(options.toolProfile)==='workspace_development_v1';
    if(this.#development&&(!options.allowCommand||!options.allowReadPath))throw new Error('development_policy_required');
    if(options.resume){parseSessionResume(options.resume);if(options.resume.nativeSessionId!==session||options.resume.priorAttemptId===options.scope.attemptId)throw new Error('invalid_session_resume');}
    this.#transport = transport; this.#options = options; this.#session = session;
    const failed = new Promise<never>((_, reject) => { this.#reject = reject; });
    this.drained = this.#read();
    this.done = Promise.race([this.drained, failed]);
    void this.done.catch(() => {});
  }
  static validateResumeSession(session: string): void {
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(session))throw new Error('invalid_claude_session_id');
  }
  static args(session: string, settings: string, mcpConfig: string, skills = false, resume = false, toolProfile?:ToolProfile): string[] {
    if(resume)this.validateResumeSession(session);
    return [...(effectiveToolProfile(toolProfile)==='workspace_development_v1'?['--disable-slash-commands','--input-format','stream-json']:[]),'-p', '--output-format', 'stream-json', '--verbose', '--tools', effectiveToolProfile(toolProfile)==='workspace_development_v1'?'Read,Edit,Write,Bash':'Write', ...(skills ? ['--allowedTools', CLAUDE_SKILL_TOOL_NAME, '--disallowedTools', 'mcp__fleet_permission__approve'] : ['--disallowedTools', 'mcp__*']),
      '--permission-mode', 'default', '--settings', settings, resume?'--resume':'--session-id', session, '--strict-mcp-config', '--mcp-config', mcpConfig,
      '--permission-prompt-tool', 'mcp__fleet_permission__approve'];
  }
  async start(prompt: string): Promise<void> {
    if (this.#started) throw new Error('already_started');
    this.#started = true; this.#transport.sendPrompt(prompt);
  }
  readSkill(input: unknown): string {
    if (!this.#started || this.#ended || this.#stopping || this.#result || !this.#options.readSkill) throw new Error('skill_read_unavailable');
    return this.#options.readSkill(input);
  }
  #bindTool(id:unknown,name:unknown,input:unknown,stream:boolean):ClaudeToolBinding {
    if(typeof id!=='string'||!id||id.length>256||this.#skills.has(id))throw Error('invalid_tool_binding');
    const candidate=bindClaudeTool(name,input,this.#options),prior=this.#tools.get(id);
    if(prior&&(prior.finished||prior.name!==candidate.name||prior.fingerprint!==candidate.fingerprint||stream&&prior.streamSeen))throw Error('tool_binding_changed');
    const bound=prior??candidate;if(stream)bound.streamSeen=true;
    if(!prior){
      this.#tools.set(id,bound);
      if(bound.name==='Bash')this.#options.emit({type:'tool.started',toolId:id,tool:'command',command:bound.input.command as string,cwd:this.#options.cwd});
      else this.#options.emit({type:'tool.started',toolId:id,tool:bound.name==='Read'?'read':bound.name==='Edit'?'edit':'write',path:bound.input.file_path as string});
    }
    return bound;
  }
  requestPermission(value: unknown): Promise<PermissionDecision> {
    try {
      const call = object(value); const input = object(call.input);
      if (!this.#started || this.#ended || this.#stopping || this.#result ||
        typeof call.tool_use_id !== 'string' || !call.tool_use_id || this.#toolIds.has(call.tool_use_id))throw new Error('invalid_permission_binding');
      const bound=this.#development?this.#bindTool(call.tool_use_id,call.tool_name,input,false):null;
      if(!bound&&(call.tool_name!=='Write'||typeof input.file_path!=='string'||typeof input.content!=='string'||!this.#options.allowPath(input.file_path)))throw new Error('invalid_permission_binding');
      this.#toolIds.add(call.tool_use_id);
      if(!bound)this.#options.emit({type:'tool.started',toolId:call.tool_use_id,tool:'write',path:input.file_path as string});
      if(bound?.name==='Read')return Promise.resolve({behavior:'allow',updatedInput:{...bound.input}});
      const base = { protocolVersion: 1, interactionKind: 'file_write', revision: 1,
        scope: { ...this.#options.scope, interactionId: this.#options.newId() }, expiresAt: new Date(this.#options.now() + this.#options.approvalWaitMs).toISOString() };
      const request=bound?.name==='Bash'?parseCommandApprovalRequest({...base,interactionKind:'command_execution',command:bound.input.command,cwd:this.#options.cwd,reason:bound.input.description??null}):parseFileApprovalRequest(base);
      const path=bound?.name==='Bash'?null:input.file_path;
      const decision = new Promise<PermissionDecision>(resolve => {
        this.#pending.set(request.scope.interactionId, { request, toolId: call.tool_use_id, input: structuredClone(input), path, resolve });
      });
      this.#options.emit({ type: 'approval.requested', request, paths: path===null?[]:[path] });
      return decision;
    } catch {
      this.#stopping=true;
      for (const p of this.#pending.values()) if (!p.sent) p.resolve(denyPermission());
      this.#reject(new Error('unsupported_or_mismatched_permission'));
      return Promise.resolve(denyPermission());
    }
  }
  async respond(value: ApprovalResponse): Promise<'unknown'> {
    const response = parseApprovalResponse(value); const p = this.#pending.get(response.scope.interactionId);
    if (!p || this.#ended || this.#stopping || p.sent || !sameApprovalScope(p.request.scope, response.scope) ||
      p.request.revision !== response.expectedRevision || this.#options.now() >= Date.parse(p.request.expiresAt) ||
      !(p.request.interactionKind==='command_execution'?this.#options.allowCommand?.(p.request.command,p.request.cwd):p.path!==null&&this.#options.allowPath(p.path))) throw new Error('approval_binding_invalid');
    p.sent = response.decision;
    p.resolve(response.decision === 'allow' ? { behavior: 'allow', updatedInput: p.input } : denyPermission());
    return 'unknown';
  }
  async interrupt(): Promise<'unknown'> {
    if (!this.#ended) {
      this.#stopping = true;
      for (const p of this.#pending.values()) if (!p.sent) { p.sent = 'deny'; p.resolve(denyPermission()); }
      this.#stop ??= this.#transport.terminate();
      await this.#stop;
    }
    return 'unknown';
  }
  async #read(): Promise<void> {
    try {
      for await (const value of this.#transport.messages) {
        const m = object(value);
        if ((['assistant', 'user', 'result'].includes(m.type) || m.type === 'system' && m.subtype === 'init' || m.session_id !== undefined) && m.session_id !== this.#session) throw new Error('native_session_mismatch');
        if (m.type === 'system' && m.subtype === 'init') this.#options.emit({ type: 'session.bound', nativeSessionId: this.#session });
        else if (m.type === 'assistant' || m.type === 'user') {
          if (m.type === 'assistant') this.#assistantError = m.error;
          const blocks = object(m.message).content;
          if (!Array.isArray(blocks)) throw new Error('invalid_native_message');
          for (const block of blocks) {
            const b = object(block);
            if (b.type === 'tool_use') {
              if(this.#development){
                if(m.type!=='assistant'||this.#result||this.#stopping)throw Error('tool_scope_mismatch');
                if(b.name===CLAUDE_SKILL_TOOL_NAME&&this.#options.readSkill){if(typeof b.id!=='string'||!b.id||this.#skills.has(b.id)||this.#tools.has(b.id))throw Error('invalid_skill_binding');this.#skills.set(b.id,false);}
                else this.#bindTool(b.id,b.name,b.input,true);
              }else if(b.name!=='Write'&&!(b.name===CLAUDE_SKILL_TOOL_NAME&&this.#options.readSkill))throw new Error('unsupported_tool');
            }
            if (b.type === 'text' && m.type === 'assistant' && typeof b.text === 'string') this.#options.emit({ type: 'agent.message', text: b.text });
            if (b.type === 'tool_result') {
              if (m.type !== 'user' || this.#result || typeof b.tool_use_id !== 'string' || !b.tool_use_id || (b.is_error !== undefined && typeof b.is_error !== 'boolean')) throw new Error('invalid_tool_result');
              const bound=this.#tools.get(b.tool_use_id);
              if(this.#development){
                if(bound){if(bound.finished)throw Error('duplicate_tool_result');bound.finished=true;}
                else if(this.#skills.get(b.tool_use_id)===false)this.#skills.set(b.tool_use_id,true);
                else throw Error('unknown_tool_result');
              }
              const foreground=bound?.name==='Bash'&&blocks.filter(v=>v?.type==='tool_result').length===1&&foregroundBashResult(m.tool_use_result);
              if(bound&&(b.is_error!==true||foreground)){
                // Native configuration can skip a callback. Observing an execution
                // is not proof that Fleet authorized it, including a failed command.
                const allowed=bound.name==='Read'?this.#toolIds.has(b.tool_use_id):
                  [...this.#pending.values()].some(p=>p.toolId===b.tool_use_id&&p.sent==='allow');
                if(!allowed)throw Error('missing_tool_permission_evidence');
              }
              if(bound?.name==='Bash'&&!foreground)this.#unknownEffects=true;
              this.#options.emit({ type: 'tool.finished', toolId: String(b.tool_use_id), status: b.is_error === true ? 'failed' : 'completed',
                ...(bound?.name==='Bash'?{exitCode:null,...claudeToolOutput(b.content)}:{}) });
              for (const [id, p] of this.#pending) if (p.toolId === b.tool_use_id) {
                if (p.sent === 'allow' && (b.is_error !== true||foreground)) this.#options.emit({ type: 'approval.evidence', scope: p.request.scope, evidence: 'native_accepted' });
                else this.#options.emit({ type: 'approval.closed', scope: p.request.scope });
                p.resolve(denyPermission()); this.#pending.delete(id);
              }
            }
          }
        } else if (m.type === 'result') {
          if (this.#result || typeof m.is_error !== 'boolean' || (!m.is_error && m.subtype !== 'success')) throw new Error('invalid_native_result');
          this.#result = m.is_error ? 'failed' : 'completed';
          this.#providerUnavailable = m.is_error && m.subtype === 'error_during_execution' &&
            ['server_error','overloaded'].includes(String(this.#assistantError)) && Array.isArray(m.permission_denials) && m.permission_denials.length === 0;
        } else this.#options.emit({ type: 'observation.notice', method: typeof m.type === 'string' ? m.type : 'unknown' });
      }
      const exit = await this.#transport.exit;
      if (!this.#stopping && (!this.#result || exit.spawnFailed || exit.signal !== null || (exit.code !== 0 && !(this.#result === 'failed' && exit.code === 1)))) throw new Error('native_incomplete_execution');
      for (const p of this.#pending.values()) { p.resolve(denyPermission()); this.#options.emit({ type: 'approval.closed', scope: p.request.scope }); }
      this.#pending.clear(); this.#ended = true;
      const unknown=this.#unknownEffects||[...this.#tools.values()].some(tool=>!tool.finished);
      this.#options.emit({ type: 'execution.ended', status: this.#stopping ? 'interrupted' : unknown?'failed':this.#result!, ...(!this.#stopping && !unknown && this.#providerUnavailable ? {failure:'provider_unavailable' as const} : {}) });
    } catch {
      this.#stopping=true;
      for (const p of this.#pending.values()) p.resolve(denyPermission());
      throw new Error('native_protocol_or_transport_failure');
    }
  }
}
