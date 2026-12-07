// Subflows outside one server: exports carry the flows Subflow nodes run,
// imports recreate them with new ids, the runtime runs them, and archiving or
// deleting a flow other flows call needs force.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../lib/index.js';
import { runFlow as runtimeRun, compileFlow } from '../runtime/index.js';
import { client } from './auth-helpers.js';

let editor;
let api;

before(async () => {
  editor = await startServer({ port: 0, database_url: 'sqlite::memory:' });
  api = client(`http://127.0.0.1:${editor.server.address().port}`);
});
after(() => editor.close());

const { Flow, Snapshot } = await import('../server/db.js');

const node = (id, type, config = {}) => ({ id, type, name: id, x: 0, y: 0, config, settings: {} });
const edge = (from, to) => ({ id: `${from}>${to}`, from, port: 'main', to });

async function saved(name, nodes, edges) {
  const { data: flow } = await api.post('/api/flows', { name, graph: { nodes, edges } });
  await api.post(`/api/flows/${flow.id}/snapshots`, { label: 'v1' });
  return flow;
}

// parent → middle → leaf, each adding a field.
async function chain() {
  const leaf = await saved('Leaf', [node('in', 'subflow_trigger'), node('set', 'set', { assignments: 'leaf = yes' })], [edge('in', 'set')]);
  const middle = await saved('Middle', [
    node('in', 'subflow_trigger'),
    node('deeper', 'subflow', { flow_id: leaf.id }),
  ], [edge('in', 'deeper')]);
  const parent = await saved('Parent', [
    node('start', 'manual', { json: '{"n":1}' }),
    node('sub', 'subflow', { flow_id: middle.id }),
  ], [edge('start', 'sub')]);
  return { leaf, middle, parent };
}

test('an export holds every flow its Subflow nodes run, at their latest snapshots', async () => {
  const { leaf, middle, parent } = await chain();
  // An unsaved edit to the leaf isn't what callers run, so it isn't exported.
  await api.post(`/api/flows/${leaf.id}/draft`, {
    name: 'Leaf', graph: { nodes: [node('in', 'subflow_trigger')], edges: [] }, options: { exit_on_error: true },
  });
  const { status, data } = await api.get(`/api/flows/${parent.id}/export`);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(data.subflows).sort(), [leaf.id, middle.id].sort());
  assert.equal(data.subflows[leaf.id].name, 'Leaf');
  assert.equal(data.subflows[leaf.id].graph.nodes.length, 2, 'the snapshot, not the draft');

  const plain = await saved('Plain', [node('start', 'manual')], []);
  assert.equal((await api.get(`/api/flows/${plain.id}/export`)).data.subflows, undefined);
  const { data: snaps } = await api.get(`/api/flows/${parent.id}/snapshots`);
  assert.ok((await api.get(`/api/snapshots/${snaps[0].id}/export`)).data.subflows[middle.id], 'snapshot exports too');
});

test('importing creates the subflows as new flows and points the Subflow nodes at them', async () => {
  const { leaf, middle, parent } = await chain();
  const { data: file } = await api.get(`/api/flows/${parent.id}/export`);

  const { status, data: imported } = await api.post('/api/flows/import', file);
  assert.equal(status, 201);
  assert.equal(imported.imported_subflows.length, 2);
  const new_ids = imported.imported_subflows.map((f) => f.id);
  assert.ok(!new_ids.includes(leaf.id) && !new_ids.includes(middle.id), 'new ids');
  const sub = imported.graph.nodes.find((n) => n.id === 'sub');
  assert.ok(new_ids.includes(sub.config.flow_id), 'the parent calls the new copy of Middle');
  const new_middle = await Flow.findByPk(sub.config.flow_id);
  assert.ok(new_ids.includes(new_middle.graph.nodes.find((n) => n.id === 'deeper').config.flow_id), 'Middle calls the new Leaf');
  assert.equal(await Snapshot.count({ where: { flow_id: new_middle.id, label: 'Imported' } }), 1);

  const run = await api.post(`/api/flows/${imported.id}/run`, {});
  assert.equal(run.status, 202);
  await new Promise((r) => setTimeout(r, 300));
  const { data: execution } = await api.get(`/api/executions/${run.data.execution_id}`);
  assert.equal(execution.status, 'success', execution.error);
  assert.equal(execution.node_runs.sub.at(-1).output.leaf, 'yes');

  const { data: kept } = await api.post('/api/flows/import', { ...file, import_subflows: false });
  assert.equal(kept.imported_subflows.length, 0);
  assert.equal(kept.graph.nodes.find((n) => n.id === 'sub').config.flow_id, middle.id, 'ids kept');
});

test('the runtime runs an export\'s subflows, or flows passed in', async () => {
  const { middle, parent } = await chain();
  const { data: file } = await api.get(`/api/flows/${parent.id}/export`);
  const seen = [];
  const result = await runtimeRun(file, { onNodeRun: (n, entry) => seen.push([n?.name, entry.status]) });
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(result.output, { n: 1, leaf: 'yes' });
  assert.ok(result.node_runs['sub/deeper/set'], 'nested records are prefixed');
  assert.ok(seen.some(([name]) => name === 'set'), 'onNodeRun gets the child node');

  // options.flows replaces the export's own map (here: a Map without Leaf).
  const { subflows, ...bare } = file;
  assert.throws(() => compileFlow(bare), /there is no flow with the id/);
  const partial = new Map([[middle.id, subflows[middle.id]]]);
  assert.throws(() => compileFlow(bare, { flows: partial }), /Leaf|no flow with the id/);
  const all = await runtimeRun(bare, { flows: (id) => subflows[id] ?? null });
  assert.equal(all.status, 'success', all.error);
});

test('archiving or deleting a flow other flows run needs force', async () => {
  const { leaf, middle, parent } = await chain();
  const r = await api.post(`/api/flows/${middle.id}/archive`);
  assert.equal(r.status, 409);
  assert.deepEqual(r.data.callers, [{ id: parent.id, name: 'Parent' }]);
  assert.match(r.data.error, /Parent/);
  assert.equal((await api.del(`/api/flows/${leaf.id}`)).status, 409);

  assert.equal((await api.post(`/api/flows/${middle.id}/archive?force=1`)).status, 200);
  // Middle is gone, so nothing calls Leaf any more.
  assert.equal((await api.del(`/api/flows/${leaf.id}`)).status, 204);
  assert.equal((await api.del(`/api/flows/${parent.id}`)).status, 204, 'nobody calls the parent');
});
