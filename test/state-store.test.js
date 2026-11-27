import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { readState } from '../src/discovery.js'
import { createInteractionGate } from '../src/interaction-gate.js'
import { createStateStore } from '../src/state-store.js'
import { createMockContext, mockAgent, quietLogger } from './helpers.js'

let root
before(() => { root = mkdtempSync(join(tmpdir(), 'dsh-state-')) })
after(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
function tempPath() {
  counter += 1
  return join(root, `state-${counter}.json`)
}

function buildStore() {
  const logger = quietLogger()
  const path = tempPath()
  return { path, logger, store: createStateStore({ path, logger }) }
}

test('one state file keeps modes, reuseKeys and tracked across writers', () => {
  const { path, store, logger } = buildStore()
  const ctx = createMockContext({ logger })
  const gate = createInteractionGate({ ctx, config: normalizeConfig({}).config, logger, statePath: path, stateStore: store })

  gate.setMode('root-a', 'mcp')
  store.updateSync((state) => {
    state.reuseKeys['job-1'] = 'root-a'
    state.tracked['root-a'] = { ephemeral: true, idleArchiveMs: 900000, lastActivityAt: 100, createdAt: 90 }
    return state
  })
  gate.setMode('root-b', 'ui')

  const loaded = readState(path)
  assert.deepEqual(loaded.modes, { 'root-a': 'mcp', 'root-b': 'ui' })
  assert.deepEqual(loaded.reuseKeys, { 'job-1': 'root-a' })
  assert.equal(loaded.tracked['root-a'].ephemeral, true)
  assert.equal(loaded.version, 1)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('a queued lifecycle write cannot clobber a later synchronous gate write', async () => {
  const { path, store, logger } = buildStore()
  const ctx = createMockContext({ logger })
  const gate = createInteractionGate({ ctx, config: normalizeConfig({}).config, logger, statePath: path, stateStore: store })

  gate.setMode('root-a', 'mcp')
  const queued = store.update((state) => {
    state.tracked['root-a'] = { ephemeral: true, idleArchiveMs: 1, lastActivityAt: 1 }
    return state
  })
  // Runs before the queued callback; a naive read-then-write would lose this.
  gate.setMode('root-b', 'ui')
  await queued

  const loaded = readState(path)
  assert.deepEqual(loaded.modes, { 'root-a': 'mcp', 'root-b': 'ui' })
  assert.equal(loaded.tracked['root-a'].ephemeral, true)
})

test('reloadState drops a mode pruned by another subsystem', () => {
  const { path, store, logger } = buildStore()
  const ctx = createMockContext({ logger })
  const gate = createInteractionGate({ ctx, config: normalizeConfig({}).config, logger, statePath: path, stateStore: store })
  gate.setMode('root-a', 'mcp')
  store.updateSync((state) => { delete state.modes['root-a']; return state })
  // Each decision refreshes state, so an external revocation takes effect.
  assert.equal(gate.modeOf('root-a'), 'auto')
  gate.reloadState()
  assert.equal(gate.modeOf('root-a'), 'auto')
  assert.deepEqual(gate.bindingTable(), {})
})

test('legacy version-1 files without the new namespaces load cleanly', () => {
  const path = tempPath()
  writeFileSync(path, `${JSON.stringify({ version: 1, modes: { s1: 'mcp' } })}\n`)
  const store = createStateStore({ path, logger: quietLogger() })
  assert.deepEqual(store.read().modes, { s1: 'mcp' })
  assert.deepEqual(store.read().reuseKeys, {})
  assert.deepEqual(store.read().tracked, {})
  const onDisk = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(onDisk.reuseKeys?.nope, undefined)
})

test('later writers reload external changes instead of overwriting them', () => {
  const path = tempPath()
  const logger = quietLogger()
  const first = createStateStore({ path, logger })
  const second = createStateStore({ path, logger })

  first.updateSync((state) => {
    state.modes.s1 = 'mcp'
    return state
  })
  // `second` still has its startup snapshot (empty); its mutation must reload
  // s1 before adding reuse/tracked.
  second.updateSync((state) => {
    state.reuseKeys.job = 's1'
    state.tracked.s1 = { ephemeral: true, idleArchiveMs: 10, lastActivityAt: 1 }
    return state
  })
  // An external deletion made through `second` must survive a later `first`
  // update rather than being resurrected from `first`'s stale snapshot.
  second.updateSync((state) => {
    delete state.modes.s1
    return state
  })
  first.updateSync((state) => {
    state.tracked.s2 = { ephemeral: false, idleArchiveMs: 0, lastActivityAt: 2 }
    return state
  })

  const loaded = readState(path)
  assert.equal(loaded.modes.s1, undefined)
  assert.equal(loaded.reuseKeys.job, 's1')
  assert.equal(loaded.tracked.s1.ephemeral, true)
  assert.equal(loaded.tracked.s2.lastActivityAt, 2)
})

test('two gates sharing one file merge modes instead of clobbering siblings', () => {
  const path = tempPath()
  const logger = quietLogger()
  const storeA = createStateStore({ path, logger })
  const storeB = createStateStore({ path, logger })
  const gateA = createInteractionGate({ ctx: createMockContext({ logger }), config: normalizeConfig({}).config, logger, statePath: path, stateStore: storeA })
  const gateB = createInteractionGate({ ctx: createMockContext({ logger }), config: normalizeConfig({}).config, logger, statePath: path, stateStore: storeB })

  gateB.setMode('s2', 'ui')
  gateA.setMode('s1', 'mcp')
  assert.deepEqual(readState(path).modes, { s1: 'mcp', s2: 'ui' })
  assert.deepEqual(gateA.bindingTable(), { s1: 'mcp', s2: 'ui' })
  assert.deepEqual(gateB.bindingTable(), { s1: 'mcp', s2: 'ui' })

  gateA.setMode('s1', 'auto-approve')
  assert.equal(gateB.decide('s1', 'approval'), 'auto-approve')
  gateB.setMode('s1', 'ui')
  assert.equal(gateA.decide('s1', 'approval'), 'ui', 'revocation must reach the older instance')
  gateA.setMode('s1', 'mcp')
  assert.equal(gateB.decide('s1', 'approval'), 'mcp', 'new policy must also reach the newer instance')
})

test('a failed state write warns and does not replay stale state after recovery', () => {
  const logger = quietLogger()
  const dir = join(root, 'write-failure')
  const path = join(dir, 'state.json')
  mkdirSync(dir)
  const store = createStateStore({ path, logger })
  store.updateSync((state) => { state.modes.a = 'auto-approve'; state.modes.b = 'mcp'; return state })
  // Turn the parent into a regular file so the next atomic write fails even
  // when the test user can bypass normal file permissions.
  const saved = readFileSync(path, 'utf8')
  unlinkSync(path)
  rmSync(dir, { recursive: true })
  writeFileSync(dir, 'not a directory')
  assert.throws(() => store.updateSync((state) => { delete state.modes.a; return state }), (error) => error.code === 'STATE_WRITE_FAILED' || error.code === 'STATE_READ_FAILED')
  assert.ok(logger.messages.warn.some((line) => line.includes('could not write') || line.includes('could not read')))
  unlinkSync(dir)
  mkdirSync(dir)
  writeFileSync(path, saved)
  const external = createStateStore({ path, logger })
  external.updateSync((state) => { delete state.modes.a; state.modes.b = 'ui'; return state })
  store.updateSync((state) => { state.reuseKeys.job = 's1'; return state })
  assert.deepEqual(readState(path).modes, { b: 'ui' }, 'failed/stale local state must not replay over external changes')
})

test('an invalid external state file is not overwritten by a stale writer', () => {
  const { path, store } = buildStore()
  store.updateSync((state) => { state.modes.s1 = 'mcp'; return state })
  writeFileSync(path, 'not json, must stay intact')
  assert.throws(
    () => store.updateSync((state) => { state.modes.s2 = 'ui'; return state }),
    (error) => error.code === 'STATE_READ_FAILED',
  )
  assert.equal(readFileSync(path, 'utf8'), 'not json, must stay intact')
})

test('corrupt or malformed startup state is never overwritten as empty', () => {
  for (const [name, content] of [
    ['corrupt', 'not json'],
    ['array', '[]'],
    ['null-root', 'null'],
    ['invalid-mode', '{"version":1,"modes":{"s":"corrupted"}}'],
    ['null-timestamp', '{"version":1,"tracked":{"s":{"lastActivityAt":null}}}'],
  ]) {
    const path = join(root, `startup-${name}.json`)
    writeFileSync(path, content)
    const logger = quietLogger()
    const store = createStateStore({ path, logger })
    assert.throws(() => store.read(), (error) => error.code === 'STATE_READ_FAILED', name)
    assert.equal(readFileSync(path, 'utf8'), content, `${name} must remain intact`)
    assert.ok(logger.messages.warn.some((line) => line.includes('could not read')), `${name} must warn`)
  }
})

test('invalid modes fail closed instead of falling back to auto-approve', () => {
  const path = join(root, 'invalid-mode-gate.json')
  writeFileSync(path, '{"version":1,"modes":{"s":"corrupted"}}')
  const store = createStateStore({ path, logger: quietLogger() })
  const gate = createInteractionGate({
    ctx: createMockContext({ logger: quietLogger() }),
    config: normalizeConfig({ interactionMode: 'auto-approve' }).config,
    logger: quietLogger(),
    statePath: path,
    stateStore: store,
  })
  assert.equal(gate.modeOf('s'), 'mcp')
  assert.equal(gate.decide('s', 'approval'), 'mcp')
})
