import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {HttpJobClient} from '../src/http-job.ts';
const request={protocolVersion:1,requestId:'request-1',capability:'image',input:{prompt:'Fixture only'}};
const snapshot={protocolVersion:1,requestId:'request-1',jobId:'job-1',state:'running'};
async function fixture(t,handler){const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});return `http://127.0.0.1:${server.address().port}/gateway/`;}
function client(url,extra={}){return new HttpJobClient({baseUrl:url,allowLoopbackHttp:true,...extra});}
test('HTTP job transport uses fixed endpoints, per-request auth and stable idempotency keys',async t=>{
 const calls=[];const url=await fixture(t,async(req,res)=>{let body='';for await(const part of req)body+=part;calls.push({url:req.url,method:req.method,authorization:req.headers.authorization,key:req.headers['idempotency-key'],body:body?JSON.parse(body):null});res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(snapshot));});
 let token='first-fixture-token';const api=client(url,{token:()=>token});await api.submit({...request,input:{url:'https://not-the-endpoint.example'}});token='second-fixture-token';await api.lookup('request-1');await api.poll('request-1','job-1');await api.cancel('request-1','job-1','cancel-1');
 assert.deepEqual(calls.map(c=>[c.method,c.url]),[['POST','/gateway/jobs'],['GET','/gateway/requests/request-1'],['GET','/gateway/jobs/job-1'],['POST','/gateway/jobs/job-1/cancel']]);
 assert.equal(calls[0].key,'request-1');assert.equal(calls[3].key,'cancel-1');assert.equal(calls[0].authorization,'Bearer first-fixture-token');assert.equal(calls[1].authorization,'Bearer second-fixture-token');assert.equal(calls[0].body.input.url,'https://not-the-endpoint.example');
 assert.throws(()=>api.poll('request-1','../escape'),/external_reference_invalid/);
});
test('HTTP transport refuses endpoint credentials, non-HTTPS and redirects',async t=>{
 for(const baseUrl of ['http://example.com/','https://user:secret@example.com/','https://example.com/?token=secret','https://example.com/#fragment','file:///tmp/x'])assert.throws(()=>new HttpJobClient({baseUrl}),/external_endpoint_invalid/);
 let destinationHits=0;const destination=await fixture(t,(_req,res)=>{destinationHits++;res.end();});
 const url=await fixture(t,(_req,res)=>{res.writeHead(302,{Location:destination});res.end();});
 await assert.rejects(()=>client(url,{token:()=> 'fixture-secret'}).submit(request),/external_redirect_refused/);assert.equal(destinationHits,0);
});
test('HTTP responses are bounded, validated and error bodies are never propagated',async t=>{
 let mode='missing';const url=await fixture(t,(_req,res)=>{
   if(mode==='missing'){res.writeHead(404);res.end('private detail');return;}
   if(mode==='error'){res.writeHead(403);res.end('secret-token-body');return;}
   if(mode==='delay')return;
   res.writeHead(200,{'Content-Type':'application/json'});res.end(mode==='large'?'x'.repeat(270000):mode==='foreign'?JSON.stringify({...snapshot,requestId:'foreign'}):'{broken');
 });const api=client(url,{timeoutMs:100});assert.equal(await api.lookup('request-1'),null);
 for(const [kind,error] of [['error','external_credential_rejected'],['foreign','external_response_invalid'],['large','external_response_limit'],['invalid','external_response_invalid'],['delay','external_request_timeout']]){mode=kind;await assert.rejects(()=>api.submit(request),e=>e.message===error&&!String(e).includes('secret-token-body'));}
});
