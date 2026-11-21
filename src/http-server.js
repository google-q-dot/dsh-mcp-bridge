/**
 * Loopback Streamable HTTP transport for the MCP bridge.
 *
 * Security posture (it is a process-controlling endpoint, so this part is
 * deliberately strict):
 *
 * - **Loopback only.** The listener binds `127.0.0.1`; the config layer already
 *   refuses anything else.
 * - **Host header allowlist.** A DNS-rebinding page can make a browser send our
 *   address to `127.0.0.1` while the `Host` header names the attacker's domain,
 *   so a request whose `Host` is not `127.0.0.1:<port>`/`localhost:<port>` is
 *   rejected. A present `Origin` must be one of our own origins.
 * - **Bearer token.** 32 random bytes, compared with `timingSafeEqual`.
 * - **Bounded bodies.** Oversized request bodies are refused, not buffered.
 *
 * Transport semantics follow MCP's Streamable HTTP rules: `POST /mcp` carries
 * JSON-RPC and answers `application/json` (or, for a request that runs longer
 * than the grace window, a `text/event-stream` with keep-alive comments);
 * `GET /mcp` is not offered (405); `DELETE /mcp` ends a session.
 *
 * @module @local/dsh-mcp-bridge/src/http-server
 */

import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

import { SUPPORTED_PROTOCOL_VERSIONS } from './mcp-server.js'

/** Maximum accepted JSON-RPC body (base64 images are the large case). */
const MAX_BODY_BYTES = 32 * 1024 * 1024

/** Idle sessions are dropped after this long. */
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000

/** How long a POST may run before the response switches to an SSE stream. */
const STREAM_GRACE_MS = 8000

/** SSE keep-alive interval. */
const HEARTBEAT_MS = 15_000

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers })
  res.end(body)
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers })
  res.end(text)
}

/**
 * Read a request body with a hard size cap.
 *
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<Buffer>} the body bytes.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Build the HTTP bridge (not yet listening).
 *
 * @param {object} options - dependencies.
 * @param {object} options.config - normalized plugin config.
 * @param {{tools: object[], resources: object[], callTool: Function, readResource: Function}} options.registry - MCP tool catalog.
 * @param {{handleMessage: Function, session: Function, serverInfo: object}} options.protocol - MCP protocol handler.
 * @param {string} options.token - bearer token.
 * @param {string} options.instanceId - this process instance.
 * @param {{info: Function, warn: Function, error: Function}} options.logger - host logger.
 * @returns {object} the bridge.
 */
export function createHttpBridge({ config, registry, protocol, token, instanceId, logger, streamGraceMs = STREAM_GRACE_MS }) {
  /** @type {Map<string, {id: string, protocolVersion: string, initialized: boolean, lastUsed: number}>} */
  const sessions = new Map()
  /** @type {Map<string, {res: import('node:http').ServerResponse, heartbeat: NodeJS.Timeout}>} */
  const notificationStreams = new Map()
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  let boundPort = 0
  let server

  const startedAt = Date.now()

  function hostAllowed(req) {
    const host = req.headers.host
    if (typeof host !== 'string') return false
    const plain = host.trim().toLowerCase()
    return plain === `127.0.0.1:${boundPort}` || plain === `localhost:${boundPort}` || plain === `[::1]:${boundPort}`
  }

  function originAllowed(req) {
    const origin = req.headers.origin
    if (origin === undefined) return true
    if (typeof origin !== 'string') return false
    const allowed = [`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]
    return allowed.includes(origin.trim().toLowerCase())
  }

  function authorized(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
    if (match === null) return false
    const given = Buffer.from(match[1], 'utf8')
    const expected = Buffer.from(token, 'utf8')
    if (given.length !== expected.length) return false
    return timingSafeEqual(given, expected)
  }

  function pruneSessions() {
    const cutoff = Date.now() - SESSION_IDLE_MS
    for (const [id, session] of sessions) {
      if (session.lastUsed < cutoff) sessions.delete(id)
    }
  }

  /**
   * A response writer that can switch to an SSE stream mid-flight.
   *
   * A `dsh_send_message` with a long wait easily outlives a client's HTTP
   * timeout. When the caller accepts `text/event-stream`, the response becomes
   * one SSE stream after a grace period, kept alive with comment frames, and
   * delivers the JSON-RPC response in a single `message` event — which is
   * exactly what the Streamable HTTP transport allows.
   */
  function createResponder(res, { sseAllowed, headers }) {
    let mode = null
    let heartbeat
    let finished = false
    const grace = setTimeout(() => {
      if (finished || mode !== null) return
      if (!sseAllowed) return
      mode = 'sse'
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        ...headers,
      })
      res.write(': bridge connected, request in progress\n\n')
      heartbeat = setInterval(() => {
        if (!finished) res.write(': keep-alive\n\n')
      }, HEARTBEAT_MS)
      heartbeat.unref?.()
    }, streamGraceMs)
    grace.unref?.()

    function cleanup() {
      finished = true
      clearTimeout(grace)
      if (heartbeat !== undefined) clearInterval(heartbeat)
    }

    res.on('close', cleanup)

    return {
      /** Deliver a JSON-RPC response payload (single object or batch array). */
      send(value) {
        if (finished) return
        cleanup()
        if (mode === 'sse') {
          res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)
          res.end()
          return
        }
        sendJson(res, 200, value, headers)
      },
      /** Deliver an HTTP-level error (never used for JSON-RPC-level errors). */
      fail(status, message, extraHeaders = {}) {
        if (finished) return
        cleanup()
        if (mode === 'sse') {
          res.end()
          return
        }
        sendText(res, status, message, extraHeaders)
      },
      /** Deliver `202 Accepted` for a body that carried only notifications. */
      accepted() {
        if (finished) return
        cleanup()
        if (mode === 'sse') {
          res.write(': accepted\n\n')
          res.end()
          return
        }
        res.writeHead(202, { ...headers })
        res.end()
      },
      cleanup,
    }
  }

  async function handlePost(req, res) {
    if (!authorized(req)) {
      sendText(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' })
      return
    }
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.includes('application/json')) {
      sendText(res, 415, 'expected application/json')
      return
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      sendText(res, error?.code === 'BODY_TOO_LARGE' ? 413 : 400, error?.message ?? 'cannot read body')
      return
    }
    let payload
    try {
      payload = JSON.parse(body.toString('utf8'))
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }

    const messages = Array.isArray(payload) ? payload : [payload]
    if (messages.length === 0 || messages.some((message) => typeof message !== 'object' || message === null)) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
      return
    }

    // Streamable HTTP: after initialization the client sends the negotiated
    // revision on every request, and a server that cannot speak it must answer
    // 400 rather than guess. A missing header is legal (older clients sent none).
    const requestedProtocol = req.headers['mcp-protocol-version']
    if (typeof requestedProtocol === 'string' && requestedProtocol !== '' && !SUPPORTED_PROTOCOL_VERSIONS.includes(requestedProtocol)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `unsupported MCP-Protocol-Version ${requestedProtocol}; supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}` },
      })
      return
    }

    const headerSessionId = req.headers['mcp-session-id']
    const hasInitialize = messages.some((message) => message?.method === 'initialize')
    let session
    let assignedSessionId

    if (hasInitialize) {
      // A fresh initialize always starts a fresh transport session; a client
      // that re-initializes on an old id is politely given a new one.
      pruneSessions()
      session = protocol.session()
      session.id = randomUUID()
      session.lastUsed = Date.now()
      sessions.set(session.id, session)
      assignedSessionId = session.id
    } else if (typeof headerSessionId === 'string' && headerSessionId !== '') {
      session = sessions.get(headerSessionId)
      if (session === undefined) {
        sendText(res, 404, 'unknown or expired session', { 'mcp-session-id': headerSessionId })
        return
      }
      session.lastUsed = Date.now()
      assignedSessionId = session.id
    } else {
      // Stateless request (no transport session): answered, but nothing is
      // remembered. Keeps simple clients working.
      session = protocol.session()
      assignedSessionId = undefined
    }

    const accept = String(req.headers.accept ?? '')
    const headers = assignedSessionId === undefined ? {} : { 'mcp-session-id': assignedSessionId }
    const responder = createResponder(res, { sseAllowed: accept.includes('text/event-stream'), headers })

    const responses = []
    try {
      for (const message of messages) {
        const response = await protocol.handleMessage(message, session)
        if (response !== undefined) responses.push(response)
      }
    } catch (error) {
      logger.error?.('mcp-bridge: dispatch failed: %s', error?.stack ?? error?.message ?? String(error))
      responder.send({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } })
      return
    }

    if (responses.length === 0) {
      responder.accepted()
      return
    }
    responder.send(Array.isArray(payload) ? responses : responses[0])
  }

  function handleDelete(req, res) {
    if (!authorized(req)) {
      sendText(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' })
      return
    }
    const sessionId = req.headers['mcp-session-id']
    if (typeof sessionId === 'string' && sessionId !== '') {
      sessions.delete(sessionId)
      const stream = notificationStreams.get(sessionId)
      if (stream !== undefined) {
        clearInterval(stream.heartbeat)
        notificationStreams.delete(sessionId)
        stream.res.end()
      }
    }
    sendJson(res, 200, { ok: true, sessions: sessions.size })
  }

  /**
   * Server-initiated SSE stream for MCP notifications.
   *
   * Streamable HTTP lets a client open `GET /mcp` and receive notifications
   * here. The bridge has one event worth publishing: the optional workflow
   * service appeared or disappeared, so `tools/list` changed.
   */
  function handleGet(req, res) {
    if (!authorized(req)) {
      sendText(res, 401, 'unauthorized', { 'www-authenticate': 'Bearer' })
      return
    }
    const sessionId = req.headers['mcp-session-id']
    if (typeof sessionId !== 'string' || sessionId === '' || !sessions.has(sessionId)) {
      sendText(res, 404, 'unknown or expired session', { 'mcp-session-id': String(sessionId ?? '') })
      return
    }
    const accept = String(req.headers.accept ?? '')
    if (!accept.includes('text/event-stream')) {
      sendText(res, 406, 'GET /mcp requires Accept: text/event-stream')
      return
    }
    const previous = notificationStreams.get(sessionId)
    if (previous !== undefined) {
      clearInterval(previous.heartbeat)
      previous.res.end()
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'mcp-session-id': sessionId,
    })
    res.write(': bridge notification stream\n\n')
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n')
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
    notificationStreams.set(sessionId, { res, heartbeat })
    res.on('close', () => {
      clearInterval(heartbeat)
      if (notificationStreams.get(sessionId)?.res === res) notificationStreams.delete(sessionId)
    })
  }

  function handleHealth(req, res) {
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      instanceId,
      port: boundPort,
      sessions: sessions.size,
      uptimeMs: Date.now() - startedAt,
      server: protocol.serverInfo,
    })
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort || 80}`)
    const path = url.pathname

    if (!hostAllowed(req)) {
      sendText(res, 403, 'forbidden host')
      return
    }
    if (!originAllowed(req)) {
      sendText(res, 403, 'forbidden origin')
      return
    }

    if (path === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' })
        return
      }
      handleHealth(req, res)
      return
    }

    if (path !== '/mcp' && path !== '/mcp/') {
      sendText(res, 404, 'not found')
      return
    }

    switch (req.method) {
      case 'POST':
        await handlePost(req, res)
        return
      case 'DELETE':
        handleDelete(req, res)
        return
      case 'OPTIONS':
        res.writeHead(204, { allow: 'POST, GET, DELETE, OPTIONS', 'content-length': '0' })
        res.end()
        return
      case 'GET':
        handleGet(req, res)
        return
      case 'HEAD':
        sendText(res, 405, 'HEAD is not supported on the notification stream', { allow: 'POST, GET, DELETE, OPTIONS' })
        return
      default:
        sendText(res, 405, 'method not allowed', { allow: 'POST, GET, DELETE, OPTIONS' })
    }
  }

  return {
    /**
     * Bind the listener.
     *
     * @returns {Promise<{port: number, host: string, url: string}>} the bound endpoint.
     */
    async start() {
      server = createServer((req, res) => {
        route(req, res).catch((error) => {
          logger.error?.('mcp-bridge: unhandled request failure: %s', error?.stack ?? String(error))
          if (!res.headersSent) sendText(res, 500, 'internal error')
          else res.end()
        })
      })
      server.on('connection', (socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      server.on('clientError', (error, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        logger.warn?.('mcp-bridge: client error: %s', error?.message ?? String(error))
      })
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        server.once('error', onError)
        server.listen(config.port, config.host, () => {
          server.removeListener('error', onError)
          resolve()
        })
      })
      boundPort = server.address().port
      return { port: boundPort, host: config.host, url: `http://${config.host}:${boundPort}/mcp` }
    },

    /** @returns {number} the bound port (`0` before `start()`). */
    get port() {
      return boundPort
    },

    /** @returns {number} live transport sessions. */
    get sessionCount() {
      return sessions.size
    },

    /** @returns {number} open server-notification streams. */
    get notificationStreamCount() {
      return notificationStreams.size
    },

    /**
     * Publish one JSON-RPC notification to every open GET stream.
     *
     * @param {string} method - e.g. `notifications/tools/list_changed`.
     * @param {object} [params] - notification params.
     * @returns {number} how many streams accepted the frame.
     */
    notify(method, params) {
      const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n\n`
      let sent = 0
      for (const { res } of notificationStreams.values()) {
        if (res.writableEnded) continue
        try {
          res.write(frame)
          sent += 1
        } catch {
          /* the stream closed between the check and the write */
        }
      }
      return sent
    },

    /** Announce a `tools/list` change (optional workflow service loaded/unloaded). */
    notifyToolsChanged() {
      return this.notify('notifications/tools/list_changed')
    },

    /**
     * Stop listening and drop every connection.
     *
     * `server.close()` only stops accepting and then waits for the sockets to end on their
     * own, which an idle keep-alive connection or an open SSE stream will not do. The
     * sockets are therefore destroyed immediately after asking the server to close, so the
     * callback — and with it a plugin unload — cannot hang on a parked client.
     */
    async close() {
      for (const { res, heartbeat } of notificationStreams.values()) {
        clearInterval(heartbeat)
        try {
          res.end()
        } catch {
          /* already closed */
        }
      }
      notificationStreams.clear()
      for (const session of sessions.values()) session.initialized = false
      sessions.clear()
      if (server === undefined) return
      const closed = new Promise((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await closed
      server = undefined
    },
  }
}