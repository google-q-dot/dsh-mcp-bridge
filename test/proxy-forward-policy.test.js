import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'

/**
 * Forwarding policy of the stdio proxy: a waiting tool must outlive its own budget, and a
 * `tools/call` whose outcome is unknown must never be replayed — a duplicated
 * `dsh_send_message` would appear twice in the user's session.
 */

const TOKEN = 'b'.repeat(64)
const PROXY = new URL('../bin/dsh-mcp-stdio.mjs', import.meta.url).pathname

const cleanup = []
after(async () => {
  for (const fn of cleanup.reverse()) await fn()
})

/** A fake MCP endpoint with per-tool behaviour and a request counter. */
async function startFakeBridge({ tools = {}, dropFirstToolsList = false } = {}) {
  const counts = new Map()
  let listAttempts = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const sessionId = req.headers['mcp-session-id']
      const send = (status, value, headers = {}) => {
        const text = value === undefined ? '' : JSON.stringify(value)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers })
        res.end(text)
      }
      const reply = (id, result, headers = {}) => send(200, { jsonrpc: '2.0', id, result }, headers)

      if (body.method === 'ping') return reply(body.id, {})
      if (body.method === 'initialize') {
        return reply(body.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false }, resources: {} },
          serverInfo: { name: 'fake-bridge', version: 'test' },
        }, { 'mcp-session-id': 'fake-session' })
      }
      if (body.method === 'notifications/initialized') return send(202)
      if (body.method === 'tools/list') {
        listAttempts += 1
        if (dropFirstToolsList && listAttempts === 1) {
          // Simulate a stale keep-alive socket dying under a read-only request.
          req.socket.destroy()
          return
        }
        if (!sessionId) return send(404, { error: 'no session' })
        return reply(body.id, { tools: Object.keys(tools).map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) })
      }
      if (body.method === 'tools/call') {
        if (!sessionId) return send(404, { error: 'no session' })
        const name = body.params?.name
        const key = `${name}:${body.id}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
        const behaviour = tools[name]
        if (behaviour === undefined) return send(400, { error: `unknown tool ${name}` })
        return behaviour({
          attempt: counts.get(key),
          id: body.id,
          body,
          reply: (result) => reply(body.id, result),
          reject: (status) => send(status, { error: 'scripted' }),
        })
      }
      return send(405, { error: `unhandled ${body.method}` })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  cleanup.push(async () => {
    await new Promise((resolve) => server.close(resolve))
  })
  return { url: `http://127.0.0.1:${port}/mcp`, port, counts, listAttempts: () => listAttempts, countOf: (name) => [...counts.entries()].filter(([key]) => key.startsWith(`${name}:`)).reduce((total, [, n]) => total + n, 0) }
}

/** Spawn the proxy against a temp DSH_HOME holding a discovery file. */
async function startProxy({ url, env = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'proxy-policy-'))
  const discovery = join(home, 'mcp-bridge.json')
  writeFileSync(discovery, JSON.stringify({ version: 1, pid: process.pid, instanceId: 'policy', host: '127.0.0.1', port: new URL(url).port, url, token: TOKEN, startedAt: new Date().toISOString(), running: true }))
  chmodSync(discovery, 0o600)

  const child = spawn(process.execPath, [PROXY], { env: { ...process.env, DSH_HOME: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const stderr = []
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()))

  const pending = new Map()
  let nextId = 1
  const notifications = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, timer } = pending.get(message.id)
      clearTimeout(timer)
      pending.delete(message.id)
      resolve(message)
      return
    }
    if (typeof message.method === 'string') notifications.push(message.method)
  })

  const stop = async () => {
    child.stdin.end()
    await Promise.race([new Promise((resolve) => child.on('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 2000))])
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    rmSync(home, { recursive: true, force: true })
  }
  cleanup.push(stop)

  const request = (method, params) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`proxy did not answer ${method} within 10s; stderr: ${stderr.join('')}`))
      }, 10000)
      pending.set(id, { resolve, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  // Wait until the handshake has produced a usable initialize.
  const handshake = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.ok(handshake.result, `proxy must complete initialize: ${stderr.join('')}`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  return { child, request, stop, stderr: () => stderr.join(''), notifications }
}

test('a waiting tool outlives the default request timeout', async () => {
  const bridge = await startFakeBridge({
    tools: {
      dsh_send_message: ({ reply }) => setTimeout(() => reply({ content: [{ type: 'text', text: '{"reason":"idle"}' }], isError: false }), 400),
    },
  })
  // 150 ms proxy timeout: without deriving the budget from timeoutMs this call would fail.
  const proxy = await startProxy({ url: bridge.url, env: { DSH_MCP_REQUEST_TIMEOUT_MS: '150' } })
  const started = Date.now()
  const answer = await proxy.request('tools/call', { name: 'dsh_send_message', arguments: { sessionId: 's', text: 'hi', wait: true, timeoutMs: 5000 } })
  const elapsed = Date.now() - started
  assert.equal(answer.error, undefined, `expected a result, got ${JSON.stringify(answer.error)}`)
  assert.match(answer.result.content[0].text, /idle/)
  assert.ok(elapsed >= 350, `the proxy waited for the slow call (${elapsed} ms)`)
  assert.equal(bridge.countOf('dsh_send_message'), 1, 'exactly one forward')
})

test('a timed-out tools/call is reported, never replayed', async () => {
  const bridge = await startFakeBridge({
    tools: {
      // Not a waiting tool, so no derived budget: the proxy's own timeout wins.
      slow_tool: ({ reply }) => setTimeout(() => reply({ content: [{ type: 'text', text: 'late' }] }), 900),
    },
  })
  const proxy = await startProxy({ url: bridge.url, env: { DSH_MCP_REQUEST_TIMEOUT_MS: '120' } })
  const answer = await proxy.request('tools/call', { name: 'slow_tool', arguments: {} })
  assert.ok(answer.error, 'a timed-out call must answer with an error')
  assert.equal(answer.error.code, -32002)
  assert.match(answer.error.message, /NOT retried/)
  assert.equal(bridge.countOf('slow_tool'), 1, 'the call must not be re-sent after the timeout')
  // Give any would-be reconnect + flush time to happen and re-assert.
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(bridge.countOf('slow_tool'), 1, 'still exactly one forward after the reconnect window')
})

test('an expired transport session is replayed once (nothing ran)', async () => {
  const bridge = await startFakeBridge({
    tools: {
      echo: ({ attempt, reply, reject }) => {
        if (attempt === 1) return reject(404)
        return reply({ content: [{ type: 'text', text: '{"ok":true}' }], isError: false })
      },
    },
  })
  const proxy = await startProxy({ url: bridge.url })
  const answer = await proxy.request('tools/call', { name: 'echo', arguments: {} })
  assert.equal(answer.error, undefined, `404 must recover, got ${JSON.stringify(answer.error)}`)
  assert.match(answer.result.content[0].text, /ok/)
  assert.equal(bridge.countOf('echo'), 2, 'one rejected forward plus one replay after re-initialize')
})

test('a credential rejection is terminal and not retried', async () => {
  const bridge = await startFakeBridge({
    tools: {
      echo: ({ reject }) => reject(401),
    },
  })
  const proxy = await startProxy({ url: bridge.url })
  const answer = await proxy.request('tools/call', { name: 'echo', arguments: {} })
  assert.equal(answer.error?.code, -32001)
  assert.match(answer.error.message, /rejected/)
  assert.equal(bridge.countOf('echo'), 1)
})
test('a reset on a read-only request reconnects at once instead of parking it', async () => {
  const bridge = await startFakeBridge({ dropFirstToolsList: true, tools: { echo: ({ reply }) => reply({ content: [{ type: 'text', text: 'ok' }] }) } })
  const proxy = await startProxy({ url: bridge.url })
  const started = Date.now()
  const answer = await proxy.request('tools/list')
  const elapsed = Date.now() - started
  assert.equal(answer.error, undefined, `expected a tools list, got ${JSON.stringify(answer.error)}: ${proxy.stderr()}`)
  assert.ok(answer.result.tools.some((tool) => tool.name === 'echo'))
  assert.equal(bridge.listAttempts(), 2, 'the killed request is forwarded again after the reconnect')
  // The offline grace window is 10 s; a reconnect-and-flush answers far sooner.
  assert.ok(elapsed < 6000, `answered in ${elapsed} ms, so it did not wait for the grace window`)
})
