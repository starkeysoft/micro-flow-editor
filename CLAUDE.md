# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Micro-Flow Editor (`@ronaldroe/micro-flow-editor` on npm) is a visual, n8n-style drag-and-drop builder for [`@ronaldroe/micro-flow`](https://www.npmjs.com/package/@ronaldroe/micro-flow) logic flows. A Vue 3 + Vue Flow SPA edits graphs. An Express 5 server compiles graphs into real micro-flow `Workflow` trees, runs them (manual, schedule and webhook triggers), streams progress over SSE, stores flows and executions through Sequelize, offers an optional sign-in (off by default), and serves an MCP endpoint (`/mcp`) for AI agents. A standalone runtime runs exported flows in other apps. The library itself lives in `/mnt/storage1/projects/micro-flow`; read its `CLAUDE.md` when behaviour depends on micro-flow internals.

> **Terminology:** say "logic flow" (or "flow") for what users build. Reserve "workflow" / `Workflow` for the micro-flow class.

Built on `@ronaldroe/micro-flow` **4.x** (currently `^4.2.0`). Requires **Node.js 24+** (micro-flow 4 requires it too): micro-flow's events need a global `CustomEvent`, and `sqlite3` 6 needs Node 20+ and glibc 2.38 (hence the `node:24-trixie-slim` image).

## Commands

```bash
npm install
npm run build        # vite build: client/ -> dist/
npm start            # node server/index.js on PORT (default 8090)
npm run dev          # nodemon: API server, restarts on server/ and shared/ changes
npm run dev:client   # Vite dev server on :5173, proxies /api and /webhook to :PORT
npm test             # node --test test/*.test.js
node bin/micro-flow-editor.js user <list|add|passwd|remove|token> [name]   # sign-in accounts, API tokens
docker compose up -d --build                     # SQLite in a volume, http://localhost:8090
docker compose --profile postgres up -d --build  # + PostgreSQL (set DATABASE_URL)
docker compose --profile mysql up -d --build     # + MySQL (set DATABASE_URL)
docker compose --profile redis up -d --build     # + Redis for the autosave cache (set REDIS_URL)
```

Run one test file: `node --test test/engine.test.js`. Settings come from the environment (see `.env.example` and `server/config.js`). `npm start` doesn't load `.env` by itself.

## Architecture

```
shared/        no-import ESM used by BOTH client and server
  nodes.js     NODE_TYPES catalogue (fields, ports, defaults, kind, micro class), getPath/resolve
               (expressions), OPERATORS, withDefaults()
  templates.js starter flows
server/
  config.js    env -> config (read once at import time)
  db.js        Sequelize models Flow + Snapshot + Execution + ArchivedFlow (JSON stored as
               TEXT/LONGTEXT), Setting
               (getSetting/putSetting), User, Session, ApiToken; initDatabase()
  drafts.js    autosave write-behind cache (MemoryStore, or RedisStore with REDIS_URL) + flush worker
               (startDraftWorker/stopDraftWorker, saveDraft, flush, flushAll, discard); snapshots
               (createSnapshot + pruning, latestSnapshot, hasUnsnapshottedChanges, liveVersion)
  auth.js      optional sign-in: isAuthEnabled/isAuthLocked, scrypt passwords, DB sessions (SHA-256 of
               the mfe_session cookie token), requireAuth middleware, /api/auth/* router,
               bootstrapAdmin() (bad ADMIN_* values only warn), startSessionCleanup(), login/enable
               rate limit, normalizeUsername() (usernames stored lowercase), API tokens
               (createApiToken, Bearer mfe_… in requireAuth, /api/auth/tokens)
  users-cli.js `micro-flow-editor user list|add|passwd|remove|token` (runUsersCli)
  server.js    start(): DB, auth setting + admin bootstrap, startDraftWorker(), markInterrupted(),
               registerAll(), Express app
               (parseTrustProxy(), webhooks, /api auth router, requireAuth, API, /mcp), static dist/;
               close() flushes drafts (stopDraftWorker) before sequelize.close()
  index.js     entry for npm start / CLI / Docker (signal handling)
  api/         flows.js (REST + cleanGraph, draft, snapshot and archive routes; exports load(),
               full(), createFlow(), updateFlow(), archiveFlow() for mcp.js), stream.js (SSE),
               webhooks.js (/webhook/*, runs liveVersion()),
               mcp.js (/mcp: stateless Streamable HTTP MCP server, one McpServer per POST)
  engine/
    compile.js   validate() + compileGraph(): graph -> nested micro-flow Workflows; DelayStep subclass;
                 the subflow case (compiles the other flow with childContext() and prefixed node ids)
    subflows.js  resolveSubflows(graph, loadFlow): loads Subflow nodes' flows (recursively) before the
                 synchronous compile; no DB imports (runner.js passes loadLiveFlow)
    actions.js   ACTIONS[type](input, config, ctx, step): what trigger/action nodes do; SSRF guard
    context.js   per-run ctx shared by actions and compiled steps; executeRoot(), stopContext(),
                 childContext()/resetContext() for subflows
    observe.js   micro-flow events -> per-node records (control nodes, loop failures, retries, skips,
                 breaks); used by runner.js AND runtime/index.js
    runner.js    server runs: Execution rows, bus -> SSE, concurrency slots, pruning
    triggers.js  schedules (setInterval / node-schedule cron) and the webhook registry; registerLive()/
                 registerAll() register from the latest snapshot, schedule ticks run liveVersion()
runtime/index.js  compileFlow()/runFlow() for other apps (no server, no DB)
lib/index.js      package root: startServer() + runtime re-exports
bin/              CLI (flags -> env vars, then imports server/index.js)
client/src/       Vue 3 SPA (vue-router: / FlowsView, /flows/:id EditorView, /login LoginView;
                  main.js has the sign-in route guard)
  components/     FlowNode, FlowEdge, NodePalette, NodeInspector, ExecutionDrawer, StatusPanel,
                  SettingsModal (sign-in switch, account, users), …
  lib/            api.js (REST wrappers; a 401 with auth_required -> login), session.js (reactive
                  session state from /api/auth/session), graph.js (graph <-> Vue Flow), history.js
                  (undo), format.js
```

Key ideas:

- **Graph format:** `{ nodes: [{ id, type, name, x, y, config, settings }], edges: [{ id, from, port, to }], viewport? }`. Node names are unique (expressions use `$node["Name"]`). `cleanGraph()` in `server/api/flows.js` sanitises every graph that comes in.
- **Compilation** (`docs/compilation.md`): each node becomes one step. A single successor is appended to the same `Workflow`; fan-out wraps each branch in a `Step` whose callable is a nested `Workflow`. If/Switch/loops get nested branch `Workflow`s. A loop node is one group `Step` (kind `group`) whose callable is `<name> › loop` = `[· start, LoopStep, · done]`, so Skip Next If / Filter treat it as one node; the body `Workflow` has hidden `· item` / `· collect` steps. A node reachable by several paths compiles once per path. Every compiled `Workflow` gets `keepOneSession()` so event payloads don't grow per pass.
- **Data flow:** action steps keep their node's output in `ctx.out` keyed by step id and return only a tiny summary, because every micro-flow event payload embeds step results. Never return large data from a step callable.
- **Events:** micro-flow's `Workflow.events` are process-wide. `observe.js` installs one set of listeners and routes events to runs through `watched` (step id -> observation). Control nodes (If/Switch/Filter/Skip/Wait, its `CONTROL` set) and loop failures are recorded from those events; action nodes record themselves via `ctx.record`. Both the server and the runtime call `observe()`, so their `node_runs` match. `ctx.iteration_failed` is set only on a final failure (no retries left).
- **Shared catalogue:** the client imports `shared/` through the Vite alias `@shared`; the server imports it relatively. Keep `shared/` free of imports and Node/browser-only APIs.
- **Subflows** (docs/compilation.md#subflows): a `subflow` node (kind `subflow`) runs another flow's latest snapshot as a group `Step` → `[· start, Step(callable = its compiled root Workflow), · done]`. `runFlow()`/`preview()` (now async) call `resolveSubflows()` first, then `compileGraph(..., { subflows, flow_stack })`. The child compiles with a `childContext()` (own out/by_name/$trigger/$item; shared abort, stop, sinks) and `id_prefix` `<subflow node id>/`; `track()` stores prefixed `node_id`s and every compile shares one set of maps (`shared`), so `observe()` needs no special casing beyond `entry.onFailed`. The child starts at its single `subflow_trigger` (`ctx.subflow_call.input`). Records land in the parent's `node_runs` under prefixed keys; `Execution.graph.subflows` keeps the versions that ran; `recordNames()` in `shared/nodes.js` names them. Editor: field kind `flow` (picker from `GET /api/flows/callable` = `subflowTargets()`), `summary(config, flow_names)` via the `flowNames` provide in `EditorView`, and the inspector's **Inside the subflow** trace from the prefixed `nodeRuns` (named by `node_run` messages' `name` or `recordNames(execution.graph)`). Portability: `exportFile()` in `api/flows.js` adds `subflows` (resolved with `loadLiveFlow`); `importFlow()` recreates them with new ids (rewriting `flow_id`s) and an `Imported` snapshot; the runtime uses `resolveSubflowsSync()` with `options.flows` or the export's `subflows`. `assertNoCallers()`/`findCallers()` guard archive and delete (409 with `callers` unless `?force=1`).
- The server sets micro-flow's `State.set('log_suppress', true)`; the runtime deliberately doesn't (process-wide flag).
- **Autosave** (`server/drafts.js`, docs/server.md#autosave): the editor sends its whole document to `PUT`/`POST /api/flows/:id/draft` ~400 ms after each change; that writes only the cache. A `setInterval` worker (`FLUSH_INTERVAL_MS`) flushes dirty drafts as an `UPDATE` of the flow row (never a new row), then `settle()`s with compare-and-delete on the draft's unique `version` (a Lua script in Redis) so a write that arrived during the flush stays dirty. `flush(id)` is coalesced per flow (`in_flight`). **Reads flush first:** `load()` in `api/flows.js` flushes the flow, `GET /api/flows` calls `flushAll()`; `close()` flushes everything before the DB closes. Any new route that reads a flow row must go through `load()` or call `flush()`. The `redis` package is an optionalDependency, dynamically imported only when `REDIS_URL` is set.
- **Snapshots and what goes live:** the `flows` row is the autosaved working copy; Save (`POST /api/flows/:id/snapshots`) copies it into `snapshots`. Active flows' webhooks and schedules use `liveVersion(flow)` = the latest snapshot (or the row when there is none), never the draft, so half-finished edits never go live. Manual runs still use the graph the editor sends. Re-register triggers (`applyTriggers` -> `registerLive`) whenever the latest snapshot can change: snapshot create/delete, activation (`PUT {active:true}` makes an `Activated` snapshot if `hasUnsnapshottedChanges`), and `PUT` with a `graph` (discards the draft, makes a `Saved through the API` snapshot).
- **Archiving** (`POST /api/flows/:id/archive`, `/api/archive/*` in `api/flows.js`, docs/api.md#archive): archive goes through `load()` (flush), `unregister()`s triggers, `stopFlowRuns()`, saves an `Archived` snapshot if there is none or `hasUnsnapshottedChanges`, then in one transaction copies the latest snapshot into `archived_flows` (row id = flow id) and deletes the flow's executions, all its snapshots and the flow row; then `discard()`s the draft. Unarchive (409 if the id is taken) recreates the flow with the same id, `active: false`, plus that snapshot (same id/label/created_by) in one transaction, and restores both `createdAt`s with `queryInterface.bulkUpdate(..., model.getAttributes())` (whole seconds on MySQL). The editor shows an "is archived" message for an archived flow's URL.
- **MCP** (`server/api/mcp.js`, docs/mcp.md): mounted in `server.js` after `/api` as `express.json` + `requireAuth` + the router, unless `MCP_ENABLED=false`. Tools reuse the helpers exported by `api/flows.js` (never re-implement flow writes there), so autosave/snapshot rules hold: `update_flow` = `updateFlow()` with label `Saved through MCP`. `updateFlow()` emits `flow_changed` (`content`, `source`) on the flow's bus channel; `EditorView` reloads on it when it has no unsent edits. `/mcp` checks `Origin` even with sign-in off (DNS rebinding). A new tool needs a test in `test/mcp.test.js` and a row in docs/mcp.md.
- **Sign-in** (`server/auth.js`, docs/server.md#sign-in): `isAuthEnabled()` is `config.auth_enabled_env` (from `AUTH_ENABLED`; `null` when unset) if set, otherwise the `auth_enabled` row of the `settings` table (default off), loaded at startup and changed by `/api/auth/enable|disable`. `isAuthLocked()` is true when `AUTH_ENABLED` is set. In `server.js` the auth router is mounted on `/api` before `requireAuth`, so `/api/auth/*` stays reachable and every other `/api` route (including `/api/meta` and the SSE stream) needs a session while sign-in is on. `/webhook/*` is mounted before both and is always public. The cross-site check compares `Origin` with `req.host` (follows `X-Forwarded-Host` when `TRUST_PROXY` is set). The Docker HEALTHCHECK probes the public `/api/auth/session`, not `/api/meta`. When sign-in is off, `requireAuth` is a no-op. With it on, `Authorization: Bearer mfe_…` (an `api_tokens` row, SHA-256 stored) is checked instead of the cookie and skips the Origin check; token management routes need a cookie session. No roles: every user can do everything.

## Conventions

- Strict ES Modules (`"type": "module"`), no CommonJS. Express 5.
- **snake_case** for server-side data and properties, as in micro-flow (`node_runs`, `exit_on_error`, `max_loop_iterations`, option names of `startServer()` / `compileFlow()`). camelCase for function names.
- Client: Vue 3 SFCs with `<script setup>`; shared styles in `client/src/styles/base.css`. Keep the phone layout working (≤760px: bottom sheets, FAB, `.wide-only` hidden).
- Use micro-flow's own classes and options rather than re-implementing behaviour in the compiler. Comment any workaround (like the `DelayStep` subclass) with why it exists.
- No code nodes and no `eval`: expressions are paths only.
- Keep `.env.example`, `server/config.js`, `lib/index.js` (`ENV` map and JSDoc), `bin/micro-flow-editor.js` (only for settings that get a flag, like `--auth`) and `docker-compose.yml` in step when adding a setting, plus the settings tables in `README.md` and `docs/server.md`.

## Adding a Node Type

1. Add an entry to `NODE_TYPES` in `shared/nodes.js`: `title`, `group` (one of `GROUPS`), `icon`, `color`, `kind`, `micro` (class shown in the UI), `outputs` (array or function of config), optional `inputs: false`, `blurb`, `defaults`, `fields` (`text | textarea | json | number | select | operator | cases | checkbox | flow`, optional `show(config)`), `summary(config, flow_names)`, optional `portLabel`.
2. Behaviour:
   - `kind: 'action'` (or `'trigger'`): add `ACTIONS[type](input, config, ctx, step)` in `server/engine/actions.js`. It returns the node's output; throw to fail. Use `resolve`/`resolveText` for templated fields and `ctx.sleep`/`ctx.abort.signal` for anything slow, so Stop works.
   - A new `kind`: add a `case` in `chain()` in `server/engine/compile.js`, `track()` its step with `{ node_id, kind, inputFn }`, add it to `describeTree()` if needed, and, if it should be recorded from events, to the `CONTROL` set in `server/engine/observe.js`.
3. Add a test in `test/` (engine and/or runtime).
4. Document it in `docs/nodes.md` (and the README's node → class table, `docs/compilation.md` for a new kind, `docs/data-model.md` type list).

## Testing

`node:test` + `node:assert/strict`, flat `test/*.test.js`. `test/engine.test.js` runs graphs through the real compiler and runner against in-memory SQLite (`DATABASE_URL=sqlite::memory:` set before importing server modules). `test/runtime.test.js` covers the standalone runtime and checks that every template compiles. `test/server.test.js` covers `startServer()`. Sign-in: `test/auth.test.js` (editor toggle, users, passwords, rate limit), `test/auth-env.test.js` (`AUTH_ENABLED=true`) and `test/auth-cli.test.js` (the `user` CLI and `ADMIN_USERNAME`), each in its own process because config is read once at import; `test/auth-helpers.js` is a cookie-keeping fetch client, not a test file. MCP: `test/mcp.test.js` (official SDK client over HTTP: every tool, `flow_changed`, webhooks after `set_flow_active`, Origin/GET refusals, API tokens with sign-in on). Archive: `test/archive.test.js` (archive keeps only the latest snapshot, pre-archive `Archived` snapshot, unarchive with the same id and createdAt, permanent delete). Autosave/snapshots: `test/drafts.test.js` (worker updates the same row, reads flush, webhooks run the snapshot not the draft, activation snapshot, pruning, export, deletion with the flow, flush on `SIGTERM`); `test/drafts-redis.test.js` runs only when `TEST_REDIS_URL` points at a Redis server (skipped otherwise). Tests that call external APIs are not allowed; use `manual`, `set`, `transform`, `chaos` (with `fail_pct` 0 or 100) etc.

## Documentation

Every change must update the docs that describe it: `README.md`, the relevant pages in `docs/` (index, editor, nodes, expressions, triggers, compilation, runtime, server, api, mcp, data-model, examples), `CHANGELOG.md`, and this file when architecture or commands change. Docs must match the code exactly; if code and docs disagree, fix whichever is wrong in the same change.

## Commits

Commit messages must not mention Claude, AI or any assistant. No Co-Authored-By trailer, no 'Generated with' line.

The git remote is https://github.com/starkeysoft/micro-flow-editor (branch `main`). The package is published to npm as `@ronaldroe/micro-flow-editor`; `prepublishOnly` builds the client and runs the tests.
