import test from 'node:test';
import assert from 'node:assert/strict';
import {api} from '../src/api.ts';
test('accepted control is polled through its receipt without repeating a mutation after network loss',async t=>{
 const id='12345678-1234-1234-1234-123456789012',calls=[];let polls=0;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  calls.push({url,method:options.method});
  if(options.method==='POST')assert.match(options.headers['X-Fleet-Request-Id'],/^[a-f0-9-]{36}$/);
  if(options.method==='POST')return Response.json({accepted:true,control:{id,state:'pending'}});
  if(++polls===1)throw new TypeError('network interrupted');
  return Response.json({id,state:'applied',result:{accepted:true}});
 });
 assert.deepEqual(await api('/api/runs/run/cancel',{}),{accepted:true});
 assert.equal(calls.filter(call=>call.method==='POST').length,1);
 assert.deepEqual(calls.slice(1).map(call=>call.url),['/api/controls/'+id,'/api/controls/'+id]);
});

test('a rejected receipt propagates the domain refusal without resubmitting',async t=>{
 const id='12345678-1234-1234-1234-123456789012';let posts=0;
 t.mock.method(globalThis,'fetch',async(_url,options)=>{
  if(options.method==='POST'){posts++;return Response.json({control:{id,state:'pending'}});}
  return Response.json({id,state:'rejected',error:'approval_expired'});
 });
 await assert.rejects(api('/api/runs/run/decision',{}),err=>err.message==='approval_expired'&&err.definitive===true);assert.equal(posts,1);
});

test('non-JSON error responses throw request_failed instead of SyntaxError',async t=>{
 t.mock.method(globalThis,'fetch',async()=>new Response('<html>502 Bad Gateway</html>',{status:502,headers:{'Content-Type':'text/html'}}));
 await assert.rejects(api('/api/runs'),/request_failed/);
});

test('the console reads runs from its direct API', async t=>{
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.equal(url,'/api/runs/run');assert.equal(options.method,'GET');
  return Response.json({id:'run'});
 });
 assert.deepEqual(await api('/api/runs/run'),{id:'run'});
});
