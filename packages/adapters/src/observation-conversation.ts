import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalConversationRef, ObservedConversation } from '@agent-console/contracts';
import { withinObservationRoot } from './observation-scope.ts';

const unavailable = (): ObservedConversation => ({title:null, latestRequest:null, requestStatus:'unavailable'});
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 2 * 1024 * 1024;
const object = (value:unknown):Record<string,unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string,unknown> : {};

function excerpt(value:unknown, limit:number):string|null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g,'[已隐藏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,'[已隐藏]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|authorization)["']?\s*[:=]\s*)(?:Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,'$1[已隐藏]')
    .replace(/\bBearer\s+[\w.+/=-]{8,}/gi,'Bearer [已隐藏]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[已隐藏]@')
    .replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim();
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0,limit-1).join('')+'…' : text || null;
}

// Read a bounded prefix for identity and a suffix for the most recent request.
// A gap or unreadable record cannot establish that the conversation was empty.
async function readJournal(path:string, profile:string) {
  if (await realpath(path) !== path || !withinObservationRoot(profile,path)) throw Error('scope');
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw Error('source');
    async function readAt(start:number,size:number) {
      const buffer=Buffer.alloc(size);
      const {bytesRead}=await file.read(buffer,0,size,start);
      if (bytesRead!==size) throw Error('changed');
      return buffer.toString('utf8');
    }
    const gap = stat.size > maxBytes;
    const first = await readAt(0,gap?256*1024:stat.size);
    const last = gap ? await readAt(stat.size-maxBytes+256*1024,maxBytes-256*1024) : first;
    const head = gap ? first.split('\n').slice(0,-1) : [];
    const tail = gap ? last.split('\n').slice(1) : last.split('\n');
    const parse = (line:string) => object(JSON.parse(line));
    return {head:head.filter(Boolean).map(parse), tail:tail.filter(Boolean).map(parse), gap};
  } finally { await file.close(); }
}

async function scoped(cwd:unknown, root:string) {
  if (typeof cwd!=='string' || !isAbsolute(cwd)) return false;
  try {return withinObservationRoot(root,await realpath(cwd));} catch {return false;}
}
function contentText(content:unknown) {
  if (typeof content==='string') return content;
  return Array.isArray(content) ? content.map(object)
    .filter(part=>['text','input_text'].includes(String(part.type)) && typeof part.text==='string')
    .map(part=>part.text).join(' ') : '';
}
function setRequest(result:ObservedConversation, content:unknown) {
  result.latestRequest=excerpt(contentText(content),140);
  result.requestStatus=result.latestRequest?'available':'no_text';
}
async function codexConversation(profile:string, root:string, ref:LocalConversationRef) {
  const result=unavailable(), id=ref.nativeSessionId;
  let journal:string|undefined;
  const index=join(profile,'state_5.sqlite');
  if (await realpath(index).catch(()=>null)===index) {
    const db=new DatabaseSync(index,{readOnly:true});
    try {
      const row=db.prepare('SELECT title,cwd,rollout_path FROM threads WHERE id=?').get(id);
      if (row) {
        if (!await scoped(row.cwd,root)) return result;
        result.title=excerpt(row.title,100);
        if (typeof row.rollout_path==='string') journal=row.rollout_path;
      }
    } finally {db.close();}
  }
  if (!journal) {
    const day=ref.startedAt.slice(0,10).split('-');
    const date=new Date(ref.startedAt);
    const localDay=[String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')];
    const dirs=new Set([join(profile,'sessions',...day),join(profile,'sessions',...localDay),join(profile,'archived_sessions')]);
    for (const dir of dirs) {
      if (await realpath(dir).catch(()=>null)!==dir) continue;
      const name=(await readdir(dir)).find(n=>n.startsWith('rollout-') && n.endsWith('-'+id+'.jsonl'));
      if (name) {journal=join(dir,name);break;}
    }
  }
  if (!journal || ![join(profile,'sessions'),join(profile,'archived_sessions')].some(dir=>withinObservationRoot(dir,journal!))
      || !basename(journal).endsWith('-'+id+'.jsonl')) return result;
  const data=await readJournal(journal,profile).catch(()=>null);
  if (!data) return result;
  const first=data.head[0]??data.tail[0], meta=object(first?.payload);
  if (first?.type!=='session_meta' || meta.id!==id || !await scoped(meta.cwd,root)) return unavailable();
  result.requestStatus=data.gap?'unavailable':'empty';
  let turnInScope=!data.gap;
  for (const record of data.tail) {
    if (record.type==='turn_context') {
      const cwd=object(record.payload).cwd;
      if (cwd!==undefined) turnInScope=await scoped(cwd,root);
    }
    if (record.type!=='event_msg') continue;
    const payload=object(record.payload), item=object(payload.item);
    if (payload.thread_id!==undefined && payload.thread_id!==id) continue;
    const completed=payload.type==='item_completed' && (item.type==='UserMessage'||item.type==='userMessage');
    if (!completed && payload.type!=='user_message') continue;
    if (turnInScope) setRequest(result,completed?item.content:payload.message);
    else {result.latestRequest=null;result.requestStatus='unavailable';}
  }
  return result;
}
const generatedInput=/^\s*<(?:system-reminder|environment_context|local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|task-notification|ide_[\w_]+)\b/i;
async function claudeConversation(profile:string, root:string, id:string) {
  const projects=join(profile,'projects');
  if (await realpath(projects)!==projects) return unavailable();
  const slug=root.replace(/[^a-z0-9]/gi,'-');
  const directories=(await readdir(projects,{withFileTypes:true})).filter(d=>d.isDirectory() && (d.name===slug || d.name.startsWith(slug+'-')));
  for (const dir of directories) {
    const file=join(projects,dir.name,id+'.jsonl');
    if (await realpath(file).catch(()=>null)!==file) continue;
    const data=await readJournal(file,profile);
    const result=unavailable();
    const verifiedDirectories=new Set<string>();
    let customTitle:string|null=null, autoTitle:string|null=null;
    result.requestStatus=data.gap?'unavailable':'empty';
    for (const [index, records] of [data.head,data.tail].entries()) {
      for (const record of records) {
        if (record.sessionId!==id || record.isSidechain===true) continue;
        if (record.cwd!==undefined) {
          if (typeof record.cwd!=='string') return unavailable();
          if (!verifiedDirectories.has(record.cwd)) {
            if (!await scoped(record.cwd,root)) return unavailable();
            verifiedDirectories.add(record.cwd);
          }
        }
        if (record.type==='custom-title') customTitle=excerpt(record.customTitle,100);
        if (record.type==='ai-title') autoTitle=excerpt(record.aiTitle,100);
        if (!index || record.type!=='user' || record.isMeta===true || record.isCompactSummary===true || !record.cwd) continue;
        if (record.turnOrigin!==undefined && record.turnOrigin!=='human') continue;
        const message=object(record.message);
        if (message.role!=='user') continue;
        if (Array.isArray(message.content) && message.content.some(chunk=>object(chunk).type==='tool_result')) continue;
        if (generatedInput.test(contentText(message.content))) continue;
        setRequest(result,message.content);
      }
    }
    if (verifiedDirectories.size) {result.title=customTitle??autoTitle;return result;}
  }
  return unavailable();
}

/** Called only for an owner-selected native profile and an already observed ID. */
export async function readObservationConversation(profile:string, root:string, ref:LocalConversationRef):Promise<ObservedConversation> {
  if (!uuid.test(ref.nativeSessionId)) return unavailable();
  try {
    if (await realpath(profile)!==profile || await realpath(root)!==root) return unavailable();
    return ref.providerId==='codex' ? await codexConversation(profile,root,ref) : await claudeConversation(profile,root,ref.nativeSessionId);
  } catch {return unavailable();}
}
