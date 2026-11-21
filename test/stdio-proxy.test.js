'use strict';
/**
 * test/stdio-proxy.test.js — behaviour tests for bin/dsh-mcp-stdio.mjs
 *
 * Uses only `node --test` + `node:assert/strict` and Node built-ins. A fake loopback MCP
 * endpoint (JSON and SSE flavours) implements the bridge HTTP contract; the proxy is
 * spawned as a real child process and driven over stdin/stdout, exactly like an external
 * MCP client (Antigravity / Claude Code / Codex / Cursor) would drive it.
 *
 * The file deliberately loads built-ins through `process.getBuiltinModule` so it works
 * whether the surrounding package.json declares "type": "module" or not.
 */

const loadBuiltin = (id) => {
  if (typeof process.getBuiltinModule === 'function') return process.getBuiltinModule(id);
  return require(id); // eslint-disable-line no-undef
};

const testModule = loadBuiltin('node:test');
const test = typeof testModule === 'function' ? testModule : testModule.test;
const assert = loadBuiltin('node:assert/strict');
const http = loadBuiltin('node:http');
const fs = loadBuiltin('node:fs');
const os = loadBuiltin('node:os');
const path = loadBuiltin('node:path');
const childProcess = loadBuiltin('node:child_process');

const { spawn } = childProcess;

const OFFLINE_MESSAGE =
  'DeepSeek Harness Desktop is not running or the MCP Bridge plugin is not active';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const FAKE_TOOL = {
  name: 'fake_echo',
  title: 'Fake Echo',
  description: 'Echoes the supplied text back to the caller.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
};

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

function resolveProxyPath() {
  const candidates = [];
  if (typeof __dirname === 'string') {
    candidates.push(path.resolve(__dirname, '..', 'bin', 'dsh-mcp-stdio.mjs'));
  }
  if (process.argv[1]) {
    candidates.push(path.resolve(path.dirname(process.argv[1]), '..', 'bin', 'dsh-mcp-stdio.mjs'));
  }
  let cursor = process.cwd();
  for (let depth = 0; depth < 4; depth += 1) {
    candidates.push(path.join(cursor, 'bin', 'dsh-mcp-stdio.mjs'));
    cursor = path.dirname(cursor);
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next one */
    }
  }
  throw new Error(
    `cannot locate bin/dsh-mcp-stdio.mjs; looked at:\n${candidates.join('\n')}`,
  );
}

const PROXY_PATH = resolveProxyPath();

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function sameId(left, right) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left === null || right === null) return false;
  return String(left) === String(right);
}

function cleanEnv(overrides) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'DSH_HOME' || key.startsWith('DSH_MCP_')) delete env[key];
  }
  return { ...env, ...overrides };
}

// ---------------------------------------------------------------------------
// fake MCP HTTP endpoint
// ---------------------------------------------------------------------------

function createFakeMcpServer(config = {}) {
  const token = config.token ?? 'fake-token';
  const useSse = Boolean(config.sse);
  // A stricter bridge variant that refuses even a session-less `ping`; the proxy must still
  // treat the endpoint as reachable and fall back on the MCP handshake.
  const requireSessionForPing = Boolean(config.requireSessionForPing);
  // Lets a tools/call stay in flight long enough to be interrupted by shutdown.
  const slowToolsCallMs = Number(config.slowToolsCallMs || 0);
  const serverName = config.serverName ?? (useSse ? 'fake-mcp-sse-server' : 'fake-mcp-server');

  const record = {
    requests: [],
    sessions: new Set(),
    notifications: [],
    unauthorized: 0,
    sessionCounter: 0,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    // Per-request context; assigned in the 'end' handler and read by the reply helpers
    // below (both live in this per-request closure).
    let entry = null;
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let json = null;
      if (bodyText.trim()) {
        try {
          json = JSON.parse(bodyText);
        } catch {
          json = null;
        }
      }
      entry = {
        httpMethod: req.method || 'GET',
        path: req.url || '',
        headers: req.headers,
        bodyText,
        json,
        jsonrpcMethod: json && typeof json.method === 'string' ? json.method : null,
        status: null,
      };
      record.requests.push(entry);
      handle(entry);
    });

    function sendJson(status, payload, extraHeaders = {}) {
      entry.status = status;
      const body = payload === undefined ? '' : JSON.stringify(payload);
      const headers = { ...extraHeaders };
      if (body) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(body));
      }
      try {
        res.writeHead(status, headers);
        res.end(body);
      } catch {
        /* the proxy may have hung up already */
      }
    }

    function sendSse(status, payloads, extraHeaders = {}) {
      entry.status = status;
      try {
        res.writeHead(status, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          ...extraHeaders,
        });
        for (const payload of payloads) {
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
      } catch {
        /* the proxy may have hung up already */
      }
    }

    function respondRpc(payload, extraHeaders = {}) {
      if (useSse) {
        // An unrelated notification frame first: the proxy must match by id and ignore it.
        sendSse(
          200,
          [
            {
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken: 'unrelated-progress', progress: 1 },
            },
            payload,
          ],
          extraHeaders,
        );
      } else {
        sendJson(200, payload, extraHeaders);
      }
    }

    function handle(entry) {
      const jsonMessage = entry.json;

      if (!(entry.path === '/mcp' || entry.path.startsWith('/mcp?'))) {
        return sendJson(404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32004, message: `unknown path ${entry.path}` },
        });
      }

      const authorization = String(entry.headers.authorization || '');
      if (authorization !== `Bearer ${token}`) {
        record.unauthorized += 1;
        return sendJson(
          401,
          {
            jsonrpc: '2.0',
            id: jsonMessage && jsonMessage.id !== undefined ? jsonMessage.id : null,
            error: { code: -32001, message: 'Unauthorized' },
          },
          { 'www-authenticate': 'Bearer' },
        );
      }

      if (entry.httpMethod === 'DELETE') {
        const sessionId = entry.headers['mcp-session-id'];
        if (sessionId && record.sessions.delete(String(sessionId))) {
          entry.status = 204;
          try {
            res.writeHead(204);
            res.end();
          } catch {
            /* ignore */
          }
          return;
        }
        return sendJson(404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32002, message: 'unknown session' },
        });
      }

      if (entry.httpMethod !== 'POST') {
        return sendJson(405, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32005, message: 'method not allowed' },
        });
      }

      if (!jsonMessage || typeof jsonMessage !== 'object' || Array.isArray(jsonMessage)) {
        return sendJson(400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
      }

      if (!Object.prototype.hasOwnProperty.call(jsonMessage, 'id')) {
        record.notifications.push(entry.jsonrpcMethod);
        entry.status = 202;
        try {
          res.writeHead(202);
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }

      const requestSession = entry.headers['mcp-session-id'];
      // `ping` is the liveness probe and `initialize` is what creates the session, so
      // neither may require one (the contract forbids a session header on the first
      // initialize).
      const needsSession =
        entry.jsonrpcMethod !== 'initialize' &&
        !(entry.jsonrpcMethod === 'ping' && !requireSessionForPing);

      if (needsSession) {
        if (!requestSession) {
          return sendJson(400, {
            jsonrpc: '2.0',
            id: jsonMessage.id,
            error: { code: -32003, message: 'missing mcp-session-id' },
          });
        }
        if (!record.sessions.has(String(requestSession))) {
          return sendJson(404, {
            jsonrpc: '2.0',
            id: jsonMessage.id,
            error: { code: -32002, message: 'unknown session' },
          });
        }
      }

      switch (entry.jsonrpcMethod) {
        case 'initialize': {
          record.sessionCounter += 1;
          const sessionId = `sess-${record.sessionCounter}-${Math.random()
            .toString(16)
            .slice(2, 10)}`;
          record.sessions.add(sessionId);
          const requested = jsonMessage.params && jsonMessage.params.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
            ? requested
            : '2025-06-18';
          return respondRpc(
            {
              jsonrpc: '2.0',
              id: jsonMessage.id,
              result: {
                protocolVersion,
                capabilities: { tools: { listChanged: true }, resources: {} },
                serverInfo: { name: serverName, version: '9.9.9' },
                instructions: 'fake bridge instructions',
              },
            },
            { 'mcp-session-id': sessionId },
          );
        }

        case 'ping':
          return respondRpc({ jsonrpc: '2.0', id: jsonMessage.id, result: {} });

        case 'tools/list':
          return respondRpc({ jsonrpc: '2.0', id: jsonMessage.id, result: { tools: [FAKE_TOOL] } });

        case 'tools/call': {
          const name = jsonMessage.params && jsonMessage.params.name;
          if (name !== FAKE_TOOL.name) {
            return respondRpc({
              jsonrpc: '2.0',
              id: jsonMessage.id,
              error: { code: -32602, message: `unknown tool: ${String(name)}` },
            });
          }
          const rawText = jsonMessage.params && jsonMessage.params.arguments
            ? jsonMessage.params.arguments.text
            : '';
          const text = rawText === undefined || rawText === null ? '' : String(rawText);
          const result = {
            jsonrpc: '2.0',
            id: jsonMessage.id,
            result: {
              content: [{ type: 'text', text: `echo:${text}` }],
              structuredContent: { echo: text },
              isError: false,
            },
          };
          if (slowToolsCallMs > 0) {
            const timer = setTimeout(() => respondRpc(result), slowToolsCallMs);
            if (typeof timer.unref === 'function') timer.unref();
            return undefined;
          }
          return respondRpc(result);
        }

        case 'resources/list':
          return respondRpc({
            jsonrpc: '2.0',
            id: jsonMessage.id,
            result: {
              resources: [
                {
                  uri: 'fake://demo',
                  name: 'demo',
                  mimeType: 'text/plain',
                  description: 'fake resource',
                },
              ],
            },
          });

        case 'resources/read':
          return respondRpc({
            jsonrpc: '2.0',
            id: jsonMessage.id,
            result: {
              contents: [
                { uri: 'fake://demo', mimeType: 'text/plain', text: 'fake resource body' },
              ],
            },
          });

        case 'prompts/list':
          return respondRpc({ jsonrpc: '2.0', id: jsonMessage.id, result: { prompts: [] } });

        default:
          return respondRpc({
            jsonrpc: '2.0',
            id: jsonMessage.id,
            error: { code: -32601, message: `Method not found: ${String(entry.jsonrpcMethod)}` },
          });
      }
    }
  });

  return {
    record,
    token,
    server,
    get port() {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : null;
    },
    get url() {
      const address = server.address();
      if (!address || typeof address !== 'object') return null;
      return `http://127.0.0.1:${address.port}/mcp`;
    },
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', onError);
          resolve(server.address().port);
        });
      });
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const timer = setTimeout(done, 2000);
        if (typeof timer.unref === 'function') timer.unref();
        server.close(() => {
          clearTimeout(timer);
          done();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// temporary DSH home + discovery file
// ---------------------------------------------------------------------------

async function createDshHome(discovery) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-mcp-stdio-'));
  const file = path.join(dir, 'mcp-bridge.json');

  const write = async (patch = {}) => {
    let port = discovery.port;
    if (port === undefined) {
      try {
        port = Number(new URL(discovery.url).port);
      } catch {
        port = 0;
      }
    }
    const payload = {
      version: 1,
      pid: process.pid,
      instanceId: 'test-instance',
      dshVersion: '0.0.0-test',
      host: '127.0.0.1',
      port,
      url: discovery.url,
      token: discovery.token ?? null,
      startedAt: new Date().toISOString(),
      running: true,
      ...patch,
    };
    await fs.promises.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return payload;
  };

  await write();
  const stat = await fs.promises.stat(file);

  return {
    dir,
    file,
    write,
    mode: stat.mode & 0o777,
    async remove() {
      await fs.promises.rm(dir, { recursive: true, force: true });
    },
  };
}

async function reservePort() {
  const probe = http.createServer((req, res) => {
    res.writeHead(503);
    res.end();
  });
  const port = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve(probe.address().port));
  });
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Bind the fake server, re-pointing the discovery file if the reserved port got taken. */
async function startFakeServerAt(server, home, token, preferredPort) {
  let port = preferredPort;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await server.listen(port);
    } catch {
      port = await reservePort();
      await home.write({ port, url: `http://127.0.0.1:${port}/mcp`, token });
    }
  }
  throw new Error('could not bind the fake MCP server to a free port');
}

// ---------------------------------------------------------------------------
// proxy client harness (stdin/stdout driver)
// ---------------------------------------------------------------------------

function createProxyClient(env) {
  const child = spawn(process.execPath, [PROXY_PATH], {
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const messages = [];
  const rawLines = [];
  const parseErrors = [];
  const blankLines = [];
  const waiters = [];
  let stdoutBuffer = '';
  let stderrText = '';
  let exitInfo = null;
  let resolveExit = null;

  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const flushWaiters = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      const found = messages.find(waiter.predicate);
      if (found) {
        waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(found);
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    for (;;) {
      const newline = stdoutBuffer.indexOf('\n');
      if (newline === -1) break;
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.trim() === '') {
        blankLines.push(line);
        continue;
      }
      rawLines.push(line);
      try {
        messages.push(JSON.parse(line));
        flushWaiters();
      } catch {
        parseErrors.push(line);
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrText += chunk;
  });

  child.stdin.on('error', () => {});
  child.on('error', () => {});

  child.on('exit', (code, signal) => {
    exitInfo = { code, signal };
    resolveExit(exitInfo);
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(
          `${waiter.label}: proxy exited before replying (code=${code}, signal=${signal})\n` +
            `stderr:\n${stderrText}`,
        ),
      );
    }
  });

  const send = (message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const sendRaw = (text) => {
    child.stdin.write(text);
  };

  const waitFor = (predicate, timeoutMs, label) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (exitInfo) {
      return Promise.reject(
        new Error(`${label}: proxy already exited (${JSON.stringify(exitInfo)})\nstderr:\n${stderrText}`),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.timer === timer);
        if (index !== -1) waiters.splice(index, 1);
        reject(
          new Error(
            `${label}: timed out after ${timeoutMs}ms\n` +
              `frames so far:\n${rawLines.join('\n')}\n` +
              `stderr:\n${stderrText}`,
          ),
        );
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      waiters.push({ predicate, timer, resolve, reject, label });
    });
  };

  const request = (id, method, params, timeoutMs = 12000) => {
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    send(message);
    return waitFor(
      (candidate) =>
        sameId(candidate.id, id) && (candidate.result !== undefined || candidate.error !== undefined),
      timeoutMs,
      `${method}#${String(id)}`,
    );
  };

  const dispose = async (mode = 'eof') => {
    if (exitInfo) return exitInfo;

    if (mode === 'sigterm') {
      child.kill('SIGTERM');
    } else {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
    }

    let info = await Promise.race([exitPromise, delay(2000).then(() => null)]);
    if (!info) {
      child.kill('SIGTERM');
      info = await Promise.race([exitPromise, delay(3000).then(() => null)]);
    }
    if (!info) {
      child.kill('SIGKILL');
      info = await Promise.race([exitPromise, delay(1000).then(() => null)]);
    }
    return info;
  };

  return {
    child,
    messages,
    rawLines,
    parseErrors,
    blankLines,
    send,
    sendRaw,
    request,
    waitFor,
    dispose,
    alive: () => exitInfo === null,
    get stderr() {
      return stderrText;
    },
    get exitInfo() {
      return exitInfo;
    },
  };
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test('forwards initialize / tools/list / tools/call and keeps stdout frame-pure', { timeout: 40000 }, async (t) => {
  const server = createFakeMcpServer({ token: 'json-token' });
  const port = await server.listen(0);
  const home = await createDshHome({
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'json-token',
  });
  const client = createProxyClient({ DSH_HOME: home.dir });

  t.after(async () => {
    await client.dispose('eof');
    await server.close();
    await home.remove();
  });

  assert.equal(home.mode, 0o600, 'discovery file must be written with 0600');

  // --- initialize ---------------------------------------------------------
  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.equal(init.id, 1, 'numeric ids must be preserved exactly');
  assert.ok(init.result, `initialize must succeed: ${JSON.stringify(init)}`);
  assert.equal(init.result.protocolVersion, '2025-03-26', 'supported client version is echoed');
  assert.equal(init.result.serverInfo.name, 'fake-mcp-server', 'serverInfo comes from the fake bridge');
  assert.equal(init.result.serverInfo.version, '9.9.9');
  assert.equal(init.result.capabilities.tools.listChanged, true);
  assert.equal(init.error, undefined);

  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // --- tools/list ---------------------------------------------------------
  const list = await client.request('tools-1', 'tools/list', {});
  assert.equal(list.id, 'tools-1', 'string ids must be preserved exactly');
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['fake_echo']);

  // --- tools/call (payload contains a newline: framing must stay one-line) --
  const call = await client.request(2, 'tools/call', {
    name: 'fake_echo',
    arguments: { text: 'hello\nworld' },
  });
  assert.equal(call.result.content[0].text, 'echo:hello\nworld');
  assert.equal(call.result.isError, false);

  // --- framing ------------------------------------------------------------
  assert.deepEqual(client.parseErrors, [], 'every stdout line must be a JSON-RPC frame');
  assert.deepEqual(client.blankLines, [], 'stdout must never contain blank lines');
  assert.equal(client.rawLines.length, client.messages.length);
  for (const message of client.messages) {
    assert.equal(message.jsonrpc, '2.0');
  }
  const callLine = client.rawLines.find((line) => {
    try {
      return JSON.parse(line).id === 2;
    } catch {
      return false;
    }
  });
  assert.ok(callLine, 'the tools/call reply must arrive as its own line');
  assert.ok(!callLine.includes('\n'), 'one JSON-RPC message per line');
  assert.ok(
    callLine.includes('hello\\nworld'),
    'newlines inside payloads must stay JSON-escaped, not literal',
  );

  // --- HTTP contract as observed by the fake bridge -----------------------
  const requests = server.record.requests;
  const probe = requests.find(
    (entry) => entry.jsonrpcMethod === 'ping' && entry.json && entry.json.id === '__probe__',
  );
  assert.ok(probe, 'the proxy must probe with {"id":"__probe__","method":"ping"}');
  assert.equal(probe.headers['mcp-session-id'], undefined, 'the probe carries no session id');

  const handshake = requests.find((entry) => entry.jsonrpcMethod === 'initialize');
  assert.ok(handshake, 'the proxy must initialize its own upstream session');
  assert.equal(handshake.status, 200);
  assert.equal(
    handshake.headers['mcp-session-id'],
    undefined,
    'the first initialize must not send mcp-session-id',
  );
  assert.ok(SUPPORTED_PROTOCOLS.includes(handshake.json.params.protocolVersion));

  const initialized = requests.find((entry) => entry.jsonrpcMethod === 'notifications/initialized');
  assert.ok(initialized, 'notifications/initialized must be forwarded upstream');
  assert.equal(initialized.status, 202, 'notifications must be answered with 202');

  assert.equal(server.record.sessions.size, 1, 'exactly one upstream session is created');
  const upstreamSessionId = [...server.record.sessions][0];

  const listRequest = requests.find((entry) => entry.jsonrpcMethod === 'tools/list');
  assert.ok(listRequest);
  assert.equal(listRequest.headers['mcp-session-id'], upstreamSessionId);
  assert.ok(
    SUPPORTED_PROTOCOLS.includes(listRequest.headers['mcp-protocol-version']),
    'MCP-Protocol-Version must be sent once a protocol is negotiated',
  );
  assert.equal(listRequest.headers['content-type'], 'application/json');
  assert.match(String(listRequest.headers.accept), /application\/json/);
  assert.match(String(listRequest.headers.accept), /text\/event-stream/);
  assert.equal(listRequest.headers.authorization, 'Bearer json-token');
  assert.equal(server.record.unauthorized, 0);

  // --- clean shutdown: session DELETE + exit 0 ---------------------------
  const exitInfo = await client.dispose('sigterm');
  assert.ok(exitInfo, 'the proxy must exit on SIGTERM');
  assert.equal(exitInfo.code, 0, `clean exit expected; stderr=${client.stderr}`);

  const deletion = server.record.requests.find((entry) => entry.httpMethod === 'DELETE');
  assert.ok(deletion, 'the proxy must DELETE its session on shutdown');
  assert.equal(deletion.headers['mcp-session-id'], upstreamSessionId);
});

test('handles text/event-stream replies and ignores unrelated SSE frames', { timeout: 40000 }, async (t) => {
  const server = createFakeMcpServer({ token: 'sse-token', sse: true });
  const port = await server.listen(0);
  const home = await createDshHome({
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'sse-token',
  });
  const client = createProxyClient({ DSH_HOME: home.dir });

  t.after(async () => {
    await client.dispose('eof');
    await server.close();
    await home.remove();
  });

  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.ok(init.result, `initialize must succeed: ${JSON.stringify(init)}`);
  assert.equal(init.result.serverInfo.name, 'fake-mcp-sse-server');
  assert.equal(init.result.instructions, 'fake bridge instructions');

  const list = await client.request('sse-list', 'tools/list', {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['fake_echo']);

  const call = await client.request('sse-call', 'tools/call', {
    name: 'fake_echo',
    arguments: { text: 'over-sse' },
  });
  assert.equal(call.result.content[0].text, 'echo:over-sse');

  const resources = await client.request('sse-resources', 'resources/read', { uri: 'fake://demo' });
  assert.equal(resources.result.contents[0].text, 'fake resource body');

  // The unrelated `notifications/progress` frame the fake server emits must never leak.
  assert.equal(
    client.messages.some((message) => message.method === 'notifications/progress'),
    false,
    'unrelated SSE frames must not be forwarded to stdout',
  );
  assert.deepEqual(client.parseErrors, []);
  assert.equal(client.blankLines.length, 0);

  // The session id from the SSE initialize response header must be reused.
  const sseListRequest = server.record.requests.find((entry) => entry.jsonrpcMethod === 'tools/list');
  assert.ok(sseListRequest);
  assert.equal([...server.record.sessions][0], sseListRequest.headers['mcp-session-id']);
});

test('survives a rejected token: stays alive and answers locally', { timeout: 40000 }, async (t) => {
  const server = createFakeMcpServer({ token: 'correct-token' });
  const port = await server.listen(0);
  const home = await createDshHome({
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'wrong-token',
  });
  const client = createProxyClient({
    DSH_HOME: home.dir,
    DSH_MCP_RECONNECT_BASE_MS: '120',
    DSH_MCP_RECONNECT_CAP_MS: '400',
    DSH_MCP_OFFLINE_GRACE_MS: '500',
  });

  t.after(async () => {
    await client.dispose('eof');
    await server.close();
    await home.remove();
  });

  const init = await client.request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.ok(init.result, `initialize must still answer offline: ${JSON.stringify(init)}`);
  assert.equal(init.result.serverInfo.name, 'dsh-mcp-bridge');
  assert.equal(init.result.serverInfo.version, '1.1.0');
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true }, resources: {} });
  assert.match(String(init.result.instructions), /not running or the MCP Bridge plugin is inactive/);

  const list = await client.request(2, 'tools/list', {});
  assert.deepEqual(list.result, { tools: [] });

  const ping = await client.request(3, 'ping');
  assert.deepEqual(ping.result, {});

  const call = await client.request(4, 'tools/call', { name: 'fake_echo', arguments: { text: 'x' } });
  assert.deepEqual(call.error, { code: -32000, message: OFFLINE_MESSAGE });

  const read = await client.request(5, 'resources/read', { uri: 'fake://demo' });
  assert.deepEqual(read.error, { code: -32000, message: OFFLINE_MESSAGE });

  assert.equal(client.alive(), true, 'a rejected token must not kill the proxy');
  assert.ok(server.record.unauthorized >= 1, 'the fake bridge must have rejected the token');
  assert.match(client.stderr, /401/, `stderr should explain the 401; got:\n${client.stderr}`);
});

test('goes offline, then announces list_changed and serves tools once the bridge appears', { timeout: 45000 }, async (t) => {
  const token = 'late-token';
  const reserved = await reservePort();
  const home = await createDshHome({
    port: reserved,
    url: `http://127.0.0.1:${reserved}/mcp`,
    token,
  });
  const client = createProxyClient({
    DSH_HOME: home.dir,
    DSH_MCP_RECONNECT_BASE_MS: '120',
    DSH_MCP_RECONNECT_CAP_MS: '500',
    DSH_MCP_OFFLINE_GRACE_MS: '400',
    DSH_MCP_CONNECT_SETTLE_MS: '400',
  });

  let fakeServer = null;

  t.after(async () => {
    await client.dispose('eof');
    if (fakeServer) await fakeServer.close();
    await home.remove();
  });

  // --- phase 1: nothing is listening on the discovered port ---------------
  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.equal(init.result.serverInfo.name, 'dsh-mcp-bridge');
  assert.match(String(init.result.instructions), /not running or the MCP Bridge plugin is inactive/);

  const list = await client.request(2, 'tools/list', {});
  assert.deepEqual(list.result, { tools: [] }, 'offline tools/list must be empty, not an error');

  const call = await client.request(3, 'tools/call', { name: 'fake_echo', arguments: { text: 'x' } });
  assert.deepEqual(call.error, { code: -32000, message: OFFLINE_MESSAGE });

  assert.equal(client.alive(), true, 'the proxy must stay alive while the app is down');

  // --- phase 2: the desktop app "starts" --------------------------------
  fakeServer = createFakeMcpServer({ token, serverName: 'late-mcp-server' });
  await startFakeServerAt(fakeServer, home, token, reserved);

  await client.waitFor(
    (message) => message.method === 'notifications/tools/list_changed',
    15000,
    'notifications/tools/list_changed',
  );
  await client.waitFor(
    (message) => message.method === 'notifications/resources/list_changed',
    15000,
    'notifications/resources/list_changed',
  );

  const onlineList = await client.request('after-connect', 'tools/list', {});
  assert.deepEqual(
    onlineList.result.tools.map((tool) => tool.name),
    ['fake_echo'],
    'tools must become available after the bridge comes up',
  );

  const onlineCall = await client.request('after-call', 'tools/call', {
    name: 'fake_echo',
    arguments: { text: 'back-online' },
  });
  assert.equal(onlineCall.result.content[0].text, 'echo:back-online');

  // The client's initialize was answered offline, so a second initialize keeps working.
  const reinit = await client.request('reinit', 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.equal(reinit.result.serverInfo.name, 'late-mcp-server');
  assert.equal(reinit.result.protocolVersion, '2025-03-26');

  assert.deepEqual(client.parseErrors, []);
});
test('treats a bridge that refuses a session-less ping as reachable', { timeout: 40000 }, async (t) => {
  // Some bridges answer the liveness probe with 404/400 ("no session yet") while being
  // perfectly healthy; the proxy must fall through to the MCP handshake instead of
  // staying offline forever.
  const server = createFakeMcpServer({ token: 'strict-token', requireSessionForPing: true });
  const port = await server.listen(0);
  const home = await createDshHome({
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'strict-token',
  });
  const client = createProxyClient({
    DSH_HOME: home.dir,
    DSH_MCP_RECONNECT_BASE_MS: '120',
    DSH_MCP_RECONNECT_CAP_MS: '400',
    DSH_MCP_OFFLINE_GRACE_MS: '800',
  });

  t.after(async () => {
    await client.dispose('eof');
    await server.close();
    await home.remove();
  });

  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });
  assert.equal(
    init.result.serverInfo.name,
    'fake-mcp-server',
    `proxy must connect despite a 4xx probe; stderr:\n${client.stderr}`,
  );

  const list = await client.request(2, 'tools/list', {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), ['fake_echo']);

  const probe = server.record.requests.find(
    (entry) => entry.jsonrpcMethod === 'ping' && entry.json && entry.json.id === '__probe__',
  );
  assert.ok(probe, 'the proxy still probes first');
  assert.ok(
    probe.status === 400 || probe.status === 404,
    `the fake bridge must reject the session-less probe (got ${probe.status})`,
  );
  assert.ok(server.record.sessions.size >= 1);
});

test('answers an in-flight request before exiting on shutdown', { timeout: 40000 }, async (t) => {
  // Contract: "Never leave the client hanging on a request — answer all pending request
  // ids with an error before exit". Here the tool call is still in flight when SIGTERM
  // arrives.
  const server = createFakeMcpServer({ token: 'slow-token', slowToolsCallMs: 8000 });
  const port = await server.listen(0);
  const home = await createDshHome({
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'slow-token',
  });
  const client = createProxyClient({ DSH_HOME: home.dir });

  t.after(async () => {
    await client.dispose('eof');
    await server.close();
    await home.remove();
  });

  await client.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-proxy-test', version: '0.0.1' },
  });

  // Fire and forget: this request is deliberately still open when we shut down.
  client.send({
    jsonrpc: '2.0',
    id: 'in-flight',
    method: 'tools/call',
    params: { name: 'fake_echo', arguments: { text: 'slow' } },
  });
  await delay(150); // let it reach the fake bridge

  const exitInfo = await client.dispose('sigterm');
  assert.ok(exitInfo, 'the proxy must exit');
  assert.equal(exitInfo.code, 0, `clean exit expected; stderr=${client.stderr}`);

  const answered = client.messages.find((message) => sameId(message.id, 'in-flight'));
  assert.ok(answered, `the in-flight request must be answered; frames=${client.rawLines.join(' | ')}`);
  assert.ok(answered.error || answered.result, 'the answer must be a result or an error');
  assert.deepEqual(client.parseErrors, []);
});
