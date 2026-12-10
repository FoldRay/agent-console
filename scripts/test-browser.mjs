import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { ControlInbox } from '../packages/orchestration/src/control-inbox.ts';
import { chromium } from 'playwright';

const {values} = parseArgs({options:{'browser-executable':{type:'string'}}});

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agent-console-test-')));
const data = join(temp, 'data'), workspace = join(temp, 'project');
const fixture = join(root, 'test/fixtures/console-agent.mjs');
const launcher = join(temp, 'codex');
const prefix = '/api';
const secondData = join(temp, 'device-2');
let service, browser, secondNode;

async function launch(port) {
  service = fork(join(root, 'scripts/start.mjs'), ['--port',String(port),'--data-dir',data], {
    stdio:['ignore','ignore','inherit','ipc'], windowsHide:true,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const ready = await Promise.race([
      once(service,'message',{signal:controller.signal}).then(([event]) => event),
      once(service,'exit',{signal:controller.signal}).then(([code]) => { throw Error('Console exited during startup: ' + code); }),
    ]);
    assert.equal(ready.type,'console.ready');
    return ready;
  } finally { clearTimeout(timeout); controller.abort(); }
}
async function shutdown(child = service) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child,'exit');
  child.kill('SIGTERM');
  const [code] = await exit;
  assert.equal(code,0);
}
function connect(scope, directory = data) {
  execFileSync(process.execPath, [join(root,'scripts/connect.mjs'), 'codex',workspace,
    '--executable',launcher,'--access',scope,'--data-dir',directory], {encoding:'utf8',stdio:['ignore','pipe','pipe'], windowsHide:true});
}
function cli(...args) {
  return execFileSync(process.execPath,[join(root,'apps/cli/bin/run.mjs'),...args,'--data-dir',join(data,'node')],
    {encoding:'utf8',windowsHide:true});
}
const cliData = (...args) => JSON.parse(cli(...args,'--json')).data;
async function until(read, timeout = 45000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(200);
  } while (Date.now() < end);
  throw Error('Acceptance condition timed out');
}

try {
  mkdirSync(workspace);
  const git = (...args) => execFileSync('git', ['-C',workspace,...args], {stdio:'ignore'});
  git('init','--quiet');
  writeFileSync(join(workspace,'README.md'), '# Test workspace\n');
  git('add','README.md');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--quiet','-m','Initial fixture');

  const {origin} = await launch(0);
  assert.deepEqual(cliData('workspaces','list').items,[]);
  const nodeStatus = cliData('daemon','status');
  assert.equal(nodeStatus.installation,'not_installed');
  assert.equal(nodeStatus.daemon.snapshot.phase,'running');
  assert.match(cli('daemon','status'),/本机节点 · 运行中/);
  assert.equal(cliData('doctor').healthy,true);
  const fixtureImport = 'await import(' + JSON.stringify(pathToFileURL(fixture).href) + ');';
  const firstEntry = join(temp,'interactive-only.mjs'), nextEntry = join(temp,'updated.mjs');
  writeFileSync(firstEntry, `#!/usr/bin/env node
if (process.argv.includes('--version')) console.log('codex-cli 0.0.1');
else if (process.argv.includes('--help')) console.log('Interactive commands only');
else { console.log('INTERACTIVE ENTRY'); ${fixtureImport} }
`, {mode:0o700});
  writeFileSync(nextEntry, `#!/usr/bin/env node
if (process.argv.length === 2) console.log('UPDATED ENTRY');
${fixtureImport}
`, {mode:0o700});
  symlinkSync(firstEntry,launcher);
  connect('terminal');
  const [registeredWorkspace] = cliData('workspaces','list').items;
  assert.equal(registeredWorkspace.repository,workspace);
  assert.ok(cli('workspaces','list').includes(registeredWorkspace.workspaceId + '  ' + workspace));
  assert.throws(() => connect('tasks'), error => error.status === 1 && error.stderr.includes('agent_entry_contract_missing'));
  browser = await chromium.launch({headless:true, executablePath:values['browser-executable']});
  const page = await browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(20000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const get = async path => {
    const res = await page.request.get(origin + prefix + path);
    assert.equal(res.status(),200,path);
    return res.json();
  };
  await page.goto(origin);
  await page.getByRole('heading',{name:'自主协作',exact:true}).waitFor();
  assert.equal(await page.getByRole('menuitem').count(),6);
  assert.equal(await page.getByRole('link',{name:'接入执行 Agent'}).getAttribute('href'),'/nodes?view=execution');
  assert.equal(await page.getByRole('combobox',{name:'使用的 Agent'}).count(),0);
  assert.deepEqual(await page.context().cookies(),[]);
  assert.equal(existsSync(join(data,'Open-Agent-Console.html')),false);
  const registry = new DatabaseSync(join(data,'platform','devices.sqlite'),{readOnly:true});
  try {
    assert.deepEqual(registry.prepare("SELECT name FROM sqlite_master WHERE name IN ('teams','members','sessions','login_transactions')").all(),[]);
  } finally { registry.close(); }
  for (const path of ['/auth/login','/auth/session','/api/teams/local/devices']) {
    assert.equal((await page.request.get(origin+path)).status(),404,path);
  }
  for (const headers of [{},{Origin:'https://other.example.invalid'}]) {
    const denied = await page.request.post(origin+prefix+'/device-pairings/preview',{headers,data:{code:'invalid'}});
    assert.equal(denied.status(),403);
    assert.equal((await denied.json()).error,'origin_forbidden');
  }
  const mobile = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  mobile.on('pageerror',error => pageErrors.push(error.message));
  await mobile.goto(origin+'/nodes');
  await mobile.getByRole('heading',{name:'节点与 Agent'}).waitFor();
  await mobile.getByRole('button',{name:'展开导航'}).click();
  await mobile.getByRole('dialog',{name:'工作空间导航'}).getByRole('menuitem',{name:'运行记录'}).click();
  await mobile.getByRole('heading',{name:'运行记录',exact:true}).waitFor();
  assert.ok(await mobile.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await mobile.close();
  console.log('PASS direct desktop and mobile workbench, retired account routes and same-origin writes');
  assert.deepEqual(await get('/execution-resources'),[]);
  const [device] = await get('/devices');
  await until(async () => (await get('/devices/'+device.id+'/terminals')).length);
  await page.getByRole('banner').getByRole('button',{name:'新建终端',exact:true}).click();
  await page.waitForURL(origin+'/terminals');
  const screen = page.locator('.device-terminal-screen');
  await screen.getByText('INTERACTIVE ENTRY',{exact:false}).first().waitFor();
  const processLine = screen.getByText(/PROCESS \d+/).first();
  await processLine.waitFor();
  const pid = /PROCESS (\d+)/.exec(await processLine.textContent())[1];
  async function input(text) {
    await screen.locator('textarea').focus();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await screen.getByText('REPLY '+text+' @ '+pid,{exact:false}).first().waitFor();
  }
  const targets = () => get('/devices/'+device.id+'/terminals');
  const [originalTarget] = await targets();
  const [originalGrant] = cliData('terminal','list').grants;
  await input('first');
  const replacement = join(temp,'codex.next');
  symlinkSync(nextEntry,replacement);
  renameSync(replacement,launcher);
  await page.reload();
  await screen.getByText('PROCESS '+pid,{exact:false}).first().waitFor();
  await input('reconnected');
  await page.getByRole('button',{name:'结束会话',exact:true}).click();
  await page.getByRole('button',{name:'结束',exact:true}).click();
  await screen.waitFor({state:'detached'});
  const history = page.locator('.terminal-history');
  await history.locator('summary').click();
  await history.getByRole('button',{name:/终端 1.*回看/}).click();
  await history.getByText('REPLY reconnected @ '+pid,{exact:false}).first().waitFor();
  console.log('PASS terminal-only access, PTY input, same-process reconnect and archived screen');

  unlinkSync(launcher);
  await until(async () => (await targets()).some(t=>t.id===originalTarget.id && t.unavailable==='entry_changed'));
  await page.getByText('pnpm fleet agents list',{exact:true}).first().waitFor();
  const newTerminal = page.getByRole('banner').getByRole('button',{name:'新建终端',exact:true});
  await newTerminal.click();
  const unavailable = page.getByRole('menuitem',{name:/命令暂不可用/});
  await unavailable.waitFor();
  assert.equal(await unavailable.getAttribute('aria-disabled'),'true');
  await page.keyboard.press('Escape');
  for (const args of [['agents','list'],['terminal','list']]) {
    const human = cli(...args);
    assert.ok(human.includes(launcher) && human.includes('命令当前不可执行'));
    assert.ok(!JSON.stringify(cliData(...args)).includes(launcher));
  }
  symlinkSync(nextEntry,launcher);
  await until(async () => (await targets()).some(t=>t.id===originalTarget.id && !t.unavailable && t.historyCount===1));
  connect('terminal');
  assert.deepEqual(cliData('terminal','list').grants,[originalGrant]);
  const recovery = cliData('agents','recover',originalGrant.registrationId);
  assert.equal(recovery.state,'local_authorized');
  assert.deepEqual(recovery.steps,[]);
  await newTerminal.click();
  await screen.getByText('UPDATED ENTRY',{exact:false}).first().waitFor();
  await page.getByRole('button',{name:'结束会话',exact:true}).click();
  await page.getByRole('button',{name:'结束',exact:true}).click();
  await screen.waitFor({state:'detached'});
  await until(async () => (await targets()).some(t=>t.id===originalTarget.id && t.historyCount===2));
  assert.deepEqual(await get('/execution-resources'),[]);
  const registrations = cliData('agents','list');
  assert.deepEqual(Object.keys(registrations).sort(),['items','nextAfterRegistrationId']);
  const reports = cliData('agents','doctor').items;
  const tasks = registrations.items.find(item=>item.registrationId.endsWith('-tasks'));
  assert.deepEqual(reports.map(r=>r.registrationId).sort(),[originalGrant.registrationId,tasks.registrationId].sort());
  assert.deepEqual(reports.find(r=>r.registrationId===tasks.registrationId),{
    registrationId:tasks.registrationId,...cliData('agents','doctor',tasks.registrationId),
  });
  cliData('agents','refresh',tasks.registrationId,'--revision',String(tasks.revision));
  console.log('PASS personal launcher replacement, workspace status, stable grant and independent task checks');
  connect('tasks');
  const resource = await until(async () => (await get('/execution-resources')).find(r => r.ready));
  connect('both');
  assert.equal((await get('/execution-resources')).length,1);
  assert.equal((await get('/devices/'+device.id+'/terminals')).length,1);
  cliData('terminal','revoke',originalGrant.registrationId);
  await until(async ()=>(await get('/devices/'+device.id+'/terminals')).length===0);
  await page.getByRole('menuitem',{name:'自主协作',exact:true}).click();
  await page.getByRole('textbox',{name:'任务目标'}).fill('Draft a short guide [review]');
  await page.getByRole('textbox',{name:'完成标准'}).fill('Review the draft and deliver a final summary.');
  await page.getByRole('button',{name:'开始协作'}).click();
  await page.waitForURL('**/run/*');
  const runId = new URL(page.url()).pathname.split('/').pop();
  const endpoint = '/runs/' + runId;
  const run = await until(async () => {
    const current = await get(endpoint);
    assert.ok(!['failed','cancelled','needs_attention'].includes(current.state),JSON.stringify({
      state:current.state, reason:current.supervisor?.reason,
      tasks:current.tasks.map(t => ({state:t.state,error:t.error})),
    }));
    return current.state === 'succeeded' && current;
  }, 150000);
  assert.equal(run.supervisor.rounds.length,3);
  assert.equal(run.tasks.filter(t => t.purpose==='delegation').length,2);
  assert.ok(run.tasks.every(t => t.state==='succeeded' && t.node.agentId === resource.id));
  for (const task of run.tasks.filter(t => t.purpose === 'delegation')) {
    const download = await page.request.get(origin + prefix + endpoint + '/artifact?taskId=' + task.id);
    assert.equal(download.status(),200);
    assert.equal(await download.text(), task.artifact.text);
    assert.ok(task.artifact.text.trim().length);
  }
  assert.match(await (await page.request.get(origin+prefix+endpoint+'/artifact')).text(),/Collected and reviewed/);
  await page.getByText('最终交付',{exact:true}).waitFor();
  async function post(path, body) {
    const response = await page.request.post(origin+prefix+path, {data:body, headers:{Origin:origin}});
    assert.ok(response.ok(),path+' · '+await response.text());
    const result = await response.json();
    if (!result.control) return result;
    return until(async () => {
      const receipt = await get('/controls/'+result.control.id);
      assert.notEqual(receipt.state,'rejected',receipt.error);
      return receipt.state === 'applied' && receipt.result;
    });
  }
  const nodes = ['draft','review'].map((id,i) => ({
    id, name:id, roleId:i?'reviewer':'writer', roleRevision:1, agentId:resource.id,
    prompt:i?'Write a short summary.':'Write a short summary. fixture:terminal-output', outputs:[], x:i*300, y:0,
  }));
  const flow = await post('/workflows',{id:'two-step',expectedRevision:0,definition:{
    name:'Two steps',nodes,edges:[{from:'draft',to:'review'}],
  }});
  const fixed = await post('/runs',{requestId:randomUUID(),workflowId:flow.id,revision:flow.revision,approvalMode:'manual'});
  const fixedEndpoint = '/runs/'+fixed.id;
  const [draftTask,reviewTask] = (await get(fixedEndpoint)).tasks;
  const approvalFor = task => until(async () => {
    const item = (await get(fixedEndpoint)).tasks.find(t=>t.id===task.id);
    return Object.values(item.approvals).find(a=>a.status==='pending' && !item.decisions[a.request.scope.interactionId])?.request;
  });
  const approve = (task,review) => post(fixedEndpoint+'/decision',{taskId:task.id,
    interactionId:review.scope.interactionId,decision:'allow',review});
  const draftApproval = await approvalFor(draftTask);
  await page.goto(origin+'/nodes?view=tasks');
  const draftRow = page.getByRole('article').filter({has:page.getByRole('link',{name:'draft',exact:true})});
  await draftRow.getByRole('link',{name:'打开终端'}).click();
  await page.getByRole('heading',{name:'任务终端',exact:true}).waitFor();
  const output = page.getByRole('log',{name:'任务终端输出'});
  await output.getByText('已请求审批',{exact:true}).waitFor();
  assert.equal(await output.getByText('Result written to result.md.',{exact:true}).count(),0);
  assert.equal(await output.getByRole('textbox').count(),0);
  await page.reload();
  await output.getByText('已请求审批',{exact:true}).waitFor();
  const mobileViewer = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  mobileViewer.on('pageerror',error=>pageErrors.push(error.message));
  await mobileViewer.goto(origin+'/terminals');
  await mobileViewer.getByRole('region',{name:'调度任务'}).getByRole('listitem')
    .filter({has:mobileViewer.getByText('draft',{exact:true})}).getByRole('link',{name:'打开终端'}).click();
  const mobileOutput=mobileViewer.getByRole('log',{name:'任务终端输出'});
  await mobileOutput.getByText('已请求审批',{exact:true}).waitFor();
  assert.ok(await mobileViewer.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await output.getByText('Checking document 1 of 40.',{exact:true}).waitFor({state:'attached'});
  await output.hover();
  await page.mouse.wheel(0,-2400);
  const followButton=page.getByRole('button',{name:'跟随最新输出'});
  await followButton.waitFor();
  await approve(draftTask,draftApproval);
  await output.getByText('Result written to result.md.',{exact:true}).waitFor();
  await mobileOutput.getByText('Result written to result.md.',{exact:true}).waitFor();
  assert.equal(await output.getByText('已请求审批',{exact:true}).count(),1);
  assert.ok(await output.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop>24));
  await followButton.click();
  assert.ok(await output.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<24));
  const seqs = await output.locator('[data-seq]').evaluateAll(rows=>rows.map(row=>Number(row.dataset.seq)));
  assert.deepEqual(seqs,[...new Set(seqs)].sort((a,b)=>a-b));
  await mobileViewer.close();
  const reviewApproval = await approvalFor(reviewTask);
  await page.getByRole('button',{name:'返回节点与 Agent'}).click();
  await page.waitForURL(origin+'/nodes?view=tasks');
  await page.goto(origin+'/run/'+fixed.id);
  const reviewRow = page.locator('.result-summary').filter({hasText:'review'});
  await reviewRow.getByRole('link',{name:'打开终端'}).click();
  await output.getByText('已请求审批',{exact:true}).waitFor();
  assert.equal(await output.getByText('Result written to result.md.',{exact:true}).count(),0);
  await approve(reviewTask,reviewApproval);
  await output.getByText('Result written to result.md.',{exact:true}).waitFor();
  const completed = await until(async () => {
    const value = await get('/runs/'+fixed.id);
    assert.ok(!['cancelled','needs_attention','failed'].includes(value.state),value.state);
    return value.state === 'succeeded' && value;
  },90000);
  assert.equal(completed.tasks.length,2);
  assert.ok(completed.tasks.every(t=>t.artifacts.requiredComplete));
  assert.match(completed.tasks[1].artifact.text,/Reviewed upstream result/);
  const taskId = completed.tasks[0].id;
  assert.ok(cli('tasks','list').includes(taskId));
  assert.match(cli('logs',taskId,'--limit','1'),/序号/);
  const logs = cliData('logs',taskId);
  assert.ok(logs.events.some(event=>event.type==='agent.message'));
  const attemptId = completed.tasks[0].command.command.scope.attemptId;
  const terminalUrl = origin+prefix+fixedEndpoint+'/tasks/'+taskId+'/terminal';
  assert.equal((await page.request.get(terminalUrl,{headers:{Origin:'https://other.example.invalid'}})).status(),403);
  assert.equal((await page.request.get(terminalUrl+'?attemptId='+completed.tasks[1].command.command.scope.attemptId)).status(),404);
  assert.equal((await page.request.get(origin+prefix+endpoint+'/tasks/'+taskId+'/terminal')).status(),404);
  await page.goto(origin+'/run/'+fixed.id+'?task='+taskId);
  await page.getByRole('combobox',{name:'选择执行记录'}).click();
  await page.getByText(/第 1 次执行/).last().click();
  await page.getByRole('link',{name:'打开终端'}).click();
  assert.equal(new URL(page.url()).searchParams.get('attempt'),attemptId);
  await output.getByText('Result written to result.md.',{exact:true}).waitFor();
  const port = new URL(origin).port;
  await shutdown();
  await page.getByText('连接中断，正在重连…',{exact:true}).waitFor();

  // Reopen the previous standalone release's on-disk layout with a pending durable write.
  const platform = join(data,'platform'), previous = join(temp,'previous-platform');
  renameSync(platform,previous);
  mkdirSync(join(platform,'teams'),{recursive:true});
  for (const suffix of ['','-wal','-shm']) {
    const file = join(previous,'devices.sqlite'+suffix);
    if (existsSync(file)) renameSync(file,join(platform,'identity.sqlite'+suffix));
  }
  const ledger = join(platform,'teams','local');
  renameSync(previous,ledger);
  const db = new DatabaseSync(join(ledger,'platform.sqlite'));
  let queued;
  try {
    queued = new ControlInbox(db).enqueue({teamId:'local',actorId:'owner',operation:'catalog.save',requestId:randomUUID(),
      payload:{kind:'roles',body:{id:'queued-role',expectedRevision:0,definition:{name:'Queued role',description:'',prompt:'Write the result.'}}}});
    assert.equal(queued.state,'pending');
  } finally { db.close(); }
  await launch(port);
  await page.getByRole('status').filter({hasText:'执行记录'}).waitFor();
  assert.equal(await output.getByText('Result written to result.md.',{exact:true}).count(),1);
  await page.reload();
  await output.getByText('Result written to result.md.',{exact:true}).waitFor();
  console.log('PASS task terminal from node list and run, live messages before/after approval, mobile, reload, scoped historical replay after restart');
  const applied = await until(async () => {
    const receipt = await get('/controls/'+queued.id);
    assert.notEqual(receipt.state,'rejected',receipt.error);
    return receipt.state==='applied' && receipt.result;
  });
  assert.equal(applied.id,'queued-role');
  const originalFile = await page.request.get(origin+prefix+'/runs/'+fixed.id+'/artifact?taskId='+taskId);
  assert.equal(originalFile.status(),200);
  assert.equal(await originalFile.text(),completed.tasks[0].artifact.text);
  assert.equal((await get(endpoint)).state,'succeeded');
  assert.equal((await get('/devices'))[0].id,device.id);
  assert.equal((await get('/state')).runs.length,2);
  secondNode = fork(join(root,'apps/daemon/src/index.ts'), ['--foreground',join(secondData,'node')], {
    stdio:['ignore','pipe','inherit','ipc'], windowsHide:true,
  });
  const lines = createInterface({input:secondNode.stdout});
  try {
    const [line] = await once(lines,'line',{signal:AbortSignal.timeout(20000)});
    assert.equal(JSON.parse(line).type,'daemon.started');
  } finally { lines.close(); }
  function remoteCli(...args) {
    const out = execFileSync(process.execPath, [join(root,'apps/cli/bin/run.mjs'),...args,
      '--data-dir',join(secondData,'node'),'--json'], {encoding:'utf8',windowsHide:true});
    const response = JSON.parse(out);
    assert.ok(response.ok,args.join(' '));
    return response.data;
  }
  const pairing = remoteCli('platform','pair','--url',origin,'--name','Second device','--allow-loopback');
  await page.goto(origin+'/nodes?view=devices');
  await page.getByRole('button',{name:'配对设备',exact:true}).click();
  await page.getByRole('textbox',{name:'配对码'}).fill(pairing.pairing.code);
  await page.getByRole('button',{name:'查找设备'}).click();
  await page.getByRole('button',{name:'绑定设备',exact:true}).click();
  await page.getByRole('dialog',{name:'配对设备'}).waitFor({state:'hidden'});
  const bound = await until(() => {
    const status = remoteCli('platform','status');
    return status.state === 'paired' && status;
  });
  await page.getByText('Second device',{exact:true}).waitFor();
  assert.notEqual(bound.device.id,device.id);
  assert.equal((await get('/execution-resources')).length,1);
  connect('tasks',secondData);
  const secondResource = await until(async () => (await get('/execution-resources')).find(r => r.ready && r.deviceId === bound.device.id));
  assert.notEqual(secondResource.id,resource.id);
  assert.equal((await get('/devices')).length,2);
  assert.deepEqual(pageErrors,[]);
  console.log('PASS authorized task dispatch, three decision rounds, two delegations, final artifact, two-step DAG, CLI task log, legacy devices/runs/artifacts/queued receipt and automatic second-device pairing');
} finally {
  await browser?.close();
  try { await Promise.all([shutdown(service), ...(secondNode ? [shutdown(secondNode)] : [])]); } finally {
    const socket = 'fleet-' + createHash('sha256').update(JSON.stringify([join(data,'node')])).digest('hex').slice(0,24);
    spawnSync('tmux',['-L',socket,'kill-server'],{stdio:'ignore'});
    rmSync(temp, {recursive:true,force:true});
  }
}
