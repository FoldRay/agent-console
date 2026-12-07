import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchResource } from '../src/use-workbench-resource.ts';

test('each workbench path owns its data, error and pending requests', async t => {
  const pending = [];
  t.mock.method(globalThis, 'fetch', path => new Promise(resolve => pending.push({path, resolve})));
  function respond(path, data, status = 200) {
    const request = pending.shift();
    assert.equal(request.path, path);
    request.resolve(Response.json(data, {status}));
  }

  const first = createWorkbenchResource('/api/first');
  let reading = first.refresh();
  respond('/api/first', {items:[1]});
  await reading;
  reading = first.refresh();
  respond('/api/first', {error:'request_failed'}, 503);
  await reading;
  assert.ok(first.getSnapshot().error);
  assert.deepEqual(first.getSnapshot().value, {items:[1]});

  const late = first.refresh();
  first.invalidate();
  const second = createWorkbenchResource('/api/second');
  assert.deepEqual(second.getSnapshot(), {value:null, error:''});
  let changes = 0;
  const unsubscribe = second.subscribe(() => changes++);
  reading = second.refresh();
  respond('/api/first', {items:['stale']});
  await late;
  assert.ok(first.getSnapshot().error);
  assert.equal(changes, 0);
  respond('/api/second', {items:[1]});
  await reading;
  const current = second.getSnapshot();
  assert.deepEqual(current, {value:{items:[1]}, error:''});
  reading = second.refresh();
  respond('/api/second', {items:[1]});
  await reading;
  assert.equal(second.getSnapshot(), current);
  assert.equal(changes, 1);
  unsubscribe();
});
