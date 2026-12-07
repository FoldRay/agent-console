import test from 'node:test';
import assert from 'node:assert/strict';
import { applyNodeChanges } from '@xyflow/react';
import { reconcileNodes, completedPositions, commitPositions, nextNodePosition } from '../src/workflow/canvas-state.ts';

const definitions = [
  { id:'a', name:'Plan', roleId:'planner', roleRevision:1, agentId:'local', prompt:'Original', x:80, y:100 },
  { id:'b', name:'Write', roleId:'writer', roleRevision:1, agentId:'local', prompt:'Second', x:400, y:100 },
];
const workflow = { name:'Test', nodes:definitions, edges:[{from:'a',to:'b'}] };
const measured = () => applyNodeChanges(definitions.map(n => ({ id:n.id, type:'dimensions', dimensions:{width:216,height:170} })), reconcileNodes([],definitions,[],null));

test('polling and property edits preserve dimensions and unchanged node identities', () => {
  const nodes = measured();
  assert.equal(reconcileNodes(nodes,structuredClone(definitions),[],null),nodes);
  const renamed = reconcileNodes(nodes,[{...definitions[0],name:'New name'},definitions[1]],[],null);
  assert.equal(renamed[0].measured,nodes[0].measured);
  assert.equal(renamed[1],nodes[1]);
  assert.equal(renamed[0].data.label,'New name');
  assert.equal(reconcileNodes(renamed,[{...definitions[0],name:'New name'},definitions[1]],[],'a')[0].measured,nodes[0].measured);
});

test('continuous movement keeps measurements, ignores stale polled coordinates, and commits only the drop', () => {
  let nodes = measured(), commits = [], latest = workflow;
  const other = nodes[1];
  for(let i=1;i<=120;i++) {
    const changes = [{type:'position', id:'a', position:{x:80+i,y:100+i},dragging:true}];
    nodes = applyNodeChanges(changes,nodes);
    commits.push(...completedPositions(changes));
    nodes = reconcileNodes(nodes,definitions,[],null);
    assert.deepEqual(nodes[0].position,{x:80+i,y:100+i});
    assert.deepEqual(nodes[0].measured,{width:216,height:170});
    assert.equal(nodes[1],other);
  }
  assert.equal(commits.length,0);
  // A simultaneous property edit must not be lost when coordinates are committed.
  latest = {...latest,nodes:[{...definitions[0],prompt:'Edited during drag'},definitions[1]]};
  const finished = [{type:'position',id:'a',position:nodes[0].position,dragging:false}];
  commits = completedPositions(finished);
  assert.equal(commits.length,1);
  latest = commitPositions(latest,commits);
  nodes = applyNodeChanges(finished,nodes);
  assert.equal(reconcileNodes(nodes,latest.nodes,[],null),nodes);
  assert.equal(latest.nodes[0].x,200);
  assert.equal(latest.nodes[0].prompt,'Edited during drag');
  assert.equal(latest.edges,workflow.edges);
  assert.equal(latest.nodes[1],definitions[1]);
  assert.equal(commitPositions(latest,commits),latest);
});

test('keyboard movement commits, selection/dimensions do not, and removed nodes cannot be resurrected', () => {
  assert.deepEqual(completedPositions([{type:'select',id:'a',selected:true},{type:'dimensions',id:'a',dimensions:{width:220,height:180}}]),[]);
  const positions = completedPositions([{type:'position',id:'a',position:{x:90,y:100}}]);
  assert.equal(commitPositions(workflow,positions).nodes[0].x,90);
  const deleted = {...workflow,nodes:[definitions[1]]};
  assert.equal(commitPositions(deleted,positions),deleted);
  const reconciled = reconcileNodes(measured(),[definitions[1]],[],null);
  assert.equal(reconciled.length,1);
  assert.equal(reconciled[0].id,'b');
  assert.deepEqual(reconciled[0].measured,{width:216,height:170});
});

test('adding a node uses a free slot after moving or deleting another node', () => {
  assert.deepEqual(nextNodePosition(definitions), {x:680, y:70});
  assert.deepEqual(nextNodePosition([definitions[1]]), {x:60, y:70});
  assert.deepEqual(nextNodePosition([{...definitions[0], x:240, y:190}]), {x:680, y:70});
});
