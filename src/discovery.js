/**
 * Service discovery and local state files.
 *
 * The desktop app cannot tell an external MCP client which port and token its
 * in-process bridge is listening on, so the bridge publishes them in
 * `$DSH_HOME/mcp-bridge.json` (mode 0600). Two properties matter:
 *
 * 1. **The token survives restarts.** A client configured once keeps working;
 *    a fresh token on every launch would break every configured client.
 * 2. **Teardown is conditional.** Hot reload and dual launches briefly overlap
 *    two instances. Removing the file unconditionally would delete the
 *    discovery record the *new* instance just wrote, so cleanup only touches a
 *    record that still carries this instance's `instanceId`.
 *
 * @module @local/dsh-mcp-bridge/src/discovery
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Discovery record version written by this plugin. */
export const DISCOVERY_VERSION = 1

/** Marker file name. */
export const DISCOVERY_FILENAME = 'mcp-bridge.json'

/** Per-session interaction-mode state file name. */
export const STATE_FILENAME = 'mcp-bridge-state.json'

/**
 * Resolve the DSH home directory.
 *
 * @param {NodeJS.ProcessEnv} [env] - environment to read (`DSH_HOME` wins).
 * @returns {string} absolute directory path.
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim().replace(/\/+$/, '')
  return join(homedir(), '.dsh')
}

/** @param {string} [home] @returns {string} absolute discovery-file path. */
export function defaultDiscoveryPath(home = resolveDshHome()) {
  return join(home, DISCOVERY_FILENAME)
}

/** @param {string} [home] @returns {string} absolute state-file path. */
export function defaultStatePath(home = resolveDshHome()) {
  return join(home, STATE_FILENAME)
}

/**
 * Read a JSON file, tolerating every failure mode (missing, unreadable, corrupt).
 *
 * @param {string} path - absolute file path.
 * @returns {{value: unknown, error?: string}} the parsed value, or an error label.
 */
export function readJsonFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { value: undefined, error: error.code === 'ENOENT' ? 'missing' : `unreadable: ${error.message}` }
  }
  try {
    return { value: JSON.parse(text) }
  } catch (error) {
    return { value: undefined, error: `invalid-json: ${error.message}` }
  }
}

/**
 * Write JSON atomically with owner-only permissions.
 *
 * A partially written discovery file would make every client fail to parse the
 * token, so the bytes go to a sibling temp file first and are renamed into
 * place. `mode` is applied to the temp file *and* re-applied after rename
 * because an existing target keeps its previous permissions otherwise.
 *
 * @param {string} path - absolute file path.
 * @param {unknown} value - JSON-serializable payload.
 * @param {number} [mode] - file mode, default 0600.
 */
export function writeJsonFile(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, text, { encoding: 'utf8', mode })
  try {
    chmodSync(temp, mode)
  } catch {
    /* best effort: some filesystems ignore chmod on temp files */
  }
  renameSync(temp, path)
  try {
    chmodSync(path, mode)
  } catch {
    /* best effort */
  }
}

/**
 * Read the discovery record published by a live bridge instance.
 *
 * @param {string} [path] - absolute discovery-file path.
 * @returns {null | {version: number, pid: number, instanceId: string, dshVersion?: string, host: string, port: number, url: string, token: string, startedAt: string, running?: boolean}} the record, or null.
 */
export function readDiscovery(path = defaultDiscoveryPath()) {
  const { value } = readJsonFile(path)
  if (typeof value !== 'object' || value === null) return null
  const record = /** @type {Record<string, unknown>} */ (value)
  if (typeof record.token !== 'string' || typeof record.url !== 'string') return null
  return {
    version: typeof record.version === 'number' ? record.version : DISCOVERY_VERSION,
    pid: typeof record.pid === 'number' ? record.pid : -1,
    instanceId: typeof record.instanceId === 'string' ? record.instanceId : '',
    dshVersion: typeof record.dshVersion === 'string' ? record.dshVersion : undefined,
    host: typeof record.host === 'string' ? record.host : '127.0.0.1',
    port: typeof record.port === 'number' ? record.port : 0,
    url: record.url,
    token: record.token,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : new Date(0).toISOString(),
    running: record.running !== false,
  }
}

/**
 * Resolve the bearer token, preferring an explicit config value, then the
 * token already published by a previous run, then a fresh 32-byte token.
 *
 * @param {{explicitToken?: string, path?: string}} [options] - explicit token and discovery path.
 * @returns {string} a hex token of at least 32 characters.
 */
export function resolveToken({ explicitToken, path = defaultDiscoveryPath() } = {}) {
  if (typeof explicitToken === 'string' && explicitToken.trim() !== '') return explicitToken.trim()
  const previous = readDiscovery(path)
  if (previous !== null && /^[0-9a-fA-F]{32,}$/.test(previous.token)) return previous.token
  return randomBytes(32).toString('hex')
}

/**
 * Publish one instance's endpoint record.
 *
 * @param {object} input - record fields.
 * @param {string} input.path - discovery-file path.
 * @param {string} input.host - bound address.
 * @param {number} input.port - bound port.
 * @param {string} input.token - bearer token.
 * @param {string} input.instanceId - this process instance.
 * @param {string} [input.dshVersion] - running DSH version.
 * @param {() => number} [input.pid] - pid accessor (tests).
 * @returns {{pid: number, instanceId: string, port: number, url: string, token: string}} the published record.
 */
export function publishDiscovery({ path, host, port, token, instanceId, dshVersion, pid = () => process.pid }) {
  const url = `http://${host}:${port}/mcp`
  const record = {
    version: DISCOVERY_VERSION,
    pid: pid(),
    instanceId,
    dshVersion,
    host,
    port,
    url,
    token,
    startedAt: new Date().toISOString(),
    running: true,
  }
  writeJsonFile(path, record)
  return { pid: record.pid, instanceId, port, url, token }
}

/**
 * Retire one instance's record without disturbing a newer instance.
 *
 * Cleanup is deliberately conditional on `instanceId` (and, defensively, on
 * `pid`): a hot reload can start the replacement instance before the old one
 * tears down, and an unconditional unlink would blind every client.
 *
 * @param {string} path - discovery-file path.
 * @param {string} instanceId - the retiring instance.
 * @returns {'removed' | 'marked-offline' | 'kept' | 'missing'} what happened.
 */
export function retireDiscovery(path, instanceId) {
  const record = readDiscovery(path)
  if (record === null) {
    try {
      statSync(path)
    } catch {
      return 'missing'
    }
    return 'kept'
  }
  if (record.instanceId !== instanceId) return 'kept'
  try {
    writeJsonFile(path, { ...record, running: false, stoppedAt: new Date().toISOString() })
    return 'marked-offline'
  } catch {
    try {
      rmSync(path, { force: true })
      return 'removed'
    } catch {
      return 'kept'
    }
  }
}

/**
 * Create a fresh instance identity.
 * @returns {string} a v4 UUID.
 */
export function newInstanceId() {
  return randomUUID()
}

/**
 * Load the per-session interaction-mode bindings.
 *
 * The file is advisory: a corrupt or unreadable state file must never stop the
 * bridge from starting, so every failure degrades to an empty binding set.
 *
 * @param {string} path - state-file path.
 * @returns {{version: number, modes: Record<string, string>, defaultMode?: string}} loaded state.
 */
export function readState(path) {
  const { value } = readJsonFile(path)
  const empty = { version: 1, modes: {} }
  if (typeof value !== 'object' || value === null) return empty
  const record = /** @type {Record<string, unknown>} */ (value)
  const modes = {}
  if (typeof record.modes === 'object' && record.modes !== null) {
    for (const [sessionId, mode] of Object.entries(record.modes)) {
      if (typeof mode === 'string') modes[sessionId] = mode
    }
  }
  return {
    version: typeof record.version === 'number' ? record.version : 1,
    modes,
    ...(typeof record.defaultMode === 'string' ? { defaultMode: record.defaultMode } : {}),
  }
}

/**
 * Persist the per-session interaction-mode bindings.
 *
 * @param {string} path - state-file path.
 * @param {{version?: number, modes: Record<string, string>}} state - bindings to write.
 * @returns {boolean} whether the write succeeded.
 */
export function writeState(path, state) {
  try {
    writeJsonFile(path, { version: 1, updatedAt: new Date().toISOString(), ...state }, 0o600)
    return true
  } catch {
    return false
  }
}