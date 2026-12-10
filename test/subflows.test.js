// Subflow nodes: one flow run as a step of another, compiled into a nested
// micro-flow Workflow. Runs against in-memory SQLite.
process.env.DATABASE_URL = 'sqlite::memory:';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { initDatabase, sequelize, Flow, Execution } = await import('../server/db.js');
const { runFlow, preview, stopRun, bus } = await import('../server/engine/runner.js');
const { cleanGraph, subflowTargets } = await import('../server/api/flows.js');
const { createSnapshot } = await import('../server/drafts.js');
const { GraphError } = await import('../server/engine/compile.js');
const { recordNames } = await import('../shared/nodes.js');

const node = (id, type, config = {}, settings = {}) => ({ id, type, name: id, x: 0, y: 0, config, settings });
const edge = (from, port, to) => ({ id: `${from}.${port}>${to}`, from, port, to });

const makeFlow = (name, nodes, edges, options = { exit_on_error: true }) =>
  Flow.create({ name, graph: cleanGraph({ nodes, edges }), options });

async function run(flow) {
  const { execution_id, done } = await runFlow({ flow });
  const result = await done;
  return { result, execution: await Execution.findByPk(execution_id) };
}

const last = (execution, id) => execution.node_runs[id]?.at(-1);

before(async () => { await initDatabase(); });
after(async () => { await sequelize.close(); });

test('a subflow gets the input, keeps its own $node, and hands back its last output', async () => {
  const child = await makeFlow('Greeter', [
    node('in', 'subflow_trigger'),
    node('shared', 'set', { assignments: 'from = child' }),
    node('greet', 'set', { assignments: 'greeting = hi {{name}}\nseen = {{$node["shared"].from}}' }),
  ], [edge('in', 'main', 'shared'), edge('shared', 'main', 'greet')]);

  const parent = await makeFlow('Parent', [
    node('start', 'manual', { json: '{"person":{"name":"Ada"}}' }),
    node('shared', 'set', { assignments: 'from = parent' }),
    node('sub', 'subflow', { flow_id: child.id, input: '{{person}}' }),
    node('after', 'set', { assignments: 'result = {{greeting}}' }),
  ], [edge('start', 'main', 'shared'), edge('shared', 'main', 'sub'), edge('sub', 'main', 'after')]);

  const { result, execution } = await run(parent);
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(last(execution, 'sub').output, { name: 'Ada', from: 'child', greeting: 'hi Ada', seen: 'child' });
  assert.equal(last(execution, 'sub').flow_id, child.id);
  assert.equal(last(execution, 'after').output.result, 'hi Ada');
  // The child's nodes are recorded under prefixed ids, and named "Subflow › Node".
  assert.deepEqual(last(execution, 'sub/in').output, { name: 'Ada' });
  assert.equal(last(execution, 'shared').output.from, 'parent', 'the parent\'s node of the same name is untouched');
  assert.ok(execution.log.some((e) => e.text.startsWith('sub › greet')), 'log lines name the child node');
  assert.equal(execution.graph.subflows[child.id].name, 'Greeter');
  assert.equal(recordNames(execution.graph).get('sub/greet'), 'sub › greet');
});

test('the Respond body wins over the last output', async () => {
  const child = await makeFlow('Responder', [
    node('in', 'subflow_trigger'),
    node('reply', 'respond', { body: '{"ok": true, "n": {{n}}}' }),
    node('later', 'set', { assignments: 'ignored = yes' }),
  ], [edge('in', 'main', 'reply'), edge('reply', 'main', 'later')]);
  const parent = await makeFlow('P', [
    node('start', 'manual', { json: '{"n":4}' }),
    node('sub', 'subflow', { flow_id: child.id }),
  ], [edge('start', 'main', 'sub')]);
  const { result, execution } = await run(parent);
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(last(execution, 'sub').output, { ok: true, n: 4 });
  assert.equal(result.response, null, 'the child\'s Respond doesn\'t answer the parent\'s caller');
});

test('a failing subflow fails the node, retries the whole flow, and skips what follows', async () => {
  const child = await makeFlow('Flaky', [
    node('in', 'subflow_trigger'),
    node('boom', 'chaos', { fail_pct: 100, latency_ms: 0 }),
  ], [edge('in', 'main', 'boom')]);
  const parent = await makeFlow('P', [
    node('start', 'manual'),
    node('sub', 'subflow', { flow_id: child.id }, { retries: 1 }),
    node('after', 'set', { assignments: 'x = 1' }),
  ], [edge('start', 'main', 'sub'), edge('sub', 'main', 'after')], { exit_on_error: false });
  const { execution } = await run(parent);
  assert.equal(last(execution, 'sub').status, 'error');
  assert.match(last(execution, 'sub').error, /chaos monkey struck/);
  assert.equal(execution.node_runs['sub/in'].length, 2, 'the retry ran the whole child again');
  assert.equal(last(execution, 'after').status, 'skipped');
});

test('a child with "stop on error" off doesn\'t fail its Subflow node', async () => {
  const child = await makeFlow('Tolerant', [
    node('in', 'subflow_trigger'),
    node('boom', 'chaos', { fail_pct: 100, latency_ms: 0 }),
    node('fine', 'set', { assignments: 'still = here' }),
  ], [edge('in', 'main', 'boom'), edge('in', 'main', 'fine')], { exit_on_error: false });
  const parent = await makeFlow('P', [
    node('start', 'manual', { json: '{"a":1}' }),
    node('sub', 'subflow', { flow_id: child.id }),
  ], [edge('start', 'main', 'sub')]);
  const { result, execution } = await run(parent);
  assert.equal(result.status, 'success', result.error);
  assert.equal(last(execution, 'sub/boom').status, 'error');
  assert.deepEqual(last(execution, 'sub').output, { a: 1, still: 'here' });
});

test('a subflow runs its latest snapshot, not later edits', async () => {
  const child = await makeFlow('Versioned', [
    node('in', 'subflow_trigger'),
    node('v', 'set', { assignments: 'version = 1' }),
  ], [edge('in', 'main', 'v')]);
  const snapshot = await createSnapshot(child, { label: 'v1' });
  await child.update({ graph: cleanGraph({
    nodes: [node('in', 'subflow_trigger'), node('v', 'set', { assignments: 'version = 2' })],
    edges: [edge('in', 'main', 'v')],
  }) });
  const parent = await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow', { flow_id: child.id })], [edge('start', 'main', 'sub')]);
  const { execution } = await run(parent);
  assert.equal(last(execution, 'sub').output.version, 1);
  assert.equal(last(execution, 'sub').snapshot_id, snapshot.id);
});

test('a subflow inside a loop runs once per item with a fresh context', async () => {
  const child = await makeFlow('Double', [
    node('in', 'subflow_trigger'),
    node('double', 'set', { assignments: 'twice = {{value}}{{value}}', mode: 'replace' }),
  ], [edge('in', 'main', 'double')]);
  const parent = await makeFlow('P', [
    node('start', 'manual', { json: '{"items":[1,2,3]}' }),
    node('each', 'loop', { path: 'items' }),
    node('sub', 'subflow', { flow_id: child.id, input: '{ "value": {{$item}} }' }),
    node('count', 'transform', { op: 'pluck', field: 'twice' }),
  ], [edge('start', 'main', 'each'), edge('each', 'each', 'sub'), edge('each', 'done', 'count')]);
  const { result, execution } = await run(parent);
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(last(execution, 'count').output, ['11', '22', '33']);
  assert.equal(execution.node_runs.sub.length, 3);
});

test('control nodes inside a subflow are recorded under prefixed ids', async () => {
  const child = await makeFlow('Branchy', [
    node('in', 'subflow_trigger'),
    node('big?', 'if', { path: 'n', op: '>', value: '5' }),
    node('yes', 'set', { assignments: 'big = true' }),
  ], [edge('in', 'main', 'big?'), edge('big?', 'true', 'yes')]);
  const parent = await makeFlow('P', [node('start', 'manual', { json: '{"n":9}' }), node('sub', 'subflow', { flow_id: child.id })], [edge('start', 'main', 'sub')]);
  const { execution } = await run(parent);
  assert.equal(last(execution, 'sub/big?').branch, 'true');
  assert.equal(last(execution, 'sub').output.big, true);
});

test('subflows nest, and the tree shows the nested Workflow', async () => {
  const inner = await makeFlow('Inner', [node('in', 'subflow_trigger'), node('mark', 'set', { assignments: 'inner = yes' })], [edge('in', 'main', 'mark')]);
  const middle = await makeFlow('Middle', [node('in', 'subflow_trigger'), node('deeper', 'subflow', { flow_id: inner.id })], [edge('in', 'main', 'deeper')]);
  const parent = await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow', { flow_id: middle.id })], [edge('start', 'main', 'sub')]);
  const { result, execution } = await run(parent);
  assert.equal(result.status, 'success', result.error);
  assert.equal(last(execution, 'sub').output.inner, 'yes');
  assert.ok(last(execution, 'sub/deeper/mark'));
  assert.equal(recordNames(execution.graph).get('sub/deeper/mark'), 'sub › deeper › mark');

  const { tree } = await preview(parent, parent.graph);
  const text = JSON.stringify(tree);
  assert.ok(text.includes('"workflow":"Middle"') && text.includes('"workflow":"Inner"'), 'both child Workflows are in the tree');
});

test('missing flows, missing Subflow Triggers and cycles are compile errors on the node', async () => {
  const expectError = async (flow, pattern) => {
    await assert.rejects(runFlow({ flow }), (error) => error instanceof GraphError && error.node_id === 'sub' && pattern.test(error.message));
  };
  const noEntry = await makeFlow('No entry', [node('m', 'manual')], []);
  await expectError(await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow', { flow_id: noEntry.id })], [edge('start', 'main', 'sub')]), /needs a Subflow Trigger/);
  await expectError(await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow', { flow_id: 'nope' })], [edge('start', 'main', 'sub')]), /no flow with the id/);
  await expectError(await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow')], [edge('start', 'main', 'sub')]), /choose the flow/);

  const self = await makeFlow('Self', [node('in', 'subflow_trigger'), node('sub', 'subflow')], [edge('in', 'main', 'sub')]);
  await self.update({ graph: cleanGraph({ nodes: [node('in', 'subflow_trigger'), node('sub', 'subflow', { flow_id: self.id })], edges: [edge('in', 'main', 'sub')] }) });
  await expectError(self, /cycle/);

  const a = await makeFlow('A', [node('in', 'subflow_trigger')], []);
  const b = await makeFlow('B', [node('in', 'subflow_trigger'), node('sub', 'subflow', { flow_id: a.id })], [edge('in', 'main', 'sub')]);
  await a.update({ graph: cleanGraph({ nodes: [node('in', 'subflow_trigger'), node('sub', 'subflow', { flow_id: b.id })], edges: [edge('in', 'main', 'sub')] }) });
  await expectError(a, /in "B".*cycle/);
});

test('a Subflow after a failed node is skipped', async () => {
  const child = await makeFlow('C', [node('in', 'subflow_trigger'), node('x', 'set', { assignments: 'x = 1' })], [edge('in', 'main', 'x')]);
  const parent = await makeFlow('P', [
    node('start', 'manual'),
    node('boom', 'chaos', { fail_pct: 100, latency_ms: 0 }),
    node('sub', 'subflow', { flow_id: child.id }),
  ], [edge('start', 'main', 'boom'), edge('boom', 'main', 'sub')], { exit_on_error: false });
  const { execution } = await run(parent);
  assert.equal(last(execution, 'sub').status, 'skipped');
  assert.equal(execution.node_runs['sub/in'], undefined, 'the child never ran');
});

test('Stop reaches a Wait inside a subflow', async () => {
  const child = await makeFlow('Slow', [node('in', 'subflow_trigger'), node('pause', 'wait', { ms: 60000 })], [edge('in', 'main', 'pause')]);
  const parent = await makeFlow('P', [node('start', 'manual'), node('sub', 'subflow', { flow_id: child.id })], [edge('start', 'main', 'sub')]);
  const { execution_id, done } = await runFlow({ flow: parent });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stopRun(execution_id), true);
  const result = await done;
  assert.equal(result.status, 'stopped');
});

test('run on its own, a Subflow Trigger outputs its test input', async () => {
  const child = await makeFlow('Alone', [node('in', 'subflow_trigger', { sample: '{"test":true}' }), node('x', 'set', { assignments: 'y = 2' })], [edge('in', 'main', 'x')]);
  const { result, execution } = await run(child);
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(last(execution, 'x').output, { test: true, y: 2 });
});

test('node_run messages for child nodes carry their name', async () => {
  const child = await makeFlow('Named child', [
    node('in', 'subflow_trigger'),
    node('add', 'set', { assignments: 'x = 1' }),
  ], [edge('in', 'main', 'add')]);
  const parent = await makeFlow('Named parent', [
    node('start', 'manual'),
    node('sub', 'subflow', { flow_id: child.id }),
  ], [edge('start', 'main', 'sub')]);
  const messages = [];
  const listen = (m) => { if (m.type === 'node_run') messages.push(m); };
  bus.on(`flow:${parent.id}`, listen);
  try {
    await run(parent);
  } finally {
    bus.off(`flow:${parent.id}`, listen);
  }
  assert.equal(messages.find((m) => m.node_id === 'sub/add')?.name, 'sub › add');
  assert.equal(messages.find((m) => m.node_id === 'sub')?.name, undefined, 'canvas nodes need no name');
});

test('subflowTargets() says which flows a Subflow node can call', async () => {
  const saved = await makeFlow('Target saved', [node('in', 'subflow_trigger', { description: 'a customer', sample: '{"email":"a@b.c"}' })], []);
  await createSnapshot(saved, { label: 'v1' });
  const unsaved = await makeFlow('Target unsaved', [node('start', 'manual')], []);
  await createSnapshot(unsaved, { label: 'v1' });
  await unsaved.update({ graph: cleanGraph({ nodes: [node('in', 'subflow_trigger')], edges: [] }) });
  const plain = await makeFlow('Target plain', [node('start', 'manual')], []);
  await createSnapshot(plain, { label: 'v1' });

  const targets = Object.fromEntries((await subflowTargets()).map((t) => [t.id, t]));
  assert.deepEqual(
    { ...targets[saved.id] },
    {
      id: saved.id, name: 'Target saved', callable: true, draft_callable: true, changed_since: false,
      input: { description: 'a customer', example: '{"email":"a@b.c"}' },
    },
  );
  assert.equal(targets[unsaved.id].input, null, 'only callable flows describe their input');
  assert.equal(targets[unsaved.id].callable, false, 'the saved version has no Subflow Trigger');
  assert.equal(targets[unsaved.id].draft_callable, true);
  assert.equal(targets[unsaved.id].changed_since, true);
  assert.equal(targets[plain.id].callable, false);
  assert.equal(targets[plain.id].draft_callable, false);
});
