// Loads the flows a graph's Subflow nodes run, before compiling.
//
// compileGraph() is synchronous, so every flow it may need is fetched first:
// this walks Subflow nodes recursively (each flow once) and returns
// Map(flow_id → { id, name, graph, options, snapshot_id }). Missing flows are
// left out; compileGraph() reports them, and cycles, on the Subflow node.
// It has no database imports, so the runtime can use it with its own loader.

// More than this many distinct flows behind one run is surely a mistake.
export const MAX_SUBFLOWS = 100;

const subflowIds = (graph) => (graph?.nodes ?? [])
  .filter((n) => n.type === 'subflow')
  .map((n) => String(n.config?.flow_id ?? '').trim())
  .filter(Boolean);

/**
 * @param {object} graph - The graph about to be compiled.
 * @param {(flow_id: string) => Promise<object|null>|object|null} loadFlow - Returns
 *   { id, name, graph, options, snapshot_id } for a flow, or null if there is none.
 * @returns {Promise<Map<string, object>>}
 */
export async function resolveSubflows(graph, loadFlow) {
  const walk = walker(graph);
  for (let id = walk.next(); id !== null; id = walk.next()) walk.found(id, await loadFlow(id));
  return walk.result;
}

/**
 * The same with a synchronous loader, for the runtime, whose compileFlow()
 * is synchronous (it's a published API) and gets its flows from a map.
 */
export function resolveSubflowsSync(graph, loadFlow) {
  const walk = walker(graph);
  for (let id = walk.next(); id !== null; id = walk.next()) walk.found(id, loadFlow(id));
  return walk.result;
}

// Breadth-first over Subflow nodes; each flow is asked for once.
function walker(graph) {
  const result = new Map();
  const missing = new Set();
  const queue = subflowIds(graph);
  return {
    result,
    next() {
      while (queue.length) {
        const id = queue.shift();
        if (result.has(id) || missing.has(id)) continue;
        if (result.size >= MAX_SUBFLOWS) throw new Error(`a run may use at most ${MAX_SUBFLOWS} different subflows`);
        return id;
      }
      return null;
    },
    found(id, flow) {
      if (!flow) { missing.add(id); return; }
      result.set(id, flow);
      queue.push(...subflowIds(flow.graph));
    },
  };
}

/** Flow ids a graph's Subflow nodes call. */
export { subflowIds };
