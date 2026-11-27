import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { apply, inject, name } from '../index.js'
import { readDiscovery } from '../src/discovery.js'
import { createMockContext, mockAgent, quietLogger, tick } from './helpers.js'

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-bridge-apply-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

/** The plugin only needs get/on/effect/logger from the Host context. */
function buildHost(extraServices = {}) {
  const logger = quietLogger()
  const sessionController = {
    state: async () => ({ cursor: 3, active: false, running: false, queue: [], pendingInput: [] }),
    projections: async () => ({ kind: 'sequenced', asOfSeq: 3, values: { plan: { active: false } } }),
  }
  const ctx = createMockContext({ services: { sessionController, ...extraServices }, logger })
  let disposer
  ctx.effect = (fn) => {
    disposer = fn()
    return disposer
  }
  return { ctx, logger, getDisposer: () => disposer }
}

async function waitForFile(path, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await tick(25)
  }
  return false
}

test('the plugin declares its identity and its single hard dependency', () => {
  assert.equal(name, 'dsh-mcp-bridge')
  assert.deepEqual(inject, ['sessionController'])
})

test('apply() publishes discovery, serves MCP, and retires only its own record', async () => {
  const { ctx, logger, getDisposer } = buildHost()
  const discoveryPath = join(root, 'mcp-bridge.json')
  const statePath = join(root, 'mcp-bridge-state.json')

  apply(ctx, { port: 0, discoveryPath, statePath })
  assert.ok(await waitForFile(discoveryPath), 'activation must publish the discovery file')

  const record = readDiscovery(discoveryPath)
  assert.equal(record.host, '127.0.0.1')
  assert.ok(record.port > 0)
  assert.equal(record.url, `http://127.0.0.1:${record.port}/mcp`)
  assert.match(record.token, /^[0-9a-f]{64}$/)
  assert.ok(record.instanceId.length > 0)
  assert.equal(record.running, true)

  const health = await fetch(`http://127.0.0.1:${record.port}/healthz`)
  assert.equal(health.status, 200)
  const healthBody = await health.json()
  assert.equal(healthBody.ok, true)
  assert.equal(healthBody.instanceId, record.instanceId)

  const unauthorized = await fetch(`http://127.0.0.1:${record.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
  assert.equal(unauthorized.status, 401)

  const authorized = await fetch(`http://127.0.0.1:${record.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${record.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
  })
  assert.equal(authorized.status, 200)
  const initialized = await authorized.json()
  assert.equal(initialized.result.serverInfo.name, 'dsh-mcp-bridge')

  const disposer = getDisposer()
  assert.equal(typeof disposer, 'function')
  await disposer()

  const retired = readDiscovery(discoveryPath)
  assert.equal(retired.running, false, 'teardown marks the record offline instead of deleting it')
  assert.equal(retired.token, record.token, 'the token stays for reconnecting clients')
  await assert.rejects(fetch(`http://127.0.0.1:${record.port}/healthz`), 'the listener must be closed')
})

test('a second instance wins the discovery file and the first teardown keeps it', async () => {
  const discoveryPath = join(root, 'shared.json')
  const statePath = join(root, 'shared-state.json')

  const first = buildHost()
  apply(first.ctx, { port: 0, discoveryPath, statePath })
  assert.ok(await waitForFile(discoveryPath))
  const firstRecord = readDiscovery(discoveryPath)

  const second = buildHost()
  apply(second.ctx, { port: 0, discoveryPath, statePath })
  const deadline = Date.now() + 5000
  let secondRecord
  while (Date.now() < deadline) {
    secondRecord = readDiscovery(discoveryPath)
    if (secondRecord.instanceId !== firstRecord.instanceId) break
    await tick(25)
  }
  assert.notEqual(secondRecord.instanceId, firstRecord.instanceId)
  assert.equal(secondRecord.running, true)

  await first.getDisposer()()
  const afterFirstTeardown = readDiscovery(discoveryPath)
  assert.equal(afterFirstTeardown.instanceId, secondRecord.instanceId, 'the old instance must not clobber the new record')
  assert.equal(afterFirstTeardown.running, true)

  await second.getDisposer()()
  assert.equal(readDiscovery(discoveryPath).running, false)
})

test('unload settles a suspended approval instead of wedging the agent loop', async () => {
  const { ctx, getDisposer } = buildHost()
  const discoveryPath = join(root, 'unload.json')
  apply(ctx, { port: 0, discoveryPath, statePath: join(root, 'unload-state.json') })
  assert.ok(await waitForFile(discoveryPath))

  const suspended = ctx.runWaterfall('approval/request', { agent: mockAgent('s1'), toolName: 'bash' })
  await tick()
  assert.equal(ctx.hooks.get('approval/request').length, 1, 'the gate is installed during the effect')

  await getDisposer()()
  assert.equal(await suspended, 'cancelled', 'an unloaded bridge must not leave the approval hanging')
})


test('the optional workflow tools appear and disappear with the service', async () => {
  const discover = async (name, extraServices) => {
    const { ctx, getDisposer } = buildHost(extraServices)
    const discoveryPath = join(root, `${name}.json`)
    apply(ctx, { port: 0, discoveryPath, statePath: join(root, `${name}-state.json`) })
    assert.ok(await waitForFile(discoveryPath))
    const record = readDiscovery(discoveryPath)
    const init = await fetch(`http://127.0.0.1:${record.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${record.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    const sessionId = init.headers.get('mcp-session-id')
    const listed = await fetch(`http://127.0.0.1:${record.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${record.token}`, 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const initialized = await init.json()
    assert.equal(initialized.result.capabilities.tools.listChanged, true, 'the live bridge can announce tool-list changes')
    const tools = (await listed.json()).result.tools
    await getDisposer()()
    return tools
  }

  const base = await discover('no-zcode', {})
  assert.equal(base.length, 27)
  assert.equal(base.some((tool) => tool.name.startsWith('dsh_zcode_')), false)

  const withZcode = await discover('with-zcode', { zcodeWorkflow: { version: '0.2.3', progress: async () => ({ runs: [] }) } })
  assert.equal(withZcode.length, 32)
  assert.equal(withZcode.filter((tool) => tool.name.startsWith('dsh_zcode_')).length, 5)
})
