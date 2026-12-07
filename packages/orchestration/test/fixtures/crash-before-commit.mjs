import { DatabaseSync } from 'node:sqlite';
import { ControlInbox } from '../../src/index.ts';
const db=new DatabaseSync(process.argv[2]);
const inbox=new ControlInbox(db,()=>10000),lease=inbox.acquire('crashing-worker',1000);
inbox.applyNext(lease,request=>{
 db.prepare('INSERT INTO domain_effects VALUES(?,?)').run(request.requestId,'uncommitted');
 process.send('domain-written');
 // Keep the SQLite transaction open until the parent kills this process.
 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
 throw Error('parent_did_not_kill_fixture');
});
