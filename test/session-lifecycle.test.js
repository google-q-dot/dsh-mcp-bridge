import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createStateStore } from '../src/state-store.js'
import { createSessionLifecycle } from '../src/session-lifecycle.js'
import { createMockContext, quietLogger } from './helpers.js'

let root
before(() => { root = mkdtempSync(join(tmpdir(), 'dsh-life-')) })
after(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
function build({ services = {}, config = {}, now = () => 10_000 } = {}) {
  counter += 1
  const logger = quietLogger()
  const statePath = join(root, `state-${counter}.json`)
  const stateStore = createStateStore({ path: statePath, logger })
  const archived = []
  const registry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    unarchiveSession: async () => {},
    unpinSession: async () => {},
    list: () => [],
    ...services.workspaceRegistry,
  }
  const persistence = {
    stat: async (sessionId) => (sessionId.startsWith('missing') ? undefined : { header: { id: sessionId }, location: { kind: 'jsonl', path: '/tmp/x' } }),
    list: async () => [],
    ...services.sessionPersistence,
  }
  const controller = {
    list: async () => ({ items: [] }),
    state: async () => ({ active: false, running: false, queue: [], pendingInput: [] }),
    ...services.sessionController,
  }
  const agents = { get: () => undefined, ...services.agents }
  const gate = { hasPending: () => false, reloadState: () => {}, ...services.gate }
  const ctx = createMockContext({
    services: {
      ...services,
      workspaceRegistry: { ...registry, ...services.workspaceRegistry },
      sessionPersistence: { ...persistence, ...services.sessionPersistence },
      sessionController: { ...controller, ...services.sessionController },
      agents: { ...agents, ...services.agents },
    },
    logger,
  })
  const cfg = normalizeConfig({ ephemeralIdleArchiveMs: 1_000, ephemeralSweepIntervalMs: 0, maxEphemeralSessions: 10, ...config }).config
  const lifecycle = createSessionLifecycle({ ctx, config: cfg, gate, stateStore, logger, now })
  return { lifecycle, stateStore, registry, persistence, controller, agents, gate, cfg, logger, archived, statePath }
}

function track(store, sessionId, values = {}) {
  store.updateSync((state) => {
    state.tracked[sessionId] = { ephemeral: true, idleArchiveMs: 100, lastActivityAt: 0, createdAt: 0, ...values }
    return state
  })
}

test('gc removes only exact persistence misses, never sessions absent from a top slice', async () => {
  const { lifecycle, stateStore, controller } = build()
  // The controller sees only the newest session; old is still stored.
  controller.list = async () => ({ items: [{ sessionId: 'recent' }] })
  stateStore.updateSync((state) => {
    state.modes.old = 'mcp'
    state.modes.missingMode = 'ui'
    state.reuseKeys.oldKey = 'old'
    state.reuseKeys.missingKey = 'missingKey'
    state.tracked.old = { ephemeral: true, idleArchiveMs: 1, lastActivityAt: 1 }
    state.tracked.missingTracked = { ephemeral: true, idleArchiveMs: 1, lastActivityAt: 2 }
    return state
  })
  const result = await lifecycle.gc()
  const state = stateStore.read()
  assert.equal(state.modes.old, 'mcp')
  assert.equal(state.reuseKeys.oldKey, 'old')
  assert.equal(state.tracked.old.ephemeral, true)
  assert.equal(state.modes.missingMode, undefined)
  assert.equal(state.reuseKeys.missingKey, undefined)
  assert.equal(state.tracked.missingTracked, undefined)
  assert.deepEqual(result.removed, { modes: 1, reuseKeys: 1, tracked: 1 })
})

test('gc keeps entries when persistence is unavailable (unknown, not missing)', async () => {
  const { lifecycle, stateStore } = build({
    services: {
      sessionPersistence: { stat: async () => { throw new Error('storage offline') } },
    },
  })
  stateStore.updateSync((state) => {
    state.modes.s1 = 'mcp'
    state.reuseKeys.k1 = 's1'
    return state
  })
  const result = await lifecycle.gc()
  assert.equal(result.removed.modes, 0)
  assert.equal(stateStore.read().modes.s1, 'mcp')
  assert.equal(stateStore.read().reuseKeys.k1, 's1')
  assert.equal(result.unknown, 1)
})

test('sweeper archives an idle cold ephemeral session and forgets its state', async () => {
  const { lifecycle, stateStore, archived, gate } = build()
  let reloaded = 0
  gate.reloadState = () => { reloaded += 1 }
  track(stateStore, 's1', { lastActivityAt: 0 })
  const result = await lifecycle.sweep()
  assert.equal(result.archived, 1)
  assert.deepEqual(archived.map(([id]) => id), ['s1'])
  assert.equal(stateStore.read().tracked.s1, undefined)
  assert.equal(reloaded, 1)
})

test('sweeper never archives live, running, pinned or pending sessions', async () => {
  const { lifecycle, stateStore, archived } = build({
    services: {
      agents: { get: (id) => (id === 'live' ? { id } : undefined) },
      workspaceRegistry: { pinnedSessionIds: ['pinned'] },
      gate: { hasPending: (id) => id === 'pending', reloadState: () => {} },
      sessionController: {
        state: async ({ sessionId }) => sessionId === 'running'
          ? { active: false, running: true, queue: [], pendingInput: [] }
          : { active: false, running: false, queue: [], pendingInput: [] },
      },
    },
  })
  for (const id of ['live', 'running', 'pinned', 'pending', 'idle']) track(stateStore, id, { lastActivityAt: 0 })
  const result = await lifecycle.sweep()
  assert.equal(result.archived, 1)
  assert.deepEqual(archived.map(([id]) => id), ['idle'])
})

test('maxEphemeralSessions archives the oldest idle entries first', async () => {
  const { lifecycle, stateStore, archived } = build({ config: { maxEphemeralSessions: 1 } })
  track(stateStore, 'old', { lastActivityAt: 0 })
  track(stateStore, 'new', { lastActivityAt: 9_999 })
  const result = await lifecycle.sweep()
  assert.equal(result.archived, 1)
  assert.deepEqual(archived.map(([id]) => id), ['old'])
  assert.deepEqual(Object.keys(stateStore.read().tracked), ['new'])
})

test('sweeper timer unrefs/stops cleanly', () => {
  const { lifecycle } = build({ config: { ephemeralSweepIntervalMs: 5 } })
  const stop = lifecycle.start()
  assert.equal(lifecycle.status().sweeper.active, true)
  stop()
  assert.equal(lifecycle.status().sweeper.active, false)
  // Calling stop twice must be harmless (host unload may race with tests).
  lifecycle.stop()
})

test('reuse bindings are registered and touched without losing modes', () => {
  const { lifecycle, stateStore } = build()
  lifecycle.registerReuse('job', 's1')
  lifecycle.touch('s1', 1234)
  const state = stateStore.read()
  assert.equal(state.reuseKeys.job, 's1')
  assert.equal(state.tracked.s1.lastActivityAt, 1234)
})

test('lookupReuse drops a stale key only after an exact miss', async () => {
  const { lifecycle, stateStore } = build()
  stateStore.updateSync((state) => {
    state.reuseKeys.old = 'missing-old'
    state.reuseKeys.live = 'kept'
    return state
  })
  assert.equal(await lifecycle.lookupReuse('old'), undefined)
  assert.equal(stateStore.read().reuseKeys.old, undefined)
  assert.deepEqual(await lifecycle.lookupReuse('live'), { sessionId: 'kept', existence: 'exists' })
  assert.equal(stateStore.read().reuseKeys.live, 'kept')
})

test('maxEphemeralSessions 0 disables the cap instead of archiving everything', async () => {
  const { lifecycle, stateStore, archived } = build({ config: { maxEphemeralSessions: 0 } })
  track(stateStore, 'a', { lastActivityAt: 10_000 })
  track(stateStore, 'b', { lastActivityAt: 10_000 })
  const result = await lifecycle.sweep()
  assert.equal(result.archived, 0)
  assert.deepEqual(archived, [])
})

test('a touch during the awaited state read prevents the idle archive', async () => {
  let release
  const state = new Promise((resolve) => { release = resolve })
  const { lifecycle, stateStore, archived } = build({
    services: { sessionController: { state: async () => await state } },
  })
  track(stateStore, 's', { lastActivityAt: 0 })
  const run = lifecycle.sweep()
  // The sweep is now blocked in sessionController.state; a read-only MCP call
  // touches the tracked entry before the safety check resumes.
  await new Promise((resolve) => setImmediate(resolve))
  lifecycle.touch('s', 9_999)
  release({ active: false, running: false, queue: [], pendingInput: [] })
  const result = await run
  assert.equal(result.archived, 0)
  assert.deepEqual(archived, [])
})
