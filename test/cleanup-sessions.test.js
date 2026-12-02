import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createSessionLifecycle } from '../src/session-lifecycle.js'
import { createStateStore } from '../src/state-store.js'
import { createMockContext, quietLogger } from './helpers.js'

const originalHome = process.env.DSH_HOME
afterEach(() => {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

let counter = 0
function fixture({ rows, overrides = {} } = {}) {
  counter += 1
  const home = mkdtempSync(join(tmpdir(), `dsh-clean-${counter}-`))
  process.env.DSH_HOME = home
  const sessionsRoot = join(home, 'sessions')
  mkdirSync(join(sessionsRoot, 'proj'), { recursive: true })
  const locations = new Map()
  for (const row of rows) {
    const dir = join(sessionsRoot, 'proj', row.sessionId)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(path, '{"header":{}}\n')
    locations.set(row.sessionId, { kind: 'jsonl', path })
  }
  const archived = []
  const registryCalls = { unarchive: [], unpin: [], detach: [] }
  const workspaceRegistry = {
    archivedSessionIds: rows.filter((row) => row.archived).map((row) => row.sessionId),
    pinnedSessionIds: rows.filter((row) => row.pinned).map((row) => row.sessionId),
    archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    unarchiveSession: async (sessionId) => { registryCalls.unarchive.push(sessionId) },
    unpinSession: async (sessionId) => { registryCalls.unpin.push(sessionId) },
    list: () => [{ id: 'ws', sessionIds: rows.map((row) => row.sessionId), detachSession: async (sessionId) => { registryCalls.detach.push(sessionId) } }],
    ...overrides.workspaceRegistry,
  }
  const persistence = {
    stat: async (sessionId) => (locations.has(sessionId) ? { header: { id: sessionId }, location: locations.get(sessionId) } : undefined),
    list: async () => rows.map((row) => ({
      header: { id: row.sessionId, cwd: '/work', createdAt: 1, origin: row.origin, parentSession: row.parentSessionId },
      location: locations.get(row.sessionId),
    })),
    ...overrides.sessionPersistence,
  }
  const controller = {
    list: async () => ({
      items: rows.map((row) => ({
        sessionId: row.sessionId,
        updatedAt: row.updatedAt ?? 1,
        running: row.running === true,
        blank: row.blank === true,
        cwd: '/work',
        origin: row.origin,
        parentSessionId: row.parentSessionId,
      })),
    }),
    state: async ({ sessionId }) => {
      const row = rows.find((entry) => entry.sessionId === sessionId)
      return { active: row?.live === true, running: row?.running === true, queue: row?.queue ?? [], pendingInput: row?.pendingInput ?? [] }
    },
    ...overrides.sessionController,
  }
  const agents = { get: (id) => (rows.find((row) => row.sessionId === id && row.live) ? { id } : undefined), ...overrides.agents }
  const gate = { hasPending: (id) => rows.find((row) => row.sessionId === id)?.pending === true, reloadState: () => {}, ...overrides.gate }
  const logger = quietLogger()
  const ctx = createMockContext({ services: { workspaceRegistry, sessionPersistence: persistence, sessionController: controller, agents, ...(overrides.storageDomain ? { storageDomain: overrides.storageDomain } : {}) }, logger })
  const stateStore = createStateStore({ path: join(home, 'state.json'), logger })
  const config = normalizeConfig({ ephemeralIdleArchiveMs: 100, ephemeralSweepIntervalMs: 0 }).config
  const lifecycle = createSessionLifecycle({ ctx, config, gate, stateStore, logger, now: () => 10_000 })
  return { home, sessionsRoot, locations, archived, registryCalls, workspaceRegistry, persistence, controller, agents, gate, stateStore, lifecycle, rows, ctx }
}

test('cleanup dry-run reports eligible sessions without mutating', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', updatedAt: 1 }] })
  const result = await f.lifecycle.cleanupSessions({ action: 'archive', dryRun: true })
  assert.equal(result.dryRun, true)
  assert.equal(result.results[0].outcome, 'would-archive')
  assert.equal(f.archived.length, 0)
})

test('archive cleanup archives a safe session and forgets its state', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', updatedAt: 1 }] })
  f.stateStore.updateSync((state) => {
    state.modes.a = 'mcp'
    state.tracked.a = { ephemeral: false, idleArchiveMs: 0, lastActivityAt: 1 }
    return state
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'archive', dryRun: false })
  assert.equal(result.results[0].outcome, 'archived')
  assert.deepEqual(f.archived.map(([id]) => id), ['a'])
  assert.equal(f.stateStore.read().modes.a, undefined)
  assert.equal(f.stateStore.read().tracked.a, undefined)
})

test('delete dry-run reports would-delete without removing files or state', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', updatedAt: 1, archived: true }] })
  f.stateStore.updateSync((state) => {
    state.modes.a = 'mcp'
    state.reuseKeys.job = 'a'
    return state
  })
  await assert.rejects(
    f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false }),
    (error) => error.code === 'CONFIRMATION_REQUIRED',
  )
  const preview = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: true })
  assert.equal(preview.results[0].outcome, 'would-delete')
  assert.equal(preview.results[0].reason, 'eligible')
  assert.equal(preview.results[0].path, join(f.sessionsRoot, 'proj', 'a'))
  assert.equal(preview.deleted, 1)
  assert.equal(existsSync(f.locations.get('a').path), true)
  assert.equal(f.stateStore.read().modes.a, 'mcp')
})

test('delete removes an archived cold session, parent, state and registry entries', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', updatedAt: 1, archived: true }] })
  f.stateStore.updateSync((state) => {
    state.modes.a = 'mcp'
    state.reuseKeys.job = 'a'
    state.tracked.a = { ephemeral: true, idleArchiveMs: 1, lastActivityAt: 1 }
    return state
  })
  const expectedPath = realpathSync(join(f.sessionsRoot, 'proj', 'a'))
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  assert.equal(result.results[0].outcome, 'deleted')
  assert.equal(result.results[0].reason, 'cleanup')
  assert.equal(result.results[0].path, expectedPath)
  assert.ok(result.results[0].freedBytes > 0)
  assert.ok(result.freedBytes > 0)
  assert.equal(existsSync(join(f.sessionsRoot, 'proj', 'a')), false)
  assert.equal(existsSync(join(f.sessionsRoot, 'proj')), false)
  assert.equal(existsSync(f.sessionsRoot), true)
  const state = f.stateStore.read()
  assert.equal(state.modes.a, undefined)
  assert.equal(state.reuseKeys.job, undefined)
  assert.equal(state.tracked.a, undefined)
  assert.deepEqual(f.registryCalls.unarchive, ['a'])
  assert.deepEqual(f.registryCalls.unpin, ['a'])
  assert.deepEqual(f.registryCalls.detach, ['a'])
})

test('cleanup skips live, running, pinned, pending and unknown-state sessions', async () => {
  const f = fixture({
    rows: [
      { sessionId: 'live', archived: true, live: true },
      { sessionId: 'running', archived: true, running: true },
      { sessionId: 'pinned', archived: true, pinned: true },
      { sessionId: 'pending', archived: true, pending: true, pendingInput: ['question'] },
      { sessionId: 'queued', archived: true, queue: [{ id: 'q' }] },
      { sessionId: 'unknown', archived: true },
      { sessionId: 'cold', archived: true },
    ],
    overrides: {
      sessionController: {
        state: async ({ sessionId }) => {
          if (sessionId === 'unknown') throw new Error('state unavailable')
          return {
            active: sessionId === 'live',
            running: sessionId === 'running',
            queue: sessionId === 'queued' ? [{ id: 'q' }] : [],
            pendingInput: sessionId === 'pending' ? ['question'] : [],
          }
        },
      },
    },
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: true })
  const byId = Object.fromEntries(result.results.map((row) => [row.sessionId, row]))
  assert.equal(byId.live.reason, 'live')
  assert.equal(byId.running.reason, 'running')
  assert.equal(byId.pinned.reason, 'pinned')
  assert.equal(byId.pending.reason, 'pending-interaction')
  assert.equal(byId.queued.reason, 'not-idle')
  assert.equal(byId.unknown.reason, 'state-unavailable')
  assert.equal(byId.cold.reason, 'eligible')
  for (const row of f.rows) assert.equal(existsSync(f.locations.get(row.sessionId).path), true)
})

test('delete requires archivedOnly and refuses a session outside the archive set', async () => {
  const f = fixture({ rows: [{ sessionId: 'fresh' }] })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true, sessionIds: ['fresh'] })
  assert.equal(result.results[0].reason, 'not-archived')
  assert.equal(existsSync(f.locations.get('fresh').path), true)
})

test('delete refuses a symlinked session directory and leaves the outside target intact', async () => {
  const f = fixture({ rows: [{ sessionId: 'sym', archived: true }] })
  const outside = mkdtempSync(join(tmpdir(), 'dsh-outside-'))
  const sentinel = join(outside, 'keep.txt')
  writeFileSync(sentinel, 'keep')
  const dir = join(f.sessionsRoot, 'proj', 'sym')
  rmSync(dir, { recursive: true, force: true })
  symlinkSync(outside, dir, 'dir')
  f.locations.set('sym', { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  assert.equal(result.results[0].outcome, 'skipped')
  assert.equal(result.results[0].reason, 'SESSION_PATH_UNSAFE')
  assert.equal(existsSync(sentinel), true)
  rmSync(outside, { recursive: true, force: true })
})

test('filters cover ephemeral, blank, subagent, age and maxCount', async () => {
  const f = fixture({
    rows: [
      { sessionId: 'old', updatedAt: 1 },
      { sessionId: 'new', updatedAt: 9_999 },
      { sessionId: 'sub', updatedAt: 1, origin: 'subagent', parentSessionId: 'root' },
      { sessionId: 'blank', updatedAt: 1, blank: true },
    ],
  })
  f.stateStore.updateSync((state) => {
    state.tracked.old = { ephemeral: true, idleArchiveMs: 1, lastActivityAt: 1 }
    return state
  })
  const ephemeral = await f.lifecycle.cleanupSessions({ dryRun: true, onlyEphemeral: true })
  assert.deepEqual(ephemeral.results.map((row) => row.sessionId), ['old'])
  const sub = await f.lifecycle.cleanupSessions({ dryRun: true, onlySubagents: true })
  assert.deepEqual(sub.results.map((row) => row.sessionId), ['sub'])
  const blank = await f.lifecycle.cleanupSessions({ dryRun: true, onlyBlank: true })
  assert.deepEqual(blank.results.map((row) => row.sessionId), ['blank'])
  const older = await f.lifecycle.cleanupSessions({ dryRun: true, olderThanMs: 5_000 })
  assert.deepEqual(older.results.map((row) => row.sessionId), ['old', 'sub', 'blank'])
  const capped = await f.lifecycle.cleanupSessions({ dryRun: true, maxCount: 1 })
  assert.equal(capped.selected, 1)
  assert.equal(capped.truncated, true)
})

test('delete refuses a stored path that resolves outside the sessions root', async () => {
  const f = fixture({ rows: [{ sessionId: 'inside', archived: true }] })
  const outside = mkdtempSync(join(tmpdir(), 'dsh-outside-path-'))
  const outsideSession = join(outside, 'session.v4.jsonl.zstd')
  writeFileSync(outsideSession, '{"header":{}}\n')
  // Keep the candidate row but point its persistence location at the outside file.
  f.locations.set('inside', { kind: 'jsonl', path: outsideSession })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  assert.equal(result.results[0].reason, 'SESSION_PATH_UNSAFE')
  assert.equal(existsSync(outsideSession), true)
  rmSync(outside, { recursive: true, force: true })
})

test('null and non-boolean dryRun are rejected fail-closed and never delete', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', archived: true }] })
  for (const dryRun of [null, 'false', 0, 'true']) {
    await assert.rejects(
      f.lifecycle.cleanupSessions({ action: 'delete', dryRun, confirm: true }),
      (error) => error.code === 'BAD_REQUEST' && /dryRun/.test(error.message),
    )
    assert.equal(existsSync(f.locations.get('a').path), true)
  }
})

test('age filtering fails closed when only creation time is known', async () => {
  const f = fixture({
    rows: [{ sessionId: 'hidden', archived: true }],
    overrides: { sessionController: { list: async () => ({ items: [] }) } },
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'archive', olderThanMs: 5000, maxCount: 10 })
  assert.equal(result.scanned, 0)
  assert.equal(result.results.length, 0)
})

test('explicit archive may stop an idle live session, but delete never may', async () => {
  const f = fixture({ rows: [{ sessionId: 'live', live: true }] })
  const preview = await f.lifecycle.cleanupSessions({ action: 'archive', dryRun: true, sessionIds: ['live'] })
  assert.equal(preview.results[0].reason, 'eligible')
  const archived = await f.lifecycle.cleanupSessions({ action: 'archive', dryRun: false, sessionIds: ['live'] })
  assert.equal(archived.results[0].outcome, 'archived')
  assert.deepEqual(f.archived[0], ['live', { stopActivity: true }])
  const refused = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: true, sessionIds: ['live'] })
  assert.equal(refused.results[0].reason, 'live')
})

test('delete on an archived live session is refused without touching it', async () => {
  const f = fixture({ rows: [{ sessionId: 'live', live: true, archived: true }] })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: true, sessionIds: ['live'] })
  assert.equal(result.results[0].reason, 'live')
  assert.equal(existsSync(f.locations.get('live').path), true)
})

test('archive does not let archived sessions consume the candidate window', async () => {
  const f = fixture({
    rows: [
      { sessionId: 'old-archived-1', updatedAt: 1, archived: true },
      { sessionId: 'old-archived-2', updatedAt: 2, archived: true },
      { sessionId: 'new-1', updatedAt: 100 },
      { sessionId: 'new-2', updatedAt: 101 },
    ],
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'archive', dryRun: true, maxCount: 1 })
  assert.equal(result.selected, 1)
  assert.deepEqual(result.results.map((row) => row.sessionId), ['new-1'])
  assert.equal(result.results[0].outcome, 'would-archive')
})

test('delete does not let unarchived sessions consume the candidate window', async () => {
  const f = fixture({
    rows: [
      { sessionId: 'old-archived', updatedAt: 1, archived: true },
      { sessionId: 'other-archived', updatedAt: 2, archived: true },
      { sessionId: 'new-unarchived-1', updatedAt: 100 },
      { sessionId: 'new-unarchived-2', updatedAt: 101 },
    ],
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: true, maxCount: 1 })
  assert.equal(result.selected, 1)
  assert.deepEqual(result.results.map((row) => row.sessionId), ['old-archived'])
  assert.equal(result.results[0].outcome, 'would-delete')
})

test('a state-write failure after disk deletion is reported, not thrown', async () => {
  const f = fixture({ rows: [{ sessionId: 'a', archived: true }] })
  const original = f.stateStore.updateSync
  f.stateStore.updateSync = () => { throw new Error('state disk full') }
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  f.stateStore.updateSync = original
  assert.equal(result.results[0].outcome, 'deleted')
  assert.equal(result.results[0].stateCleanupFailed, true)
  assert.equal(existsSync(join(f.sessionsRoot, 'proj', 'a')), false)
})

test('onlySubagents ignores null and empty parent ids on root sessions', async () => {
  const f = fixture({
    rows: [
      { sessionId: 'root-null', parentSessionId: null, updatedAt: 1 },
      { sessionId: 'root-empty', parentSessionId: '', updatedAt: 1 },
      { sessionId: 'sub-origin', origin: 'subagent', updatedAt: 1 },
      { sessionId: 'sub-parent', parentSessionId: 'root-null', updatedAt: 1 },
    ],
  })
  const result = await f.lifecycle.cleanupSessions({ dryRun: true, onlySubagents: true })
  assert.deepEqual(result.results.map((row) => row.sessionId).sort(), ['sub-origin', 'sub-parent'])
})

test('delete drops session_projcache entries and emits api-session/removed before workspace updates', async () => {
  const order = []
  const deletedCacheKeys = []
  const sessionId = 'session-abc123'
  const f = fixture({
    rows: [{ sessionId, updatedAt: 1, archived: true }],
    overrides: {
      storageDomain: {
        get: (name) => (name === 'session_projcache' ? {
          table: (tableName) => (tableName === 'sessions' ? {
            deleteMany: async (keys) => {
              order.push('projcache')
              deletedCacheKeys.push(...keys)
              return keys.length
            },
          } : undefined),
        } : undefined),
      },
      workspaceRegistry: {
        list: () => [{
          id: 'ws',
          sessionIds: [sessionId],
          detachSession: async (id) => {
            order.push(`detach:${id}`)
          },
        }],
        unpinSession: async (id) => {
          order.push(`unpin:${id}`)
        },
        unarchiveSession: async (id) => {
          order.push(`unarchive:${id}`)
        },
      },
    },
  })
  const origEmit = f.ctx.emit
  f.ctx.emit = (event, ...args) => {
    order.push(`emit:${event}:${args[0]}`)
    origEmit(event, ...args)
  }

  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  assert.equal(result.deleted, 1)
  assert.deepEqual(deletedCacheKeys.sort(), ['abc123', 'session-abc123'])
  assert.deepEqual(f.ctx.emitted, [['api-session/removed', sessionId]])
  assert.deepEqual(order, [
    'projcache',
    `emit:api-session/removed:${sessionId}`,
    `detach:${sessionId}`,
    `unpin:${sessionId}`,
    `unarchive:${sessionId}`,
  ])
})

test('delete falls back to per-key projection cache delete and tolerates cache errors', async () => {
  const deletedKeys = []
  const sessionId = 'session-xyz789'
  const f = fixture({
    rows: [{ sessionId, updatedAt: 1, archived: true }],
    overrides: {
      storageDomain: {
        get: (name) => (name === 'session_projcache' ? {
          table: (tableName) => (tableName === 'sessions' ? {
            delete: async (key) => {
              deletedKeys.push(key)
              if (key === 'xyz789') throw new Error('simulated cache error')
              return true
            },
          } : undefined),
        } : undefined),
      },
    },
  })
  const result = await f.lifecycle.cleanupSessions({ action: 'delete', dryRun: false, confirm: true })
  assert.equal(result.deleted, 1)
  assert.deepEqual(deletedKeys.sort(), ['session-xyz789', 'xyz789'])
  assert.deepEqual(f.ctx.emitted, [['api-session/removed', sessionId]])
})
