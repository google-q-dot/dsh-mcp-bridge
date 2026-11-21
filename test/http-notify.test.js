/**
 * The server-side MCP notification channel: an initialized session that opens
 * `GET /mcp` with `Accept: text/event-stream` receives `tools/list_changed`
 * frames when the optional workflow service appears or disappears.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createHttpBridge } from '../src/http-server.js'
import { createMcpProtocol } from '../src/mcp-server.js'
import { quietLogger } from './helpers.js'

const TOKEN = 'n'.repeat(32)

test('GET /mcp streams notifications/tools/list_changed to an initialized session', async () => {
  const registry = { tools: [], resources: [], resourceTemplates: [], callTool: async () => ({}), readResource: async () => ({}) }
  const protocol = createMcpProtocol({ registry, logger: quietLogger() })
  const bridge = createHttpBridge({
    config: { host: '127.0.0.1', port: 0 },
    registry,
    protocol,
    token: TOKEN,
    instanceId: 'http-notify-test',
    logger: quietLogger(),
    streamGraceMs: 1,
  })
  const { port } = await bridge.start()
  const base = `http://127.0.0.1:${port}/mcp`
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  try {
    const missing = await fetch(base, { method: 'GET', headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' } })
    assert.equal(missing.status, 404, 'a notification stream needs a session')

    const init = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    const sessionId = init.headers.get('mcp-session-id')
    assert.ok(sessionId)

    const wrongAccept = await fetch(base, { method: 'GET', headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId, accept: 'application/json' } })
    assert.equal(wrongAccept.status, 406)

    const stream = await fetch(base, {
      method: 'GET',
      headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId, accept: 'text/event-stream' },
    })
    assert.equal(stream.status, 200)
    assert.match(stream.headers.get('content-type'), /text\/event-stream/)
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    assert.match(decoder.decode((await reader.read()).value), /bridge notification stream/)
    assert.equal(bridge.notificationStreamCount, 1)

    assert.equal(bridge.notifyToolsChanged(), 1)
    const frame = decoder.decode((await reader.read()).value)
    assert.match(frame, /event: message/)
    assert.match(frame, /notifications\/tools\/list_changed/)
    await reader.cancel()
  } finally {
    await bridge.close()
  }
  assert.equal(bridge.notificationStreamCount, 0)
})
