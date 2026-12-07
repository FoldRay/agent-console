// Deterministic test Agent; never selected by the default demo launcher.
import { createInterface } from 'node:readline';
import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('codex-cli 0.0.1'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('app-server --listen stdio://'); process.exit(0); }
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const notify = (method, params) => send({ method, params });
const threadId = 'demo-test-session', turnId = 'demo-test-turn';
const file = join(process.cwd(), 'result.md'); const item = { id: 'file-1', type: 'fileChange', changes: [{ path: file, kind: { type: 'add' }, diff: '+demo result' }] };
let prompt = '', ended = false;
function artifactText() {
  const match = /<fleet_supervisor_observation>\n([\s\S]*?)\n<\/fleet_supervisor_observation>/.exec(prompt);
  if (match) {
    const observation = JSON.parse(match[1]);
    if (observation.goal.includes('[invalid]')) return 'Not a valid decision';
    if (observation.goal.includes('[ask]') && !observation.messages.length) return JSON.stringify({type:'ask_user',reason:'Audience is required',question:'Who is the intended audience?'});
    const role = observation.roles.find(r=>r.id==='writer') ?? observation.roles[0];
    const reviewer = observation.roles.find(r=>r.id==='reviewer') ?? role;
    if (!observation.results.length) return JSON.stringify({type:'delegate',reason:'Need an initial result',tasks:[{name:'Draft the requested guide',roleId:role.id,roleRevision:role.revision,agentId:observation.agents[0],prompt:observation.goal.includes('[review]')?'fixture:draft-for-review':'fixture:ready-draft',inputTaskIds:[]}]});
    if (observation.results.length===1 && observation.results[0].text?.includes('needs_review')) return JSON.stringify({type:'delegate',reason:'Observed draft explicitly requires review',tasks:[{name:'Review observed draft',roleId:reviewer.id,roleRevision:reviewer.revision,agentId:observation.agents[0],prompt:'fixture:review the supplied draft',inputTaskIds:[observation.results[0].taskId]}]});
    const evidence=observation.results.filter(r=>r.state==='succeeded');
    return JSON.stringify({type:'finish',reason:'Available results satisfy the requested deliverable',result:'# Supervisor result\n\nCollected and reviewed the delegated output.',evidenceTaskIds:evidence.map(r=>r.taskId)});
  }
  if (prompt.includes('fixture:draft-for-review')) return '# Draft\n\nneeds_review: verify this draft before delivery.';
  return '# Demo result\n\n' + (prompt.includes('<previous_node_result>') ? 'Reviewed upstream result.\n' : 'First node result.\n');
}
const finish = status => { if (!ended) { ended = true; notify('turn/completed', { threadId, turn: { id: turnId, status } }); } };
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'demo-test' } });
  else if (m.method === 'config/read') send({id:m.id,result:{config:{mcp_servers:{}}}});
  else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: threadId } } });
  else if (m.method === 'turn/start') {
    prompt = m.params.input[0].text; if (process.env.FLEET_TEST_STARTS) appendFileSync(process.env.FLEET_TEST_STARTS, process.cwd() + '\n');
    send({ id: m.id, result: { turn: { id: turnId } } }); notify('turn/started', { threadId, turn: { id: turnId } });
    if (prompt.includes('fixture:terminal-output')) {
      for (let n=1;n<=40;n++) notify('item/completed',{threadId,turnId,item:{
        id:'progress-'+n,type:'agentMessage',text:'Checking document '+n+' of 40.',
      }});
    }
    notify('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
    send({ id: 0, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: item.id } });
  } else if (m.method === 'turn/interrupt') { send({ id: m.id, result: {} }); finish('interrupted'); }
  else if (m.id === 0 && m.result && !ended) {
    notify('serverRequest/resolved', { threadId, requestId: 0 });
    if (m.result.decision === 'accept') {
      writeFileSync(file, artifactText());
      notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed' } });
      notify('item/completed', { threadId, turnId, item: { id: 'message', type: 'agentMessage', text: 'Result written to result.md.' } }); finish('completed');
    } else { notify('item/completed', { threadId, turnId, item: { ...item, status: 'declined' } }); finish('interrupted'); }
  }
}).on('close', () => process.exit(0));
