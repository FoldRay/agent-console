import { SKILL_TOOL_NAME, SKILL_TOOL_DESCRIPTION, SKILL_TOOL_SCHEMA } from './skill-tool.ts';
import { parseApprovalResponse, parseCommandApprovalRequest, sameApprovalScope, parseSessionResume, effectiveToolProfile } from '@agent-console/contracts';
import type { FileApprovalRequest, ApprovalRequest, ApprovalResponse } from '@agent-console/contracts';
import type { JsonTransport, BridgeOptions, LocalBridge } from './bridge.ts';
import {codexNetworkConfigurationMatches} from './codex-sandbox.ts';
type Obj = Record<string, any>;
function obj(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_native_object');
  return value as Obj;
}
// Config/read uses JSON null for absent TOML fields. Sending null back as an
// override makes app-server coerce it to an empty string, invalid for numbers.
function tomlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tomlValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([,v])=>v!=null).map(([k,v])=>[k,tomlValue(v)]));
  return value;
}
function str(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('invalid_native_string');
  return value;
}
interface PendingApproval {
  request: ApprovalRequest;
  nativeId: string | number;
  itemId: string;
  paths: string[];
  sent?: 'allow' | 'deny';
}
/** Native request IDs and policy amendments never become public response fields. */
export class CodexBridge implements LocalBridge {
  static readonly stdioArgs = Object.freeze(['app-server', '--listen', 'stdio://', '--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin']);
  #transport: JsonTransport; #options: BridgeOptions;
  #toolCalls = new Set<string>();
  #seq = 0; #thread?: string; #turn?: string; #started = false; #ended = false; #stopping = false;
  #rpc = new Map<number, { method: string; resolve: (v: Obj) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #files = new Map<string, string[]>();
  #commands = new Map<string, {command:string;cwd:string;finished:boolean}>();
  #development: boolean;
  #permissionProfile: string | undefined;
  #approvals = new Map<string, PendingApproval>();
  #resolveDone!: () => void; #rejectDone!: (e: Error) => void;
  readonly done: Promise<void>;
  readonly drained: Promise<void>;
  constructor(transport: JsonTransport, options: BridgeOptions, permissionProfile?: string) {
    this.#development=effectiveToolProfile(options.toolProfile)==='workspace_development_v1';
    if(this.#development&&!options.allowCommand)throw new Error('command_policy_required');
    if(this.#development&&(!permissionProfile||!/^fleet_[a-z0-9_]{1,64}$/.test(permissionProfile)))throw new Error('native_permission_profile_required');
    this.#permissionProfile=permissionProfile;
    if(options.resume){parseSessionResume(options.resume);if(options.resume.priorAttemptId===options.scope.attemptId)throw new Error('resume_attempt_reused');}
    this.#transport = transport; this.#options = options;
    this.done = new Promise((resolve, reject) => { this.#resolveDone = resolve; this.#rejectDone = reject; });
    // A caller may still be awaiting start when the transport fails.
    void this.done.catch(() => {});
    this.drained = this.#read();
    void this.drained.catch(() => {});
  }
  async #read(): Promise<void> {
    try {
      for await (const value of this.#transport.messages) this.#receive(obj(value));
      if (!this.#ended) throw new Error('native_transport_closed');
    } catch {
      const error = new Error('native_protocol_or_transport_failure');
      this.#fail(error);
      throw error;
    } finally {
      for (const pending of this.#rpc.values()) { clearTimeout(pending.timer); pending.reject(new Error('native_transport_closed')); }
      this.#rpc.clear();
    }
  }
  #fail(error: Error): void { this.#stopping=true; this.#rejectDone(error); }
  #call(method: string, params: Obj): Promise<Obj> {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#rpc.delete(id); reject(new Error('native_rpc_timeout')); this.#fail(new Error('native_rpc_timeout')); }, 15000);
      this.#rpc.set(id, { method, resolve, reject, timer });
      try { this.#transport.send({ id, method, params }); }
      catch { clearTimeout(timer); this.#rpc.delete(id); reject(new Error('native_send_failed')); }
    });
  }
  async start(prompt: string): Promise<void> {
    if (this.#started) throw new Error('already_started'); this.#started = true;
    try {
    await this.#call('initialize', { clientInfo: { name: 'agent_fleet', version: '0.0.0' }, capabilities: { experimentalApi: this.#development || !!this.#options.readSkill } });
    this.#transport.send({ method: 'initialized', params: {} });
    // Read effective project config only to disable inherited external MCP tools. Never emit it.
    const effective = obj((await this.#call('config/read', { cwd: this.#options.cwd, includeLayers: false })).config);
    if(this.#development&&!codexNetworkConfigurationMatches(effective,this.#permissionProfile!))throw Error('native_network_policy_mismatch');
    const servers = effective.mcp_servers == null ? {} : obj(effective.mcp_servers);
    const externalTools: Obj = { mcp_servers: Object.fromEntries(Object.entries(servers).map(([name, settings]) => [name, { ...obj(tomlValue(obj(settings))), enabled: false, required: false }])) };
    // Dynamic tools are persisted with the original thread. Resume does not create/fork history.
    const resume=this.#options.resume;
    const result = await this.#call(resume?'thread/resume':'thread/start', { ...(resume?{threadId:resume.nativeSessionId}:{}), cwd: this.#options.cwd, approvalPolicy: 'on-request', ...(this.#development?{permissions:this.#permissionProfile,runtimeWorkspaceRoots:[this.#options.cwd],approvalsReviewer:'user'}:{sandbox:'read-only'}), ...(!resume && this.#options.readSkill ? { dynamicTools: [{ type: 'function', name: SKILL_TOOL_NAME, description: SKILL_TOOL_DESCRIPTION, inputSchema: SKILL_TOOL_SCHEMA }] } : {}), config: { 'features.shell_tool': this.#development, ...externalTools, 'features.apps': false, 'features.plugins': false, 'features.remote_plugin': false, web_search: 'disabled' } });
    if(this.#development){
      const active=result.activePermissionProfile;
      if(!active||typeof active!=='object'||active.id!==this.#permissionProfile||active.extends!==null||
        result.cwd!==this.#options.cwd||!Array.isArray(result.runtimeWorkspaceRoots)||result.runtimeWorkspaceRoots.length!==1||result.runtimeWorkspaceRoots[0]!==this.#options.cwd||
        result.approvalPolicy!=='on-request'||result.approvalsReviewer!=='user')throw new Error('native_permission_profile_mismatch');
    }
    this.#thread = str(obj(result.thread).id);
    if(resume && this.#thread!==resume.nativeSessionId)throw new Error('native_session_mismatch');
    this.#options.emit({ type: 'session.bound', nativeSessionId: this.#thread });
    const turn = await this.#call('turn/start', { threadId: this.#thread, cwd: this.#options.cwd,
      approvalPolicy: 'on-request', ...(this.#development?{permissions:this.#permissionProfile,approvalsReviewer:'user'}:{sandboxPolicy:{ type: 'readOnly', networkAccess: false }}), input: [{ type: 'text', text: prompt }] });
    const id = str(obj(turn.turn).id);
    if (this.#turn && this.#turn !== id) throw new Error('native_turn_mismatch');
    this.#turn = id;
    }catch(error){this.#stopping=true;this.#fail(error instanceof Error?error:new Error('native_start_failed'));throw error;}
  }
  #receive(m: Obj): void {
    if (!m.method) {
      const pending = this.#rpc.get(m.id);
      if (!pending) throw new Error('unexpected_rpc_response');
      clearTimeout(pending.timer); this.#rpc.delete(m.id);
      if (m.error) {
        const message = typeof m.error?.message === 'string' ? m.error.message : '';
        const startupDenied = ['thread/start','thread/resume'].includes(pending.method) &&
          /failed to initialize session/i.test(message) && /sandbox/i.test(message) && /operation not permitted|permission denied/i.test(message);
        pending.reject(new Error(startupDenied ? 'native_sandbox_startup_denied' : 'native_rpc_error'));
      }
      else pending.resolve(obj(m.result));
      return;
    }
    const method = str(m.method); const p = obj(m.params ?? {});
    if (method === 'turn/started' && p.threadId === this.#thread) {
      const id=str(obj(p.turn).id);if(this.#turn&&this.#turn!==id)throw new Error('native_turn_mismatch');this.#turn=id;
      if(!Object.hasOwn(m,'id'))return; // Validated lifecycle notification; requests still follow the strict request path.
    }
    const hasRequest = Object.hasOwn(m, 'id');
    if (hasRequest) {
      if (typeof m.id !== 'string' && !(typeof m.id === 'number' && Number.isSafeInteger(m.id))) throw new Error('invalid_native_request_id');
      if (method === 'item/tool/call') {
        if (this.#ended || this.#stopping || p.threadId !== this.#thread || !this.#turn || p.turnId !== this.#turn ||
          p.tool !== SKILL_TOOL_NAME || p.namespace != null || !this.#options.readSkill || typeof p.callId !== 'string' || !p.callId || this.#toolCalls.has(p.callId)) {
          this.#transport.send({ id: m.id, error: { code: -32601, message: 'Unsupported or mismatched Fleet tool' } });
          throw new Error('unsupported_skill_tool');
        }
        this.#toolCalls.add(p.callId);
        let text: string, success = true;
        try { text = this.#options.readSkill(p.arguments); }
        catch { text = 'Skill read rejected: use a bound UTF-8 file and valid page range.'; success = false; }
        this.#transport.send({ id: m.id, result: { contentItems: [{ type: 'inputText', text }], success } });
        return;
      }
      if(method==='item/commandExecution/requestApproval'){
        const item=this.#commands.get(p.itemId);
        const keys=['kind','threadId','turnId','itemId','startedAtMs','approvalId','environmentId','reason','networkApprovalContext','command','cwd','commandActions','additionalPermissions','proposedExecpolicyAmendment','proposedNetworkPolicyAmendments','availableDecisions'];
        if(!this.#development||this.#ended||this.#stopping||p.threadId!==this.#thread||!this.#turn||p.turnId!==this.#turn||!item||item.finished||
          Object.keys(p).some(k=>!keys.includes(k))||p.kind!==undefined&&p.kind!=='command'||p.approvalId!=null||p.environmentId!=null||p.networkApprovalContext!=null||p.additionalPermissions!=null||
          p.command!=null&&p.command!==item.command||p.cwd!=null&&p.cwd!==item.cwd||
          p.availableDecisions!=null&&(!Array.isArray(p.availableDecisions)||!p.availableDecisions.includes('accept')||!p.availableDecisions.includes('decline'))||
          [...this.#approvals.values()].some(a=>a.nativeId===m.id||a.itemId===p.itemId)||!this.#options.allowCommand!(item.command,item.cwd)){
          this.#transport.send({id:m.id,error:{code:-32601,message:'Unsupported or mismatched Fleet command approval'}});throw new Error('unsupported_command_approval');
        }
        const request=parseCommandApprovalRequest({protocolVersion:1,interactionKind:'command_execution',revision:1,
          scope:{...this.#options.scope,interactionId:this.#options.newId()},expiresAt:new Date(this.#options.now()+this.#options.approvalWaitMs).toISOString(),
          command:item.command,cwd:item.cwd,reason:p.reason??null});
        this.#approvals.set(request.scope.interactionId,{request,paths:[],itemId:p.itemId,nativeId:m.id});
        this.#options.emit({type:'approval.requested',request,paths:[]});return;
      }
      const paths = this.#files.get(p.itemId);
      if (this.#ended || this.#stopping || method !== 'item/fileChange/requestApproval' || p.threadId !== this.#thread || !this.#turn ||
          p.turnId !== this.#turn || !paths?.length || !paths.every(this.#options.allowPath) ||
          [...this.#approvals.values()].some(a => a.nativeId === m.id)) {
        this.#transport.send({ id: m.id, error: { code: -32601, message: 'Unsupported or mismatched Fleet interaction' } });
        throw new Error('unsupported_interaction');
      }
      const request: FileApprovalRequest = { protocolVersion: 1, interactionKind: 'file_write', revision: 1,
        scope: { ...this.#options.scope, interactionId: this.#options.newId() },
        expiresAt: new Date(this.#options.now() + this.#options.approvalWaitMs).toISOString() };
      this.#approvals.set(request.scope.interactionId, { request, paths, itemId: p.itemId, nativeId: m.id });
      this.#options.emit({ type: 'approval.requested', request, paths });
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      if (p.threadId !== this.#thread || p.turnId !== this.#turn || this.#ended) throw new Error('item_scope_mismatch');
      const item = obj(p.item);
      if(item.type==='commandExecution'){
        if(!this.#development)throw new Error('unsupported_tool');
        const id=str(item.id);
        if(method==='item/started'){
          if(this.#stopping||this.#commands.has(id)||this.#files.has(id)||item.status!=='inProgress')throw new Error('command_binding_invalid');
          const materials=parseCommandApprovalRequest({protocolVersion:1,interactionKind:'command_execution',scope:{...this.#options.scope,interactionId:'validation'},revision:1,
            expiresAt:new Date(this.#options.now()+this.#options.approvalWaitMs).toISOString(),command:item.command,cwd:item.cwd,reason:null});
          if(!this.#options.allowCommand!(materials.command,materials.cwd))throw new Error('command_workspace_denied');
          this.#commands.set(id,{command:materials.command,cwd:materials.cwd,finished:false});
          this.#options.emit({type:'tool.started',toolId:id,tool:'command',command:materials.command,cwd:materials.cwd});
        }else{
          const bound=this.#commands.get(id);
          if(!bound||bound.finished||item.command!==bound.command||item.cwd!==bound.cwd||!['completed','failed','declined'].includes(item.status)||
            item.exitCode!==null&&(!Number.isSafeInteger(item.exitCode))||item.aggregatedOutput!==null&&typeof item.aggregatedOutput!=='string')throw new Error('command_completion_invalid');
          bound.finished=true;
          const output=item.aggregatedOutput??'';
          this.#options.emit({type:'tool.finished',toolId:id,status:item.status,exitCode:item.exitCode,output:output.slice(0,16384),outputTruncated:output.length>16384});
          for(const [key,a] of this.#approvals)if(a.itemId===id){
            if(a.sent==='allow'&&['completed','failed'].includes(item.status)&&item.exitCode!==null)this.#options.emit({type:'approval.evidence',scope:a.request.scope,evidence:'native_accepted'});
            else this.#options.emit({type:'approval.closed',scope:a.request.scope});
            this.#approvals.delete(key);
          }
        }
      } else if (item.type === 'dynamicToolCall') {
        if (!this.#options.readSkill || item.tool !== SKILL_TOOL_NAME || item.namespace != null) throw new Error('unsupported_tool');
        if (method === 'item/completed') this.#options.emit({ type: 'tool.finished', toolId: str(item.id), status: str(item.status) });
      } else if (item.type === 'fileChange') {
        const id = str(item.id);
        if (method === 'item/started') {
          if(this.#commands.has(id)||this.#files.has(id))throw new Error('item_binding_reused');
          if (!Array.isArray(item.changes)) throw new Error('invalid_file_changes');
          const paths = item.changes.flatMap((c: unknown) => {
            const change = obj(c); const kind = obj(change.kind);
            return kind.move_path ? [str(change.path), str(kind.move_path)] : [str(change.path)];
          });
          if(!paths.length||!paths.every(this.#options.allowPath))throw new Error('file_workspace_denied');
          this.#files.set(id, paths);
          for (const path of paths) this.#options.emit({ type: 'tool.started', toolId: id, tool: 'edit', path });
        } else {
          const status = str(item.status);
          this.#options.emit({ type: 'tool.finished', toolId: id, status });
          for (const [key, a] of this.#approvals) if (a.itemId === id) {
            if (a.sent === 'allow' && status === 'completed') this.#options.emit({ type: 'approval.evidence', scope: a.request.scope, evidence: 'native_accepted' });
            else this.#options.emit({ type: 'approval.closed', scope: a.request.scope });
            this.#approvals.delete(key);
          }
        }
      } else if (item.type === 'agentMessage' && method === 'item/completed') {
        this.#options.emit({ type: 'agent.message', text: typeof item.text === 'string' ? item.text : '' });
      } else if (!['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(item.type)) throw new Error('unsupported_tool');
    } else if (method === 'serverRequest/resolved') {
      if (p.threadId !== this.#thread) throw new Error('request_scope_mismatch');
      for (const [key, a] of this.#approvals) if (a.nativeId === p.requestId && !a.sent) {
        this.#options.emit({ type: 'approval.closed', scope: a.request.scope }); this.#approvals.delete(key);
      }
    } else if (method === 'turn/completed') {
      const t = obj(p.turn);
      if (p.threadId !== this.#thread || t.id !== this.#turn || !['completed', 'interrupted', 'failed'].includes(t.status)) throw new Error('turn_scope_mismatch');
      for (const a of this.#approvals.values()) this.#options.emit({ type: 'approval.closed', scope: a.request.scope });
      this.#approvals.clear(); this.#ended = true;
      const info = t.error?.codexErrorInfo;
      const unavailable = info === 'internalServerError' || info === 'serverOverloaded' ||
        (info && typeof info === 'object' && Object.keys(info).length === 1 &&
          ['httpConnectionFailed','responseStreamConnectionFailed','responseStreamDisconnected','responseTooManyFailedAttempts'].some(key => Number.isInteger(info[key]?.httpStatusCode) && info[key].httpStatusCode >= 500 && info[key].httpStatusCode <= 599));
      const commandUnknown=[...this.#commands.values()].some(c=>!c.finished);
      this.#options.emit({ type: 'execution.ended', status: commandUnknown?'failed':t.status, ...(t.status === 'failed' && unavailable && !commandUnknown ? {failure: 'provider_unavailable' as const} : {}) }); this.#resolveDone();
    } else {
      // Only method names are projected; native payloads may contain local credentials or private configuration.
      this.#options.emit({ type: 'observation.notice', method });
    }
  }
  async respond(input: ApprovalResponse): Promise<'unknown'> {
    const response = parseApprovalResponse(input); const a = this.#approvals.get(response.scope.interactionId);
    if (!a || this.#ended || this.#stopping || a.sent || !sameApprovalScope(a.request.scope, response.scope) ||
        a.request.revision !== response.expectedRevision || this.#options.now() >= Date.parse(a.request.expiresAt) ||
        !(a.request.interactionKind==='file_write'?a.paths.every(this.#options.allowPath):this.#options.allowCommand?.(a.request.command,a.request.cwd))) throw new Error('approval_binding_invalid');
    a.sent = response.decision;
    this.#transport.send({ id: a.nativeId, result: { decision: response.decision === 'allow' ? 'accept' : a.request.interactionKind==='command_execution'?'decline':'cancel' } });
    return 'unknown';
  }
  async interrupt(): Promise<'unknown'> {
    this.#stopping = true;
    if (this.#thread && this.#turn && !this.#ended) await this.#call('turn/interrupt', { threadId: this.#thread, turnId: this.#turn });
    return 'unknown';
  }
}
