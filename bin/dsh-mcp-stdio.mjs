#!/usr/bin/env node
/**
 * dsh-mcp-stdio.mjs — stdio ⇄ HTTP MCP proxy for the DeepSeek Harness MCP Bridge.
 *
 * An external MCP client (Antigravity / Claude Code / Codex / Cursor) launches this
 * file as its `command`. It speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and
 * transparently forwards every request to the loopback HTTP MCP endpoint published by
 * the running DeepSeek Harness desktop app (`~/.dsh/mcp-bridge.json`).
 *
 * Contract highlights:
 *   - stdout carries ONLY MCP JSON-RPC frames (one compact JSON object per line).
 *     Every diagnostic goes to stderr.
 *   - `initialize` is answered locally (from the upstream handshake result when the
 *     bridge is reachable, from a static "offline" description otherwise), because this
 *     proxy owns the upstream MCP session and must survive app restarts transparently.
 *   - Everything else (`tools/list`, `tools/call`, `resources/*`, `prompts/*`, ...) is
 *     forwarded verbatim, so tool schemas live in the plugin and are never hardcoded.
 *   - While disconnected the process stays alive and answers locally; a background
 *     reconnect loop re-reads discovery on every attempt with exponential backoff.
 *
 * Only Node.js built-in modules are used (node:http/https/os/fs/path/readline/process).
 *
 * Deliberate resolutions where the wire contract is silent:
 *   - The proxy owns exactly one upstream MCP session. It performs its own `initialize`
 *     (+ `notifications/initialized`) after connecting and answers the *client's*
 *     `initialize` from that handshake result (serverInfo/capabilities/instructions are
 *     preserved), which is what makes reconnect-after-restart transparent. Forwarding the
 *     client's initialize verbatim would make re-initialization after a 404 impossible.
 *   - The liveness probe accepts 200/202 (documented) plus session-related 4xx from a
 *     bridge that refuses a session-less `ping`; the handshake is the real arbiter.
 *   - While the bridge is down, `prompts/list` and `resources/templates/list` also get an
 *     empty list rather than an error, matching `tools/list`/`resources/list`.
 *   - A request is only replayed after a reconnect when replaying cannot duplicate a side
 *     effect. `tools/call` is not in that set: if its outcome is unknown (timeout, reset,
 *     5xx) the caller gets an explicit error instead of a silently repeated prompt, because
 *     a `dsh_send_message` that ran twice appears twice in the user's session.
 *
 * Environment knobs (all optional, defaults are the documented behaviour):
 *   DSH_HOME                  - DSH home directory (default `~/.dsh`)
 *   DSH_MCP_URL/DSH_MCP_TOKEN - endpoint/token without a discovery file
 *   DSH_MCP_DEBUG             - "1" for verbose stderr logging
 *   DSH_MCP_RECONNECT_BASE_MS - first backoff delay (default 500)
 *   DSH_MCP_RECONNECT_CAP_MS  - backoff cap (default 15000)
 *   DSH_MCP_OFFLINE_GRACE_MS  - bounded re-send window for failed in-flight requests (10000)
 *   DSH_MCP_CONNECT_SETTLE_MS - how long a request waits for an in-flight connect (3000)
 *   DSH_MCP_PROBE_TIMEOUT_MS  - probe / notification timeout (5000)
 *   DSH_MCP_REQUEST_TIMEOUT_MS- forwarded request timeout (60000); a waiting tool
 *                               (dsh_send_message / dsh_wait_session) gets its own
 *                               timeoutMs plus a margin instead
 *   DSH_MCP_MAX_FORWARD_TIMEOUT_MS - ceiling for that derived timeout (900000)
 *   DSH_MCP_DELETE_TIMEOUT_MS - best-effort session DELETE on shutdown (800)
 */

import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import process from 'node:process';

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

const SERVER_NAME = 'dsh-mcp-bridge';
const SERVER_VERSION = '1.0.1';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const OFFLINE_ERROR_CODE = -32000;
const OFFLINE_ERROR_MESSAGE =
  'DeepSeek Harness Desktop is not running or the MCP Bridge plugin is not active';
const OFFLINE_INSTRUCTIONS =
  'DeepSeek Harness Desktop is not running or the MCP Bridge plugin is inactive. ' +
  'This proxy reconnects automatically; tools appear once the app is up.';

const PROBE_ID = '__probe__';
const HANDSHAKE_ID = '__handshake_initialize__';

/**
 * HTTP statuses that prove the endpoint is reachable. 200/202 are the documented "alive"
 * answers; the 4xx family is included because a bridge may reject a session-less `ping`
 * while still being perfectly healthy. 401/403 are handled separately as auth problems.
 */
const PROBE_ALIVE_STATUSES = new Set([200, 202, 204, 400, 404, 405, 406, 409, 415, 422, 429]);

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DISCOVERY_FILE_NAME = 'mcp-bridge.json';

// ---------------------------------------------------------------------------
// logging / tiny helpers
// ---------------------------------------------------------------------------

let lastDiagnostic = '';

function log(...args) {
  try {
    console.error('[dsh-mcp-stdio]', ...args);
  } catch {
    /* stderr is gone; nothing sane left to do */
  }
}

/** Log a line, collapsing an immediately repeated identical line (retry loops). */
function logDiag(message) {
  const text = String(message);
  if (text === lastDiagnostic) return;
  lastDiagnostic = text;
  log(text);
}

function describeError(err) {
  if (!err) return 'unknown error';
  const code = err.code ? `${err.code}: ` : '';
  return `${code}${err.message || String(err)}`;
}

function softError(message, code, cause) {
  const err = new Error(message);
  if (code) err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function sameId(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  return String(a) === String(b);
}

function idKey(id) {
  return `${typeof id}:${String(id)}`;
}

function headerValue(headers, name) {
  if (!headers) return null;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) return raw.length ? String(raw[0]) : null;
  return String(raw);
}

function snippet(text, max = 240) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function pickProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
}

// ---------------------------------------------------------------------------
// configuration / discovery
// ---------------------------------------------------------------------------

const cli = { url: null, token: null };

const options = {
  reconnectBaseMs: envNumber('DSH_MCP_RECONNECT_BASE_MS', 500),
  reconnectCapMs: envNumber('DSH_MCP_RECONNECT_CAP_MS', 15000),
  offlineGraceMs: envNumber('DSH_MCP_OFFLINE_GRACE_MS', 10000),
  connectSettleMs: envNumber('DSH_MCP_CONNECT_SETTLE_MS', 3000),
  probeTimeoutMs: envNumber('DSH_MCP_PROBE_TIMEOUT_MS', 5000),
  requestTimeoutMs: envNumber('DSH_MCP_REQUEST_TIMEOUT_MS', 60000),
  maxForwardTimeoutMs: envNumber('DSH_MCP_MAX_FORWARD_TIMEOUT_MS', 900000),
  deleteTimeoutMs: envNumber('DSH_MCP_DELETE_TIMEOUT_MS', 800),
  debug: process.env.DSH_MCP_DEBUG === '1' || process.env.DSH_MCP_DEBUG === 'true',
};

function dshHomeDirectory() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.dsh');
}

function discoveryFilePath() {
  return path.join(dshHomeDirectory(), DISCOVERY_FILE_NAME);
}

let lastDiscoveryProblem = '';

/**
 * Read the discovery file. Deliberately NOT cached: the desktop app rewrites it on every
 * start (new port / new token), so every reconnect attempt must look again.
 */
function readDiscovery() {
  const file = discoveryFilePath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      const note = `no discovery file at ${file} yet`;
      if (note !== lastDiscoveryProblem) {
        lastDiscoveryProblem = note;
        logDiag(note);
      }
      return null;
    }
    const note = `cannot read discovery file ${file}: ${describeError(err)}`;
    if (note !== lastDiscoveryProblem) {
      lastDiscoveryProblem = note;
      logDiag(note);
    }
    return null;
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    const note = `discovery file ${file} is not valid JSON: ${describeError(err)}`;
    if (note !== lastDiscoveryProblem) {
      lastDiscoveryProblem = note;
      logDiag(note);
    }
    return null;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  let url = typeof data.url === 'string' && data.url.trim() ? data.url.trim() : null;
  if (!url) {
    // Tolerate a discovery file that only carries host/port (schema says `url`).
    const host = typeof data.host === 'string' && data.host ? data.host : '127.0.0.1';
    const port = Number(data.port);
    if (Number.isFinite(port) && port > 0) url = `http://${host}:${port}/mcp`;
  }
  if (!url) return null;

  return {
    file,
    url,
    token: typeof data.token === 'string' && data.token ? data.token : null,
    running: data.running,
    pid: data.pid,
    instanceId: data.instanceId,
  };
}

/**
 * Endpoint resolution priority: CLI flags > environment > discovery file.
 * Fields resolve independently, so `--token` may override only the token.
 */
function resolveEndpoint() {
  const discovery = readDiscovery();
  const url = cli.url || process.env.DSH_MCP_URL || (discovery && discovery.url) || null;
  const token = cli.token || process.env.DSH_MCP_TOKEN || (discovery && discovery.token) || null;
  let source = 'discovery file';
  if (cli.url || cli.token) source = 'cli flags';
  else if (process.env.DSH_MCP_URL || process.env.DSH_MCP_TOKEN) source = 'environment';
  if (!discovery) source = cli.url || process.env.DSH_MCP_URL ? source : 'none';
  return { url, token, source, discovery };
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

const activeRequests = new Set();

/**
 * Perform one HTTP round trip against the MCP endpoint.
 *
 * Resolves (never rejects for HTTP status codes) with:
 *   { status, headers, messages: <parsed JSON-RPC messages>, text: <raw body> }
 *
 * SSE responses are parsed incrementally and the promise settles as soon as a message
 * matching `matchId` shows up, so a server that keeps the stream open cannot hang us.
 */
function httpCall(rawUrl, callOptions = {}) {
  const {
    method = 'POST',
    token = null,
    sessionId = null,
    protocolVersion = null,
    payload,
    matchId,
    timeoutMs = options.requestTimeoutMs,
  } = callOptions;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(String(rawUrl));
    } catch {
      reject(softError(`invalid endpoint URL: ${rawUrl}`, 'EINVALIDURL'));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(softError(`unsupported endpoint protocol: ${target.protocol}`, 'EINVALIDURL'));
      return;
    }

    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const headers = { accept: 'application/json, text/event-stream' };

    let bodyBuffer = null;
    if (payload !== undefined && method !== 'DELETE') {
      bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(bodyBuffer.length);
    }
    if (token) headers.authorization = `Bearer ${token}`;
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;

    let req;
    try {
      req = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
      });
    } catch (err) {
      reject(softError(`cannot create ${method} request: ${describeError(err)}`, 'EREQUEST', err));
      return;
    }

    activeRequests.add(req);
    let settled = false;
    let timer = null;
    const messages = [];
    let text = '';

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      activeRequests.delete(req);
      try {
        req.destroy();
      } catch {
        /* already gone */
      }
      if (err) reject(err);
      else resolve(value);
    };

    timer = setTimeout(() => {
      finish(softError(`${method} ${target.href} timed out after ${timeoutMs}ms`, 'ETIMEDOUT'));
    }, Math.max(1, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    /** Push one parsed JSON-RPC message (or array of them); true when matchId was hit. */
    const pushMessages = (parsed) => {
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        messages.push(item);
        if (matchId !== undefined && sameId(item.id, matchId)) return true;
      }
      return false;
    };

    const extractSseData = (frame) =>
      frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');

    req.on('error', (err) => {
      finish(softError(`${method} ${target.href} failed: ${err.message}`, err.code || 'EREQUEST', err));
    });

    req.on('response', (res) => {
      const status = res.statusCode || 0;
      const responseHeaders = res.headers || {};
      const contentType = String(responseHeaders['content-type'] || '');
      res.setEncoding('utf8');
      res.on('error', (err) => {
        finish(softError(`response stream error: ${err.message}`, err.code || 'ESTREAM', err));
      });

      if (contentType.includes('text/event-stream')) {
        let pending = '';
        res.on('data', (chunk) => {
          if (settled) return;
          pending += chunk;
          if (pending.length > MAX_BODY_BYTES) {
            finish(softError('SSE response exceeded the size limit', 'ETOOLARGE'));
            return;
          }
          for (;;) {
            const separator = /\r?\n\r?\n/.exec(pending);
            if (!separator) break;
            const frame = pending.slice(0, separator.index);
            pending = pending.slice(separator.index + separator[0].length);
            const dataText = extractSseData(frame);
            if (!dataText.trim()) continue;
            let parsed;
            try {
              parsed = JSON.parse(dataText);
            } catch {
              continue; // unrelated/partial frame
            }
            if (pushMessages(parsed)) {
              finish(null, { status, headers: responseHeaders, messages, text });
              return;
            }
          }
        });
        res.on('end', () => {
          if (!settled && pending.trim()) {
            const dataText = extractSseData(pending);
            if (dataText.trim()) {
              try {
                pushMessages(JSON.parse(dataText));
              } catch {
                /* ignore trailing garbage */
              }
            }
          }
          finish(null, { status, headers: responseHeaders, messages, text });
        });
        return;
      }

      res.on('data', (chunk) => {
        if (settled) return;
        text += chunk;
        if (text.length > MAX_BODY_BYTES) {
          finish(softError('response exceeded the size limit', 'ETOOLARGE'));
        }
      });
      res.on('end', () => {
        if (text.trim()) {
          try {
            pushMessages(JSON.parse(text));
          } catch {
            /* non JSON body (e.g. a plain-text error page) */
          }
        }
        finish(null, { status, headers: responseHeaders, messages, text });
      });
    });

    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

/** Pick the JSON-RPC reply belonging to `id` out of a parsed body. */
function pickMessage(messages, id) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (sameId(message.id, id)) return message;
  }
  if (messages.length === 1) {
    const only = messages[0];
    if (
      only &&
      typeof only === 'object' &&
      only.id === undefined &&
      (only.result !== undefined || only.error !== undefined)
    ) {
      return only;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// proxy state
// ---------------------------------------------------------------------------

const state = {
  // endpoint
  url: null,
  token: null,
  discoveryFile: discoveryFilePath(),

  // upstream session
  sessionId: null,
  protocolVersion: null,
  upstreamInitResult: null,
  connected: false,

  // client facts
  clientInitialized: false,
  clientProtocolVersion: null,

  // lifecycle
  connecting: null,
  retryTimer: null,
  attempt: 0,
  everConnected: false,
  needListChanged: false,
  closing: false,
  pending: new Map(), // idKey -> { msg, timer }
};

const offlineLogged = new Set();

// ---------------------------------------------------------------------------
// stdout framing
// ---------------------------------------------------------------------------

let exitRequested = false;

function writeFrame(message) {
  if (exitRequested) return;
  let line;
  try {
    line = JSON.stringify(message);
  } catch (err) {
    log(`cannot serialize frame: ${describeError(err)}`);
    return;
  }
  try {
    process.stdout.write(`${line}\n`);
  } catch (err) {
    log(`stdout write failed: ${describeError(err)}`);
  }
}

function replyError(message, code, text) {
  writeFrame({
    jsonrpc: '2.0',
    id: message && 'id' in message ? message.id : null,
    error: { code, message: text },
  });
}

// ---------------------------------------------------------------------------
// offline answers
// ---------------------------------------------------------------------------

function offlineInitializeResult(requestedVersion) {
  return {
    protocolVersion: pickProtocolVersion(requestedVersion),
    capabilities: { tools: { listChanged: true }, resources: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions: OFFLINE_INSTRUCTIONS,
  };
}

function mergeCapabilities(caps) {
  const base = caps && typeof caps === 'object' && !Array.isArray(caps) ? { ...caps } : {};
  const tools = base.tools && typeof base.tools === 'object' ? { ...base.tools } : {};
  tools.listChanged = true;
  base.tools = tools;
  if (!base.resources || typeof base.resources !== 'object') base.resources = {};
  return base;
}

function onlineInitializeResult(requestedVersion) {
  const upstream =
    state.upstreamInitResult && typeof state.upstreamInitResult === 'object'
      ? state.upstreamInitResult
      : {};
  const result = {
    protocolVersion: pickProtocolVersion(requestedVersion),
    capabilities: mergeCapabilities(upstream.capabilities),
    serverInfo:
      upstream.serverInfo && typeof upstream.serverInfo === 'object'
        ? upstream.serverInfo
        : { name: SERVER_NAME, version: SERVER_VERSION },
  };
  if (typeof upstream.instructions === 'string') result.instructions = upstream.instructions;
  return result;
}

function offlineResponse(message) {
  const id = message.id;
  const method = String(message.method || '');
  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: offlineInitializeResult(message.params && message.params.protocolVersion),
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: [] } };
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: OFFLINE_ERROR_CODE, message: OFFLINE_ERROR_MESSAGE },
      };
  }
}

function respondOffline(message) {
  const method = String(message.method || '');
  if (!offlineLogged.has(method)) {
    offlineLogged.add(method);
    logDiag(`bridge unavailable — answering ${method} locally`);
  }
  writeFrame(offlineResponse(message));
}

// ---------------------------------------------------------------------------
// reconnect machinery
// ---------------------------------------------------------------------------

function nextBackoffDelay() {
  const exponent = Math.min(state.attempt, 12);
  const raw = options.reconnectBaseMs * 2 ** exponent;
  const capped = Math.min(options.reconnectCapMs, raw);
  const jitter = 0.8 + Math.random() * 0.4; // ±20%
  state.attempt += 1;
  return Math.max(50, Math.round(capped * jitter));
}

function scheduleReconnect(delayOverride) {
  if (state.closing || state.retryTimer || state.connecting) return;
  const delay = delayOverride === undefined ? nextBackoffDelay() : Math.max(0, delayOverride);
  const timer = setTimeout(() => {
    state.retryTimer = null;
    void runConnectAttempt();
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  state.retryTimer = timer;
}

async function probeEndpoint(endpoint) {
  try {
    const response = await httpCall(endpoint.url, {
      method: 'POST',
      token: endpoint.token,
      payload: { jsonrpc: '2.0', id: PROBE_ID, method: 'ping' },
      matchId: PROBE_ID,
      timeoutMs: options.probeTimeoutMs,
    });
    return response;
  } catch (err) {
    logDiag(`probe failed: ${describeError(err)}`);
    return null;
  }
}

async function handshake(endpoint) {
  const requestedVersion =
    state.clientProtocolVersion || state.protocolVersion || DEFAULT_PROTOCOL_VERSION;
  let response;
  try {
    response = await httpCall(endpoint.url, {
      method: 'POST',
      token: endpoint.token,
      payload: {
        jsonrpc: '2.0',
        id: HANDSHAKE_ID,
        method: 'initialize',
        params: {
          protocolVersion: requestedVersion,
          capabilities: {},
          clientInfo: { name: 'dsh-mcp-stdio-proxy', version: SERVER_VERSION },
        },
      },
      matchId: HANDSHAKE_ID,
      timeoutMs: options.requestTimeoutMs,
    });
  } catch (err) {
    logDiag(`initialize failed: ${describeError(err)}`);
    return null;
  }

  if (response.status === 401) {
    logDiag('initialize rejected with HTTP 401 (bridge token mismatch)');
    return null;
  }
  if (response.status === 404) {
    logDiag('initialize rejected with HTTP 404 (MCP session endpoint unknown)');
    return null;
  }
  if (response.status !== 200 && response.status !== 202) {
    logDiag(
      `initialize failed: HTTP ${response.status} ${snippet(response.text)}`.trim(),
    );
    return null;
  }

  const message = pickMessage(response.messages, HANDSHAKE_ID);
  if (!message || !message.result || typeof message.result !== 'object') {
    logDiag(`initialize returned no usable result (HTTP ${response.status})`);
    return null;
  }

  const sessionId = headerValue(response.headers, 'mcp-session-id');
  const negotiated =
    typeof message.result.protocolVersion === 'string'
      ? message.result.protocolVersion
      : requestedVersion;

  state.sessionId = sessionId || null;
  state.protocolVersion = negotiated;
  state.upstreamInitResult = message.result;
  return message.result;
}

async function notifyUpstreamInitialized(endpoint) {
  try {
    const response = await httpCall(endpoint.url, {
      method: 'POST',
      token: endpoint.token,
      sessionId: state.sessionId,
      protocolVersion: state.protocolVersion,
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
      timeoutMs: options.probeTimeoutMs,
    });
    if (response.status >= 300) {
      logDiag(`notifications/initialized got HTTP ${response.status}`);
    }
  } catch (err) {
    logDiag(`notifications/initialized failed: ${describeError(err)}`);
  }
}

async function connectOnce() {
  const endpoint = resolveEndpoint();
  if (!endpoint.url) {
    logDiag(
      `no MCP endpoint configured (waiting for --url, DSH_MCP_URL, or ${state.discoveryFile})`,
    );
    return false;
  }

  state.url = endpoint.url;
  state.token = endpoint.token;

  const probe = await probeEndpoint(endpoint);
  if (state.closing) return false;
  if (!probe) return false;

  if (probe.status === 401 || probe.status === 403) {
    logDiag(
      `probe rejected with HTTP ${probe.status} (bridge token/host mismatch from ` +
        `${endpoint.source}); the app is up but refuses our credentials — ` +
        'retrying with fresh discovery',
    );
    return false;
  }
  // 200/202 is the documented "alive" answer. A bridge that insists on a real MCP session
  // before it will answer even `ping` replies 4xx instead; that still proves the endpoint
  // is up, and the handshake below is the real arbiter. Connection errors and 5xx are not.
  if (!PROBE_ALIVE_STATUSES.has(probe.status)) {
    logDiag(
      `probe got HTTP ${probe.status} from ${endpoint.url} ${snippet(probe.text)}`.trim(),
    );
    return false;
  }
  if (probe.status !== 200 && probe.status !== 202) {
    logDiag(
      `probe answered HTTP ${probe.status} (endpoint reachable, no session yet) — ` +
        'continuing with the MCP handshake',
    );
  }

  const initResult = await handshake(endpoint);
  if (state.closing) return false;
  if (!initResult) return false;

  await notifyUpstreamInitialized(endpoint);
  if (state.closing) return false;

  state.connected = true;
  state.attempt = 0;
  offlineLogged.clear();
  lastDiagnostic = '';

  const isReconnect = state.everConnected || state.clientInitialized;
  state.everConnected = true;

  log(
    `connected to ${endpoint.url} (${endpoint.source})` +
      `${state.sessionId ? `, session ${String(state.sessionId).slice(0, 12)}…` : ''}` +
      `, protocol ${state.protocolVersion}`,
  );

  if (isReconnect) {
    state.needListChanged = true;
    announceListChanged();
  }

  await flushPending();
  return true;
}

function markDisconnected(reason) {
  if (state.connected) log(`disconnected: ${reason}`);
  state.connected = false;
  state.upstreamInitResult = null;
  state.protocolVersion = null;
  // The session id is intentionally kept: a healthy server may still accept it and the
  // next handshake overwrites it. A 404 clears it explicitly.
  scheduleReconnect();
}

function announceListChanged() {
  if (!state.needListChanged) return;
  state.needListChanged = false;
  writeFrame({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  writeFrame({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  log('sent tools/list_changed + resources/list_changed to the client');
}

function maybeAnnounceListChanged() {
  if (state.connected && state.needListChanged) announceListChanged();
}

function runConnectAttempt() {
  if (state.closing) return Promise.resolve(false);
  if (state.connecting) return state.connecting;

  const attempt = (async () => {
    try {
      return await connectOnce();
    } catch (err) {
      logDiag(`connect attempt threw: ${describeError(err)}`);
      return false;
    }
  })();

  state.connecting = attempt;
  attempt.then(
    (ok) => {
      if (state.connecting === attempt) state.connecting = null;
      if (!ok && !state.closing) markDisconnected('connect attempt failed');
    },
    () => {
      if (state.connecting === attempt) state.connecting = null;
      if (!state.closing) markDisconnected('connect attempt failed');
    },
  );
  return attempt;
}

// ---------------------------------------------------------------------------
// replay and forward-timeout policy
// ---------------------------------------------------------------------------

/**
 * Methods whose repetition cannot duplicate a side effect. `tools/call` is deliberately
 * absent: it is the only method that can change a session, so an ambiguous outcome must be
 * reported rather than retried.
 */
const REPLAY_SAFE_METHODS = new Set([
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'logging/setLevel',
]);

/** Failure codes that prove the request never reached the endpoint. */
const NOT_DELIVERED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/** Tools that block until a turn settles or its own budget expires. */
const WAITING_TOOLS = new Set(['dsh_send_message', 'dsh_wait_session']);

/** Extra room on top of a waiting tool's own `timeoutMs` (turn settle + response write). */
const WAIT_MARGIN_MS = 30000;

/** The server's own default wait, used when the caller passes no `timeoutMs`. */
const SERVER_DEFAULT_WAIT_MS = 30000;

/** JSON-RPC error used when a request may have run but its reply was lost. */
const OUTCOME_UNKNOWN_CODE = -32002;

/** JSON-RPC error used when the bridge refuses our credentials or Host. */
const BRIDGE_REJECTED_CODE = -32001;

/** @returns {boolean} whether repeating this message cannot duplicate a side effect. */
function isReplaySafe(message) {
  return REPLAY_SAFE_METHODS.has(String(message?.method || ''));
}

/**
 * Resolve the forward timeout for one message.
 *
 * The default is deliberately a minute, not the server's 30 s default wait: a waiting tool
 * that used its whole budget would otherwise race the proxy's own timeout and turn a normal
 * completion into an error. For the two waiting tools the proxy derives the budget from the
 * call's own `timeoutMs` plus a margin, so the server always gets to answer first.
 */
function forwardTimeoutFor(message) {
  const base = options.requestTimeoutMs;
  if (String(message?.method || '') !== 'tools/call') return base;
  const name = String(message?.params?.name || '');
  if (!WAITING_TOOLS.has(name)) return base;
  const requested = Number(message?.params?.arguments?.timeoutMs);
  const budget = Number.isFinite(requested) && requested > 0 ? requested : SERVER_DEFAULT_WAIT_MS;
  return Math.min(Math.max(base, budget + WAIT_MARGIN_MS), options.maxForwardTimeoutMs);
}

/**
 * Decide what to do with a failed forward.
 *
 * @returns {'replay' | 'unknown'} `replay` when the request provably did not run (or is
 *   idempotent), `unknown` when it may have run and must not be repeated.
 */
function replayVerdict(message, failure) {
  if (isReplaySafe(message)) return 'replay';
  if (failure.kind === 'http') return failure.status === 404 ? 'replay' : 'unknown';
  if (failure.kind === 'network') return NOT_DELIVERED_CODES.has(failure.code) ? 'replay' : 'unknown';
  return 'unknown';
}

function describeFailure(failure) {
  if (failure.kind === 'http') return `HTTP ${failure.status}`;
  if (failure.kind === 'timeout') return failure.reason;
  return `${failure.code}: ${failure.reason || 'request failed'}`;
}

// ---------------------------------------------------------------------------
// pending (re-send window) queue
// ---------------------------------------------------------------------------

/** How many times one message may be re-sent after a reconnect before we give up. */
const MAX_REPLAYS = 2;

/** Per-message replay budget, so a persistently failing endpoint cannot spin. */
const replayAttempts = new WeakMap();

function enqueuePending(message, deadline) {
  if (state.closing) {
    respondOffline(message);
    return;
  }
  const key = idKey(message.id);
  if (state.pending.has(key)) return;

  const attempts = (replayAttempts.get(message) ?? 0) + 1;
  if (attempts > MAX_REPLAYS) {
    logDiag(
      `giving up on ${message.method} (#${String(message.id)}) after ${MAX_REPLAYS} replays; ` +
        'answering with the unknown-outcome error',
    );
    replyError(
      message,
      OUTCOME_UNKNOWN_CODE,
      `${message.method} could not be forwarded after ${MAX_REPLAYS} reconnect attempts and may ` +
        'already have run on the host, so it was NOT retried again. Check the session before ' +
        're-issuing it.',
    );
    return;
  }
  replayAttempts.set(message, attempts);
  const waitMs = Math.max(0, (deadline ?? Date.now() + options.offlineGraceMs) - Date.now());

  const fire = () => {
    if (!state.pending.delete(key)) return;
    logDiag(
      `bounded re-send window expired for ${message.method} (#${String(message.id)}); ` +
        'answering with the offline result',
    );
    respondOffline(message);
  };

  if (waitMs <= 0) {
    fire();
    return;
  }

  const timer = setTimeout(fire, waitMs);
  state.pending.set(key, { msg: message, timer });
}

async function flushPending() {
  if (state.pending.size === 0) return;
  const entries = [...state.pending.values()];
  state.pending.clear();
  for (const entry of entries) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  for (const entry of entries) {
    if (state.closing) {
      respondOffline(entry.msg);
      continue;
    }
    if (!state.connected) {
      enqueuePending(entry.msg);
      continue;
    }
    log(`re-sending queued ${entry.msg.method} (#${String(entry.msg.id)})`);
    await forwardRequest(entry.msg);
  }
}

// ---------------------------------------------------------------------------
// forwarding
// ---------------------------------------------------------------------------

function onForwardFailure(message, failure) {
  if (state.closing) {
    // Shutdown tears the socket down; never leave the request unanswered.
    respondOffline(message);
    return;
  }

  const method = String(message.method || '');

  // Credential/Host mistakes cannot be fixed by retrying the same request.
  if (failure.kind === 'http' && (failure.status === 401 || failure.status === 403)) {
    logDiag(`forward ${method} rejected with HTTP ${failure.status}; not retrying`);
    replyError(
      message,
      BRIDGE_REJECTED_CODE,
      `the MCP bridge rejected ${method} with HTTP ${failure.status} ` +
        '(token mismatch or a Host/Origin the bridge does not allow); fix ~/.dsh/mcp-bridge.json',
    );
    return;
  }

  // 404 means the transport session expired: nothing ran, so forget it and let the
  // reconnect re-initialize before the request is forwarded again.
  if (failure.kind === 'http') {
    markDisconnected(`HTTP ${failure.status}`);
  } else if (failure.kind === 'network') {
    // Any network-level failure means the link is gone. That includes a reset on a stale
    // keep-alive socket, where the request was delivered but the reply never arrived:
    // reconnecting at once is right for a read-only method (its queued replay then flushes
    // immediately), and for `tools/call` the verdict below still forbids the replay.
    markDisconnected(`forward failure (${failure.code})`);
  }
  // A timeout does NOT mark the endpoint disconnected: the app is almost certainly
  // healthy, and reconnecting would only churn the session.

  const verdict = replayVerdict(message, failure);
  if (verdict === 'replay') {
    enqueuePending(message);
    return;
  }

  // Ambiguous outcome for a request that may have changed a session. Answering is the
  // only honest option: a silent replay could show the same prompt twice.
  logDiag(
    `not replaying ${method} (#${String(message.id)}): ${describeFailure(failure)}; ` +
      'the request may already have run',
  );
  replyError(
    message,
    OUTCOME_UNKNOWN_CODE,
    `${method} did not answer (${describeFailure(failure)}) and may already have run on the ` +
      'host, so it was NOT retried to avoid duplicating its effect. Inspect the session ' +
      '(dsh_get_session / dsh_read_events) before issuing it again.',
  );
}

async function forwardRequest(message) {
  if (state.closing || !state.url || !state.connected) {
    respondOffline(message);
    return;
  }

  const method = String(message.method || '');
  let response;
  try {
    response = await httpCall(state.url, {
      method: 'POST',
      token: state.token,
      sessionId: state.sessionId,
      protocolVersion: state.protocolVersion,
      payload: message,
      matchId: message.id,
      timeoutMs: forwardTimeoutFor(message),
    });
  } catch (err) {
    const code = err.code || 'EREQUEST';
    if (code === 'ETIMEDOUT' || code === 'EABORTED') {
      onForwardFailure(message, {
        kind: 'timeout',
        reason: `${method} timed out after ${forwardTimeoutFor(message)}ms`,
      });
      return;
    }
    logDiag(`forward ${method} failed: ${describeError(err)}; reconnecting`);
    onForwardFailure(message, { kind: 'network', code, reason: describeError(err) });
    return;
  }

  if (state.closing) {
    respondOffline(message);
    return;
  }

  if (response.status === 200) {
    const answer = pickMessage(response.messages, message.id);
    if (!answer) {
      logDiag(
        `forward ${method}: HTTP 200 without a matching reply ${snippet(response.text)}`.trim(),
      );
      replyError(message, -32603, 'upstream MCP server returned no reply for this request');
      return;
    }
    const out = { ...answer };
    if (!sameId(out.id, message.id)) out.id = message.id;
    if (!out.jsonrpc) out.jsonrpc = '2.0';
    writeFrame(out);
    return;
  }

  logDiag(
    `forward ${method} got HTTP ${response.status} ${snippet(response.text)}`.trim(),
  );

  if (response.status === 404) {
    // Unknown/expired session: forget it, the next attempt re-initializes.
    if (state.sessionId) logDiag('dropping remembered mcp-session-id after HTTP 404');
    state.sessionId = null;
  }
  if (response.status === 401) {
    logDiag('forward rejected with HTTP 401 — bridge token mismatch');
  }
  if (response.status === 403) {
    logDiag('forward rejected with HTTP 403 — Host/Origin not allowed by the bridge');
  }

  onForwardFailure(message, { kind: 'http', status: response.status });
}

function forwardNotification(message) {
  if (!state.connected || !state.url) return;
  const method = String(message.method || '');
  void (async () => {
    try {
      const response = await httpCall(state.url, {
        method: 'POST',
        token: state.token,
        sessionId: state.sessionId,
        protocolVersion: state.protocolVersion,
        payload: message,
        timeoutMs: options.probeTimeoutMs,
      });
      if (response.status === 404) {
        state.sessionId = null;
        markDisconnected('notification got HTTP 404 (session expired)');
      } else if (response.status >= 300) {
        logDiag(`notification ${method} got HTTP ${response.status}`);
      }
    } catch (err) {
      logDiag(`notification ${method} failed: ${describeError(err)}`);
    }
  })();
}

// ---------------------------------------------------------------------------
// request handling
// ---------------------------------------------------------------------------

async function waitForInFlightConnect() {
  const inFlight = state.connecting;
  if (!inFlight) return state.connected;
  await Promise.race([
    inFlight.catch(() => false),
    sleep(Math.min(options.connectSettleMs, Math.max(0, options.offlineGraceMs))),
  ]);
  return state.connected;
}

async function runRequest(message) {
  if (!state.connected) {
    await waitForInFlightConnect();
  }
  if (state.closing) {
    respondOffline(message);
    return;
  }
  if (!state.connected) {
    respondOffline(message);
    return;
  }
  await forwardRequest(message);
}

function handleInitialize(message) {
  const requestedVersion = message.params && message.params.protocolVersion;
  state.clientProtocolVersion = pickProtocolVersion(requestedVersion);

  void (async () => {
    try {
      if (!state.connected) await waitForInFlightConnect();

      const wasOffline = !state.connected;
      const result = wasOffline
        ? offlineInitializeResult(state.clientProtocolVersion)
        : onlineInitializeResult(state.clientProtocolVersion);

      writeFrame({ jsonrpc: '2.0', id: message.id, result });
      state.clientInitialized = true;

      if (wasOffline) {
        // A connect may have completed while we were answering; the client must still be
        // told that the tool/resource lists changed.
        state.needListChanged = true;
        maybeAnnounceListChanged();
      }
    } catch (err) {
      log(`initialize handling failed: ${describeError(err)}`);
      replyError(message, -32603, 'dsh-mcp-stdio proxy internal error');
    }
  })();
}

function dispatchRequest(message) {
  const method = String(message.method || '');
  if (method === 'initialize') {
    handleInitialize(message);
    return;
  }
  void runRequest(message).catch((err) => {
    log(`request ${method} (#${String(message.id)}) failed: ${describeError(err)}`);
    replyError(message, -32603, 'dsh-mcp-stdio proxy internal error');
  });
}

// ---------------------------------------------------------------------------
// stdin / lifecycle
// ---------------------------------------------------------------------------

let rl = null;
let shuttingDown = false;

function handleLine(rawLine) {
  if (shuttingDown || exitRequested) return;
  const line = typeof rawLine === 'string' ? rawLine.trim() : '';
  if (!line) return;

  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    log(`invalid JSON on stdin: ${describeError(err)}`);
    writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const batch = Array.isArray(parsed) ? parsed : [parsed];
  for (const message of batch) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      log('ignoring a JSON-RPC message that is not an object');
      continue;
    }
    if (typeof message.method !== 'string' || !message.method) {
      log('ignoring a JSON-RPC message without a method');
      continue;
    }
    const isRequest = Object.prototype.hasOwnProperty.call(message, 'id');
    if (!isRequest) {
      forwardNotification(message);
      continue;
    }
    dispatchRequest(message);
  }
}

function scheduleExit(code) {
  if (exitRequested) return;
  exitRequested = true;
  process.exitCode = code;
  const hardStop = setTimeout(() => process.exit(code), 400);
  if (typeof hardStop.unref === 'function') hardStop.unref();
}

async function shutdown(code, reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  state.closing = true;
  log(`shutting down (${reason})`);

  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  for (const entry of state.pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    respondOffline(entry.msg);
  }
  state.pending.clear();

  for (const request of activeRequests) {
    try {
      request.destroy();
    } catch {
      /* already gone */
    }
  }
  activeRequests.clear();

  const url = state.url;
  const token = state.token;
  const sessionId = state.sessionId;
  if (url && sessionId) {
    try {
      const response = await httpCall(url, {
        method: 'DELETE',
        token,
        sessionId,
        timeoutMs: options.deleteTimeoutMs,
      });
      log(`session DELETE → HTTP ${response.status}`);
    } catch (err) {
      log(`session DELETE failed (best effort): ${describeError(err)}`);
    }
  }

  state.sessionId = null;
  try {
    if (rl) rl.close();
  } catch {
    /* ignore */
  }
  try {
    process.stdin.pause();
  } catch {
    /* ignore */
  }
  scheduleExit(code);
}

function installProcessHandlers() {
  process.on('SIGINT', () => {
    void shutdown(0, 'SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown(0, 'SIGTERM');
  });
  process.on('SIGHUP', () => {
    void shutdown(0, 'SIGHUP');
  });
  process.on('uncaughtException', (err) => {
    log(`uncaught exception (kept alive): ${describeError(err)}`);
  });
  process.on('unhandledRejection', (err) => {
    log(`unhandled rejection (kept alive): ${describeError(err)}`);
  });
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') void shutdown(0, 'stdout EPIPE');
    else log(`stdout error: ${describeError(err)}`);
  });
  process.stdin.on('error', (err) => {
    log(`stdin error: ${describeError(err)}`);
    void shutdown(0, 'stdin error');
  });
}

function parseArgs(argv) {
  const result = { url: null, token: null, help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--url') {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('--')) {
        result.url = value;
        index += 1;
      }
    } else if (arg.startsWith('--url=')) {
      result.url = arg.slice('--url='.length);
    } else if (arg === '--token') {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('--')) {
        result.token = value;
        index += 1;
      }
    } else if (arg.startsWith('--token=')) {
      result.token = arg.slice('--token='.length);
    } else if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    }
  }
  return result;
}

function printHelp() {
  // Help goes to stderr on purpose: stdout is reserved for MCP frames.
  console.error(
    [
      `${SERVER_NAME} ${SERVER_VERSION} — stdio MCP proxy for DeepSeek Harness`,
      '',
      'Usage: node dsh-mcp-stdio.mjs [--url <http://127.0.0.1:PORT/mcp>] [--token <token>]',
      '',
      'Endpoint resolution (highest first):',
      '  --url / --token            command line',
      '  DSH_MCP_URL / DSH_MCP_TOKEN environment',
      `  ${discoveryFilePath()}  (or $DSH_HOME/${DISCOVERY_FILE_NAME})`,
      '',
      'stdout carries MCP JSON-RPC frames only; diagnostics go to stderr.',
    ].join('\n'),
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (args.version) {
    console.error(`${SERVER_NAME} ${SERVER_VERSION}`);
    return;
  }
  cli.url = args.url || null;
  cli.token = args.token || null;

  installProcessHandlers();

  rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    try {
      handleLine(line);
    } catch (err) {
      log(`line handler threw: ${describeError(err)}`);
    }
  });
  rl.on('close', () => {
    void shutdown(0, 'stdin closed');
  });

  log(`starting (pid ${process.pid}); discovery ${state.discoveryFile}`);
  const endpoint = resolveEndpoint();
  log(
    `endpoint ${endpoint.url || '(none yet)'} from ${endpoint.source}` +
      (cli.url ? ' [--url]' : ''),
  );

  void runConnectAttempt();
}

main();