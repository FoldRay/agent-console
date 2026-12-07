import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDemoWorkflow, parentIndexes } from '../src/index.ts';
const node = { name: 'Writer', description: '', prompt: 'Write a result', agentId: 'demo-codex' };
test('workflow snapshots accept explicit sequential nodes and reject unbounded or executable configuration', () => {
  assert.deepEqual(parseDemoWorkflow({ name: 'Flow', nodes: [node] }), { name: 'Flow', nodes: [node] });
  for (const input of [{ name: 'Flow', nodes: [] }, { name: 'Flow', nodes: Array(21).fill(node) }, { name: 'Flow', nodes: [{ ...node, prompt: '' }] }, { name: 'Flow', nodes: [{ ...node, command: 'sh' }] }]) assert.throws(() => parseDemoWorkflow(input));
});
test('DAG validates identities, edges, cycles and preserves explicit independent roots', () => {
  const n = id => ({ ...node, id });
  const graph = { name: 'Branch join', nodes: ['a','b','c','d'].map(n), edges: [{from:'a',to:'b'},{from:'a',to:'c'},{from:'b',to:'d'},{from:'c',to:'d'}] };
  assert.equal(parseDemoWorkflow(graph).edges.length, 4);
  assert.deepEqual(parseDemoWorkflow({...graph,edges:[]}).edges, []);
  for(const edge of [{from:'d',to:'a'},{from:'a',to:'a'},{from:'a',to:'missing'},{from:'a',to:'b'}]) assert.throws(()=>parseDemoWorkflow({...graph,edges:[...graph.edges,edge]}));
  assert.throws(()=>parseDemoWorkflow({...graph,nodes:[...graph.nodes,n('a')]}));
  assert.deepEqual(parentIndexes(graph, 0), []);
  assert.deepEqual(parentIndexes(graph, 3), [1, 2]);
  assert.deepEqual(parentIndexes(graph, -1), []);
  assert.deepEqual(parentIndexes(graph, 99), []);
  assert.deepEqual(parentIndexes({ name: 'Seq', nodes: [node, node] }, -1), []);
  assert.deepEqual(parentIndexes({ name: 'Seq', nodes: [node, node] }, 1), [0]);
});
