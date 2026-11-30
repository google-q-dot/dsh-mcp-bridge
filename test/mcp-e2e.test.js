import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createOps } from '../src/dsh-ops.js'
import { createHttpBridge } from '../src/http-server.js'
import { createInteractionGate } from '../src/interaction-gate.js'
import { createMcpProtocol, LATEST_PROTOCOL_VERSION } from '../src/mcp-server.js'
import { createToolRegistry } from '../src/mcp-tools.js'
import { createMockContext, quietLogger } from './helpers.js'

const TOKEN = 'f'.repeat(64)

/** A registry with two tools and two resources — enough to exercise the wire. */
function createStubRegistry({ slowMs = 0 } = {}) {
  return {
    tools: [
      {
        name: 'echo',
        title: 'Echo',
        description: 'Echo the arguments back.',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
      },
      { name: 'slow', title: 'Slow', description: 'Wait a moment.', inputSchema: { type: 'object', properties: {} } },
      { name: 'boom', title: 'Boom', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
    ],
    resources: [{ uri: 'dsh://status', name: 'Status', description: 'Bridge status.', mimeType: 'application/json' }],
    resourceTemplates: [],
    async callTool(name, args) {
      if (name === 'echo') return { echo: args }
      if (name === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, slowMs))
        return { slept: slowMs }
      }
      if (name === 'boom') throw Object.assign(new Error('the host said no'), { code: 'HOST_SAID_NO' })
      throw Object.assign(new Error(`unknown tool ${name}`), { code: 'UNKNOWN_TOOL' })
    },
    async readResource(uri) {
      if (uri === 'dsh://status') return { uri, mimeType: 'application/json', value: { ok: true } }
      throw new Error('nope')
    },
  }
}

async function startBridge({ streamGraceMs, customInstructions } = {}) {
  const logger = quietLogger()
  const registry = createStubRegistry({ slowMs: 250 })
  const protocol = createMcpProtocol({ registry, logger, ...(customInstructions === undefined ? {} : { customInstructions }) })
  const config = normalizeConfig({ port: 0 }).config
  const bridge = createHttpBridge({
    config,
    registry,
    protocol,
    token: TOKEN,
    instanceId: 'test-instance',
    logger,
    ...(streamGraceMs === undefined ? {} : { streamGraceMs }),
  })
  const endpoint = await bridge.start()
  return { bridge, endpoint, base: `http://127.0.0.1:${endpoint.port}` }
}

let shared
before(async () => {
  shared = await startBridge()
})
after(async () => {
  await shared.bridge.close()
})

/** One authenticated JSON-RPC POST. */
async function rpc(base, body, { sessionId, token = TOKEN, headers = {}, signal } = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
      ...headers,
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  })
  const text = await response.text()
  let json
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return { response, text, json }
}

async function initialize(base) {
  const { response, json } = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  assert.equal(response.status, 200)
  const sessionId = response.headers.get('mcp-session-id')
  assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'initialize must assign a transport session')
  await rpc(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, { sessionId })
  return { sessionId, result: json.result }
}

test('the endpoint refuses a missing or wrong bearer token', async () => {
  const anonymous = await fetch(`${shared.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(anonymous.status, 401)
  const wrong = await rpc(shared.base, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'a'.repeat(64) })
  assert.equal(wrong.response.status, 401)
})

test('the endpoint refuses a foreign Host header and Origin', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: shared.endpoint.port,
        path: '/mcp',
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'content-length': 2 },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    req.on('error', reject)
    req.end('{}')
  })
  assert.equal(status, 403)

  const origin = await rpc(shared.base, { jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'https://evil.example' } })
  assert.equal(origin.response.status, 403)
})

test('initialize negotiates the protocol version and assigns a session', async () => {
  const { sessionId, result } = await initialize(shared.base)
  assert.equal(result.protocolVersion, LATEST_PROTOCOL_VERSION)
  assert.deepEqual(result.capabilities.tools, { listChanged: false })
  assert.equal(result.serverInfo.name, 'dsh-mcp-bridge')
  assert.equal(result.serverInfo.version, '1.3.0')
  assert.match(result.instructions, /dsh_send_message/)
  assert.match(result.instructions, /CRITICAL SESSION HYGIENE RULE/)
  assert.match(result.instructions, /reuseKey/)
  assert.equal(result.instructions.includes('OPERATOR CUSTOM INSTRUCTIONS'), false, 'no custom instructions are configured on the shared bridge')

  const older = await rpc(shared.base, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
  assert.equal(older.json.result.protocolVersion, '2024-11-05')
  const unknown = await rpc(shared.base, { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
  assert.equal(unknown.json.result.protocolVersion, LATEST_PROTOCOL_VERSION)
  assert.ok(sessionId)
})

test('initialize appends operator custom instructions when configured', async () => {
  const configured = await startBridge({ customInstructions: 'Prefer terse replies.\nAsk before deleting.' })
  try {
    const { result } = await initialize(configured.base)
    assert.equal(result.serverInfo.version, '1.3.0')
    assert.match(result.instructions, /CRITICAL SESSION HYGIENE RULE/)
    assert.match(result.instructions, /\n\nOPERATOR CUSTOM INSTRUCTIONS:\nPrefer terse replies\.\nAsk before deleting\.$/)
  } finally {
    await configured.bridge.close()
  }
})

test('notifications are accepted without a response body', async () => {
  const { sessionId } = await initialize(shared.base)
  const { response, text } = await rpc(shared.base, { jsonrpc: '2.0', method: 'notifications/initialized' }, { sessionId })
  assert.equal(response.status, 202)
  assert.equal(text, '')
})

test('tools/list and tools/call round-trip', async () => {
  const { sessionId } = await initialize(shared.base)
  const listed = await rpc(shared.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { sessionId })
  assert.deepEqual(listed.json.result.tools.map((tool) => tool.name), ['echo', 'slow', 'boom'])

  const called = await rpc(shared.base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { value: 'hi' } } }, { sessionId })
  assert.equal(called.json.result.isError, false)
  assert.equal(called.json.result.content[0].text, '{"echo":{"value":"hi"}}', 'tool text must be compact JSON')
  assert.deepEqual(JSON.parse(called.json.result.content[0].text), { echo: { value: 'hi' } })
  assert.deepEqual(called.json.result.structuredContent, { echo: { value: 'hi' } })
})

test('a tool failure comes back as an isError result, not a protocol error', async () => {
  const { sessionId } = await initialize(shared.base)
  const called = await rpc(shared.base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom' } }, { sessionId })
  assert.equal(called.json.result.isError, true)
  assert.equal(called.json.result.structuredContent.code, 'HOST_SAID_NO')
  assert.equal(called.json.result.content[0].text.includes('\n'), false, 'error text is compact too')
  assert.equal(called.json.error, undefined)
})

test('an unknown tool and an unknown method are distinguished', async () => {
  const { sessionId } = await initialize(shared.base)
  const unknownTool = await rpc(shared.base, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } }, { sessionId })
  assert.equal(unknownTool.json.result.isError, true)
  assert.equal(unknownTool.json.result.structuredContent.code, 'UNKNOWN_TOOL')

  const unknownMethod = await rpc(shared.base, { jsonrpc: '2.0', id: 6, method: 'resources/subscribe' }, { sessionId })
  assert.equal(unknownMethod.json.error.code, -32601)
})

test('resources are listed and read, including the session template', async () => {
  const { sessionId } = await initialize(shared.base)
  const listed = await rpc(shared.base, { jsonrpc: '2.0', id: 7, method: 'resources/list' }, { sessionId })
  assert.equal(listed.json.result.resources[0].uri, 'dsh://status')

  const read = await rpc(shared.base, { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'dsh://status' } }, { sessionId })
  assert.deepEqual(JSON.parse(read.json.result.contents[0].text), { ok: true })

  const missing = await rpc(shared.base, { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'dsh://nope' } }, { sessionId })
  assert.equal(missing.json.error.code, -32602)
})

test('a batch is answered as a batch', async () => {
  const { sessionId } = await initialize(shared.base)
  const batch = await rpc(
    shared.base,
    [
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', id: 11, method: 'tools/list' },
    ],
    { sessionId },
  )
  assert.ok(Array.isArray(batch.json))
  assert.equal(batch.json.length, 2)
  assert.equal(batch.json[0].id, 10)
})

test('an unknown transport session is rejected with 404', async () => {
  const { response, text } = await rpc(shared.base, { jsonrpc: '2.0', id: 12, method: 'ping' }, { sessionId: 'not-a-real-session' })
  assert.equal(response.status, 404)
  assert.match(text, /unknown or expired session/)
})

test('DELETE ends the session and later requests are refused', async () => {
  const { sessionId } = await initialize(shared.base)
  const removed = await fetch(`${shared.base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId } })
  assert.equal(removed.status, 200)
  const afterwards = await rpc(shared.base, { jsonrpc: '2.0', id: 13, method: 'ping' }, { sessionId })
  assert.equal(afterwards.response.status, 404)
})

test('GET /mcp needs a live session and an SSE accept header; /healthz is liveness', async () => {
  const stray = await fetch(`${shared.base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(stray.status, 404, 'a notification stream needs an initialized session id')

  const { sessionId } = await initialize(shared.base)
  const wrongAccept = await fetch(`${shared.base}/mcp`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId, accept: 'application/json' },
  })
  assert.equal(wrongAccept.status, 406)

  const health = await fetch(`${shared.base}/healthz`)
  assert.equal(health.status, 200)
  const body = await health.json()
  assert.equal(body.ok, true)
  assert.equal(body.instanceId, 'test-instance')
  assert.equal(body.server.name, 'dsh-mcp-bridge')
})

test('a long request switches to an SSE stream and still delivers the response', async () => {
  const slow = await startBridge({ streamGraceMs: 60 })
  try {
    const { sessionId } = await initialize(slow.base)
    const response = await fetch(`${slow.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'slow' } }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const text = await response.text()
    assert.match(text, /^: bridge connected/m)
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '))
    assert.ok(dataLine, 'the SSE stream must end with one data frame')
    const frame = JSON.parse(dataLine.slice('data: '.length))
    assert.equal(frame.id, 14)
    assert.deepEqual(frame.result.structuredContent, { slept: 250 })
  } finally {
    await slow.bridge.close()
  }
})

test('an unsupported MCP-Protocol-Version is refused with 400', async () => {
  const { sessionId } = await initialize(shared.base)
  const rejected = await rpc(shared.base, { jsonrpc: '2.0', id: 15, method: 'ping' }, { sessionId, headers: { 'mcp-protocol-version': '1999-01-01' } })
  assert.equal(rejected.response.status, 400)
  assert.match(rejected.json.error.message, /unsupported MCP-Protocol-Version/)

  const accepted = await rpc(shared.base, { jsonrpc: '2.0', id: 16, method: 'ping' }, { sessionId, headers: { 'mcp-protocol-version': LATEST_PROTOCOL_VERSION } })
  assert.equal(accepted.response.status, 200)
  assert.deepEqual(accepted.json.result, {})
})

test('a malformed body is a parse error, not a crash', async () => {
  const response = await fetch(`${shared.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: '{not json',
  })
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.code, -32700)
})
test('close() does not wait for parked keep-alive or streaming sockets', async () => {
  const fast = await startBridge({ streamGraceMs: 40 })
  const agent = new (await import('node:http')).Agent({ keepAlive: true, maxSockets: 4 })

  // One completed request leaves an idle keep-alive socket behind.
  const health = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: fast.endpoint.port, path: '/healthz', agent }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(health, 200)

  // One in-flight call has opened an SSE stream that nobody is draining.
  const streaming = fetch(`${fast.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${TOKEN}`, 'mcp-session-id': (await initialize(fast.base)).sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'slow' } }),
  }).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 200))

  const started = Date.now()
  await Promise.race([
    fast.bridge.close(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('close() hung on a parked socket')), 2000)),
  ])
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2000, `close() returned in ${elapsed} ms`)
  await streaming
  agent.destroy()
})

test('real tool registry advertises wait default true, mandatory monitoring instructions, and blocks on omitted wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-e2e-real-'))
  const logger = quietLogger()
  const config = normalizeConfig({ port: 0, customInstructions: 'Operator: keep output short.' }).config
  let waitCalls = 0
  const ctx = createMockContext({
    logger,
    services: {
      sessionController: {
        state: async () => ({ cursor: 5, active: false, running: false, queue: [], pendingInput: [] }),
        prompt: async () => ({ accepted: true }),
        wait: async () => {
          waitCalls += 1
          return {
            reason: 'idle',
            state: { cursor: 7, active: false, running: false, queue: [], pendingInput: [] },
            output: { records: [], truncated: false },
          }
        },
        events: async () => ({ cursor: 7, hasMore: false, records: [] }),
        modelCatalog: async () => ({ default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] }),
      },
    },
  })
  const gate = createInteractionGate({ ctx, config, logger, statePath: join(dir, 'state.json') })
  const life = new AbortController()
  const ops = createOps({ ctx, config, gate, logger, life })
  const registry = createToolRegistry({ ops, gate, config, logger })
  const protocol = createMcpProtocol({ registry, logger, customInstructions: config.customInstructions })
  const bridge = createHttpBridge({ config, registry, protocol, token: TOKEN, instanceId: 'real-reg', logger })
  const endpoint = await bridge.start()
  const base = `http://127.0.0.1:${endpoint.port}`

  try {
    const { sessionId, result: init } = await initialize(base)
    assert.equal(init.serverInfo.version, '1.3.0')
    assert.match(init.instructions, /wait: true/)
    assert.match(init.instructions, /dsh_wait_session/)
    assert.match(init.instructions, /turnSettled: false/)
    assert.match(init.instructions, /CRITICAL SESSION HYGIENE RULE/)
    assert.match(init.instructions, /OPERATOR CUSTOM INSTRUCTIONS:\nOperator: keep output short\.$/)

    const listed = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { sessionId })
    const sendTool = listed.json.result.tools.find((tool) => tool.name === 'dsh_send_message')
    assert.equal(sendTool.inputSchema.properties.wait.default, true)
    const createTool = listed.json.result.tools.find((tool) => tool.name === 'dsh_create_session')
    assert.match(createTool.description, /^SESSION HYGIENE RULE/)
    assert.equal(createTool.inputSchema.properties.ephemeral.type, 'boolean')

    const capabilities = await rpc(
      base,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dsh_list_capabilities', arguments: {} } },
      { sessionId },
    )
    assert.equal(capabilities.json.result.structuredContent.callerGuidelines, 'Operator: keep output short.')

    const called = await rpc(
      base,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsh_send_message', arguments: { sessionId: 's1', text: 'hi' } } },
      { sessionId },
    )
    assert.equal(called.json.result.isError, false)
    assert.equal(waitCalls, 1)
    assert.equal(called.json.result.structuredContent.reason, 'idle')
    assert.equal(called.json.result.structuredContent.turnSettled, true)
  } finally {
    life.abort()
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
