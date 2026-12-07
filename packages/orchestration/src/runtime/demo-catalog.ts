import { isDeepStrictEqual } from 'node:util';
import { beginDomainTransaction } from './transaction.ts';
import {parseApiCapabilityDefinition} from '@agent-console/contracts';
import type {ApiCapabilityDefinition,ApiNodeReference,ApiNodeSnapshot} from '@agent-console/contracts';
import { authorizeMutation, currentActor } from './request-context.ts';
import { publishSkillDirectory, readSkillDirectory, skillVersionDirectory, skillManifest } from '@agent-console/local-runtime';
import { parseSkillSnapshots } from '@agent-console/contracts';
import type { SkillReference, SkillDefinition, SkillSnapshot, SkillSummary } from '@agent-console/contracts';
import { parseSupervisorDefinition } from '@agent-console/contracts';
import type { SupervisorDefinition } from '@agent-console/contracts';
import type { DatabaseSync } from 'node:sqlite';
import { defaultRoles, parseRole, parseWorkflowDefinition } from '@agent-console/workflow';
import type { DemoWorkflow, RoleDefinition, WorkflowDefinition } from '@agent-console/workflow';
export interface Version<T> { id: string; revision: number; definition: T; updatedAt: string }
export class DemoCatalog {
  readonly db: DatabaseSync;
  readonly skillRoot: string;
  apiEndpoints: {id:string;revision:number}[]=[];
  constructor(db: DatabaseSync, skillRoot: string) {
    this.skillRoot = skillRoot;
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS demo_capabilities(id TEXT,revision INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS api_endpoint_bindings(id TEXT,revision INTEGER,base_url TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS demo_skills(id TEXT,revision INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS demo_skill_state(id TEXT PRIMARY KEY,archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS demo_skill_audit(id INTEGER PRIMARY KEY,skill_id TEXT,revision INTEGER,action TEXT,at TEXT,actor TEXT);
      CREATE TABLE IF NOT EXISTS demo_supervisors(id TEXT,revision INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS demo_roles(id TEXT,revision INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS demo_workflows(id TEXT,revision INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,revision));`);
    for (const row of db.prepare('SELECT record FROM demo_skills').all()) {
      const record = JSON.parse(String(row.record));
      if (record.definition.files.some((f: any) => typeof f.content === 'string')) {
        const manifest = publishSkillDirectory(skillVersionDirectory(this.skillRoot,record.id,record.revision),record.definition.files);
        record.definition.files = manifest; const transaction=beginDomainTransaction(db);
        try { db.prepare('UPDATE demo_skills SET record=? WHERE id=? AND revision=?').run(JSON.stringify(record),record.id,record.revision); this.audit(record.id,record.revision,'storage.migrated'); transaction.commit(); } catch (e) { transaction.rollback(); throw e; }
      }
    }
    for (const { id, ...definition } of defaultRoles) if (!this.latest('roles', id)) this.save('roles', { id, expectedRevision: 0, definition });
    this.reload();
  }
  reload() {
    const rows = this.db.prepare('SELECT id,revision FROM api_endpoint_bindings ORDER BY rowid').all();
    if (rows.length) this.apiEndpoints = rows.map(r => ({ id: String(r.id), revision: Number(r.revision) }));
  }
  latest(kind: 'roles' | 'workflows' | 'supervisors' | 'skills' | 'capabilities', id: string): any { const row = this.db.prepare(`SELECT record FROM demo_${kind} WHERE id=? ORDER BY revision DESC LIMIT 1`).get(id); return row ? this.hydrate(kind,JSON.parse(String(row.record))) : null; }
  version(kind: 'roles' | 'workflows' | 'supervisors' | 'skills' | 'capabilities', id: string, revision: number): any { const row = this.db.prepare(`SELECT record FROM demo_${kind} WHERE id=? AND revision=?`).get(id, revision); if (!row) throw new Error(`${kind}_not_found`); return this.hydrate(kind,JSON.parse(String(row.record))); }
  list() {
    const all = (kind: 'roles' | 'workflows' | 'supervisors' | 'skills' | 'capabilities') => this.db.prepare(`SELECT record FROM demo_${kind} ORDER BY rowid`).all().map(r => JSON.parse(String(r.record)));
    const roles = all('roles') as Version<RoleDefinition>[];
    const workflows = [...new Map(all('workflows').map(w => [w.id, w])).values()] as Version<WorkflowDefinition>[];
    const supervisors = [...new Map(all('supervisors').map(v=>[v.id,v])).values()] as Version<SupervisorDefinition>[];
    const skills: Version<SkillSummary>[] = all('skills').map(v => { const { files, instructions, ...definition } = v.definition as SkillDefinition; return { ...v, definition: { ...definition, contextSize: instructions.length, archived: this.archived(v.id), files: files.map((f: any) => ({ path: f.path, bytes: f.bytes })) } }; });
    const capabilities=all('capabilities') as Version<ApiCapabilityDefinition>[];
    return { roles, workflows, supervisors, skills, capabilities };
  }
  save(kind: 'roles' | 'workflows' | 'supervisors' | 'capabilities', body: any) {
    authorizeMutation();
    if (!body || Object.keys(body).sort().join() !== 'definition,expectedRevision,id' || typeof body.id !== 'string' || !/^[\w.-]{1,128}$/.test(body.id) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) throw new Error('invalid_catalog_request');
    const definition = kind === 'capabilities' ? parseApiCapabilityDefinition(body.definition) : kind === 'roles' ? parseRole(body.definition) : kind === 'supervisors' ? parseSupervisorDefinition(body.definition) : parseWorkflowDefinition(body.definition);
    if(kind==='capabilities'&&!this.apiReady({definition} as ApiNodeSnapshot))throw Error('api_endpoint_unavailable');
    if (kind === 'roles') this.resolveSkills((definition as RoleDefinition).skills);
    if (kind === 'workflows') for (const n of (definition as WorkflowDefinition).nodes) { if(n.api)this.resolveApi(n.api);const role = this.version('roles', n.roleId, n.roleRevision); this.resolveSkills(role.definition.skills, n.skills); }
    if (kind === 'supervisors') for (const r of (definition as SupervisorDefinition).roles) this.resolveSkills(this.version('roles',r.id,r.revision).definition.skills);
    if(kind==='supervisors')for(const ref of (definition as SupervisorDefinition).apiCapabilities??[])this.version('capabilities',ref.id,ref.revision);
    if(kind==='supervisors')for(const ref of (definition as SupervisorDefinition).workflows??[]){const flow=this.compile(ref.id,ref.revision);if(flow.nodes.some(n=>n.api?!(definition as SupervisorDefinition).apiCapabilities?.some(ref=>ref.id===n.api!.id&&ref.revision===n.api!.revision):!(definition as SupervisorDefinition).agentIds.includes(n.agentId!)))throw Error('workflow_capability_forbidden');for(const n of flow.nodes)this.resolveSkills(n.skills);}
    const transaction=beginDomainTransaction(this.db);
    try {
      const old = this.latest(kind, body.id);
      if ((old?.revision ?? 0) !== body.expectedRevision) throw new Error('revision_conflict');
      const record = { id: body.id, revision: body.expectedRevision + 1, definition, updatedAt: new Date().toISOString() };
      this.db.prepare(`INSERT INTO demo_${kind} VALUES(?,?,?)`).run(record.id, record.revision, JSON.stringify(record)); transaction.commit(); return record;
    } catch (error) { transaction.rollback(); throw error; }
  }
  saveSkill(id: string, expectedRevision: number, definition: SkillDefinition): Version<SkillDefinition> {
    authorizeMutation();
    if (typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('invalid_catalog_request');
    const transaction=beginDomainTransaction(this.db);
    try {
      const old = this.latest('skills', id);
      if (old && JSON.stringify(old.definition) === JSON.stringify(definition)) { transaction.commit(); return old; }
      if ((old?.revision ?? 0) !== expectedRevision) throw new Error('revision_conflict');
      if (this.archived(id)) throw new Error('skill_archived');
      const record = { id, revision: expectedRevision + 1, definition, updatedAt: new Date().toISOString() };
      const stored = { ...record, definition: { ...definition, files: publishSkillDirectory(skillVersionDirectory(this.skillRoot,id,record.revision),definition.files) } };
      this.db.prepare('INSERT INTO demo_skills VALUES(?,?,?)').run(id, record.revision, JSON.stringify(stored));
      this.audit(id,record.revision,definition.source.kind === 'node' ? 'skill.synced' : old ? 'skill.updated' : 'skill.imported');
      transaction.commit(); return record;
    } catch (e) { transaction.rollback(); throw e; }
  }
  resolveSkills(...groups: (SkillReference[] | undefined)[]): SkillSnapshot[] { return this.readSkills(true,...groups); }
  private readSkills(active: boolean, ...groups: (SkillReference[] | undefined)[]): SkillSnapshot[] {
    const refs = new Map<string, SkillReference>();
    for (const group of groups) for (const ref of group ?? []) {
      if (refs.has(ref.id) && refs.get(ref.id)!.revision !== ref.revision) throw new Error('skill_version_conflict');
      if (active && this.archived(ref.id)) throw new Error('skill_archived');
      refs.set(ref.id, ref);
    }
    return parseSkillSnapshots([...refs.values()].map(ref => { const skill: Version<SkillDefinition> = this.version('skills', ref.id, ref.revision); return { ...ref, name: skill.definition.name, instructions: skill.definition.instructions }; }));
  }
  private hydrate(kind: string, record: any) {
    if (kind !== 'skills') return record;
    const files=readSkillDirectory(skillVersionDirectory(this.skillRoot,record.id,record.revision),true);
    if (JSON.stringify(skillManifest(files))!==JSON.stringify(record.definition.files)) throw new Error('skill_bundle_corrupt');
    return { ...record, definition: { ...record.definition, files } };
  }
  archived(id: string): boolean { return this.db.prepare('SELECT archived FROM demo_skill_state WHERE id=?').get(id)?.archived === 1; }
  audit(id: string, revision: number, action: string) { this.db.prepare('INSERT INTO demo_skill_audit(skill_id,revision,action,at,actor) VALUES(?,?,?,?,?)').run(id,revision,action,new Date().toISOString(),currentActor()); }
  lifecycle(id: string, expectedRevision: number, archived: boolean) {
    authorizeMutation();
    const current = this.latest('skills',id); if (!current) throw new Error('skills_not_found');
    if (current.revision !== expectedRevision) throw new Error('revision_conflict'); if (typeof archived !== 'boolean') throw new Error('invalid_request');
    const transaction=beginDomainTransaction(this.db);
    try { if (this.archived(id) !== archived) { this.db.prepare('INSERT INTO demo_skill_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET archived=excluded.archived').run(id,archived?1:0); this.audit(id,expectedRevision,archived?'skill.archived':'skill.restored'); } transaction.commit(); return {id,archived}; } catch(e) {transaction.rollback();throw e;}
  }
  usage(id: string) {
    if (!this.latest('skills',id)) throw new Error('skills_not_found');
    const catalog=this.list(), has=(refs: SkillReference[] = []) => refs.some(s=>s.id===id);
    const roles=catalog.roles.filter(r=>has(r.definition.skills));
    const workflows=catalog.workflows.filter(w=>w.definition.nodes.some(n=>has(n.skills)||roles.some(r=>r.id===n.roleId&&r.revision===n.roleRevision)));
    const supervisors=catalog.supervisors.filter(s=>s.definition.roles.some(ref=>roles.some(r=>r.id===ref.id&&r.revision===ref.revision)));
    return { roles:roles.map(r=>({id:r.id,revision:r.revision,name:r.definition.name})), workflows:workflows.map(w=>({id:w.id,revision:w.revision,name:w.definition.name})), supervisors:supervisors.map(w=>({id:w.id,revision:w.revision,name:w.definition.name})), audit:this.db.prepare('SELECT revision,action,at,actor FROM demo_skill_audit WHERE skill_id=? ORDER BY id DESC LIMIT 100').all(id) };
  }
  bindApiEndpoints(endpoints:{id:string;revision:number;baseUrl:string}[]) {
    const transaction=beginDomainTransaction(this.db);
    try{for(const endpoint of endpoints){const old=this.db.prepare('SELECT base_url FROM api_endpoint_bindings WHERE id=? AND revision=?').get(endpoint.id,endpoint.revision);if(old&&old.base_url!==endpoint.baseUrl)throw Error('api_endpoint_revision_conflict');this.db.prepare('INSERT OR IGNORE INTO api_endpoint_bindings VALUES(?,?,?)').run(endpoint.id,endpoint.revision,endpoint.baseUrl);}transaction.commit();}
    catch(error){transaction.rollback();throw error;}
    this.apiEndpoints=endpoints.map(({id,revision})=>({id,revision}));
  }
  apiReady(ref:Pick<ApiNodeSnapshot,'definition'>){return this.apiEndpoints.some(e=>e.id===ref.definition.endpoint.id&&e.revision===ref.definition.endpoint.revision);}
  resolveApi(ref:ApiNodeReference):ApiNodeSnapshot {
    const version:Version<ApiCapabilityDefinition>=this.version('capabilities',ref.id,ref.revision);
    return {...ref,definition:version.definition};
  }
  validateApi(ref:ApiNodeSnapshot) {
    if (!isDeepStrictEqual(this.resolveApi(ref).definition,ref.definition)) throw Error('api_capability_snapshot_conflict');
  }
  compile(id: string, revision: number): DemoWorkflow {
    if (typeof id !== 'string' || !Number.isSafeInteger(revision) || revision < 1) throw new Error('invalid_workflow_reference');
    const w: Version<WorkflowDefinition> = this.version('workflows', id, revision);
    return { name: w.definition.name, source: { id, revision }, edges: w.definition.edges, nodes: w.definition.nodes.map(n => {
      const role: Version<RoleDefinition> = this.version('roles', n.roleId, n.roleRevision);
      const skills = this.readSkills(false,role.definition.skills, n.skills);
      return { ...(n.outputs !== undefined ? {outputs:n.outputs} : {}), id: n.id, name: n.name, ...(n.api?{api:this.resolveApi(n.api)}:{agentId:n.agentId!}), description: role.definition.description,
        ...(skills.length ? { skills } : {}), objective: n.prompt, prompt: `${role.definition.prompt}${n.prompt.trim() ? `\n\n本次任务目标：\n${n.prompt}` : ''}`, role: { id: role.id, revision: role.revision, name: role.definition.name } };
    }) };
  }
}
