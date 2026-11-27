/**
 * Shared, serialized access to `mcp-bridge-state.json`.
 *
 * Three namespaces share one file:
 *
 * - `modes`   — interaction-gate bindings (root session → mode);
 * - `reuseKeys` — logical create-session keys (key → sessionId);
 * - `tracked` — ephemeral/lifecycle metadata (sessionId → entry).
 *
 * The old gate wrote `{modes}` directly, so a lifecycle update that read the
 * file, spent time examining sessions, and then wrote back would clobber a mode
 * changed in between. Every write now goes through this store's single
 * read-modify-write path, and gate writes are synchronous so an async sweeper
 * can never hold a stale snapshot across an `await`.
 *
 * @module @local/dsh-mcp-bridge/src/state-store
 */

import { statSync } from 'node:fs'

import { INTERACTION_MODES } from './config.js'
import { readJsonFile, writeState } from './discovery.js'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function fileSignature(path) {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing'
    throw error
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Decode once and fail closed on malformed existing state, including entries. */
function readDiskState(path) {
  const { value, error } = readJsonFile(path)
  if (error === 'missing') return normalize({})
  if (error !== undefined) throw new Error(error)
  if (!isRecord(value)) throw new Error('state must be a JSON object')
  if (value.version !== undefined && value.version !== 1) throw new Error('unsupported state version')
  for (const namespace of ['modes', 'reuseKeys', 'tracked']) {
    if (value[namespace] !== undefined && !isRecord(value[namespace])) throw new Error(`${namespace} must be an object`)
  }
  for (const [id, mode] of Object.entries(value.modes ?? {})) {
    if (id === '' || !INTERACTION_MODES.includes(mode)) throw new Error('invalid modes entry')
  }
  for (const [key, id] of Object.entries(value.reuseKeys ?? {})) {
    if (key === '' || typeof id !== 'string' || id === '') throw new Error('invalid reuseKeys entry')
  }
  for (const [id, entry] of Object.entries(value.tracked ?? {})) {
    if (id === '' || !isRecord(entry) || typeof entry.lastActivityAt !== 'number' || !Number.isFinite(entry.lastActivityAt) || entry.lastActivityAt < 0 ||
        (entry.ephemeral !== undefined && typeof entry.ephemeral !== 'boolean') ||
        (entry.idleArchiveMs !== undefined && (typeof entry.idleArchiveMs !== 'number' || !Number.isFinite(entry.idleArchiveMs) || entry.idleArchiveMs < 0)) ||
        (entry.createdAt !== undefined && (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt) || entry.createdAt < 0)) ||
        (entry.reuseKey !== undefined && (typeof entry.reuseKey !== 'string' || entry.reuseKey === ''))) {
      throw new Error('invalid tracked entry')
    }
  }
  if (value.defaultMode !== undefined && typeof value.defaultMode !== 'string') throw new Error('invalid defaultMode')
  return normalize(value)
}

function normalize(value) {
  const source = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const modes = {}
  if (source.modes !== null && typeof source.modes === 'object' && !Array.isArray(source.modes)) {
    for (const [sessionId, mode] of Object.entries(source.modes)) {
      if (typeof sessionId === 'string' && sessionId !== '' && typeof mode === 'string') modes[sessionId] = mode
    }
  }
  const reuseKeys = {}
  if (source.reuseKeys !== null && typeof source.reuseKeys === 'object' && !Array.isArray(source.reuseKeys)) {
    for (const [key, sessionId] of Object.entries(source.reuseKeys)) {
      if (typeof key === 'string' && key !== '' && typeof sessionId === 'string' && sessionId !== '') reuseKeys[key] = sessionId
    }
  }
  const tracked = {}
  if (source.tracked !== null && typeof source.tracked === 'object' && !Array.isArray(source.tracked)) {
    for (const [sessionId, entry] of Object.entries(source.tracked)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const lastActivityAt = Number(entry.lastActivityAt)
      if (!Number.isFinite(lastActivityAt) || lastActivityAt < 0) continue
      tracked[sessionId] = {
        ephemeral: entry.ephemeral === true,
        idleArchiveMs: Number.isFinite(Number(entry.idleArchiveMs)) && Number(entry.idleArchiveMs) >= 0 ? Number(entry.idleArchiveMs) : 0,
        lastActivityAt,
        ...(Number.isFinite(Number(entry.createdAt)) && Number(entry.createdAt) >= 0 ? { createdAt: Number(entry.createdAt) } : {}),
        ...(typeof entry.reuseKey === 'string' && entry.reuseKey !== '' ? { reuseKey: entry.reuseKey } : {}),
      }
    }
  }
  return {
    version: 1,
    modes,
    reuseKeys,
    tracked,
    ...(typeof source.defaultMode === 'string' ? { defaultMode: source.defaultMode } : {}),
  }
}

/**
 * Build one state store for a plugin lifetime.
 *
 * @param {object} options - dependencies.
 * @param {string} options.path - absolute state-file path.
 * @param {{warn: Function}} options.logger - host logger.
 * @returns {object} store API.
 */
export function createStateStore({ path, logger }) {
  let state = normalize({})
  let signature
  let queue = Promise.resolve()
  let lastError
  let readError
  let writeError

  function readFailure(error) {
    const detail = `could not read ${path}: ${error?.message ?? error}`
    if (readError !== detail) logger?.warn?.('mcp-bridge: %s', detail)
    readError = detail
    lastError = detail
    return Object.assign(new Error(detail), { code: 'STATE_READ_FAILED' })
  }

  /** A failed write is rejected; never cache or later replay its stale snapshot. */
  function persist(candidate) {
    if (!writeState(path, candidate)) {
      writeError = `could not write ${path}`
      lastError = writeError
      logger?.warn?.('mcp-bridge: %s', lastError)
      throw Object.assign(new Error(lastError), { code: 'STATE_WRITE_FAILED' })
    }
    state = candidate
    writeError = undefined
    lastError = undefined
    // Do not associate a post-write stat with `candidate`: another instance
    // may have replaced the file between our rename and that stat. Force the
    // next policy read to load and validate the actual on-disk snapshot.
    signature = undefined
  }

  /**
   * Reload changed state before a mutation or policy decision. A malformed
   * file is never interpreted as an empty writable state, including startup.
   */
  function reloadFromDisk() {
    try {
      const next = fileSignature(path)
      if (next === signature && readError === undefined) return false
      const disk = readDiskState(path)
      const after = fileSignature(path)
      if (next !== after) throw new Error('state changed during read; retry the operation')
      state = disk
      signature = after
      readError = undefined
      lastError = writeError
      return true
    } catch (error) {
      throw readFailure(error)
    }
  }

  // A bad file should not prevent the plugin from starting, but decisions and
  // writes remain fail-closed until the file is repaired or removed.
  try { reloadFromDisk() } catch { /* warning and degraded mode recorded */ }

  /** Apply one synchronous mutation against the latest state. */
  function updateSync(mutator) {
    reloadFromDisk()
    const candidate = clone(state)
    const result = mutator(candidate)
    if (result && typeof result.then === 'function') throw new TypeError('state mutators must be synchronous')
    persist(normalize(result === undefined ? candidate : result))
    return result
  }

  function update(mutator) {
    const run = queue.then(() => updateSync(mutator))
    queue = run.catch(() => {})
    return run
  }

  return {
    path,
    read() {
      reloadFromDisk()
      return clone(state)
    },
    update,
    updateSync,
    async flush() {
      await queue
    },
    get lastError() {
      return lastError
    },
    get version() {
      reloadFromDisk()
      return state.version
    },
  }
}
