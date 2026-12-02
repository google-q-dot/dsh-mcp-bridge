/**
 * Session reuse, ephemeral tracking, orphan GC, the auto-archive sweeper and
 * the guarded cleanup behind `dsh_cleanup_sessions`.
 *
 * Existence checks deliberately use `sessionPersistence.stat(id)` for an exact
 * answer. `workspaceRegistry`/UI session lists may only return a top slice, so
 * a missing row there is not evidence that an old session is gone; evicting a
 * mode or reuse key on that basis would silently lose a valid binding.
 *
 * @module @local/dsh-mcp-bridge/src/session-lifecycle
 */

import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { resolveDshHome } from './discovery.js'

const DEFAULT_MAX_COUNT = 100

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Stable lifecycle failure code. */
export class LifecycleError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LifecycleError'
    this.code = code
  }
}

function finite(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined
}

function archivedSet(registry) {
  const ids = registry?.archivedSessionIds
  return new Set(Array.isArray(ids) ? ids.map(String) : [])
}

function pinnedSet(registry) {
  const ids = registry?.pinnedSessionIds
  return new Set(Array.isArray(ids) ? ids.map(String) : [])
}

/**
 * Build one lifecycle manager.
 *
 * @param {object} options - dependencies.
 * @param {object} options.ctx - Cordis context.
 * @param {object} options.config - normalized config.
 * @param {object} options.gate - interaction gate.
 * @param {object} options.stateStore - shared state store.
 * @param {{info: Function, warn: Function, error: Function}} options.logger - host logger.
 * @param {() => number} [options.now] - clock seam for tests.
 * @returns {object} lifecycle API.
 */
export function createSessionLifecycle({ ctx, config, gate, stateStore, logger, now = () => Date.now() }) {
  let timer
  let started = false
  let stopped = false
  let sweeping = false
  let lastSweepAt
  let lastGcAt
  let lastSweep = { archived: 0, errors: 0, checked: 0 }
  let lastGc = { removed: { modes: 0, reuseKeys: 0, tracked: 0 }, unknown: 0 }
  let sweepRuns = 0
  let archivedBySweeper = 0
  let lastError

  function optionalService(name) {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }

  function workspaceRegistry() {
    return optionalService('workspaceRegistry')
  }

  function waitSignal(timeoutMs = 15_000) {
    return AbortSignal.timeout(timeoutMs)
  }

  /** Read the protected lifecycle namespaces without exposing the live object. */
  function snapshot() {
    return stateStore.read()
  }

  /** Remove every state entry that belongs to one session. */
  function forget(sessionId) {
    const id = String(sessionId)
    stateStore.updateSync((state) => {
      delete state.modes[id]
      delete state.tracked[id]
      for (const [key, value] of Object.entries(state.reuseKeys)) {
        if (value === id) delete state.reuseKeys[key]
      }
      return state
    })
    try {
      gate?.reloadState?.()
    } catch {
      /* advisory refresh */
    }
  }

  /**
   * Exact three-valued existence check.
   *
   * @param {string} sessionId - session to check.
   * @returns {Promise<'exists' | 'missing' | 'unknown'>} result; only `missing` is safe to evict.
   */
  async function sessionExists(sessionId) {
    const id = String(sessionId)
    if (optionalService('agents')?.get?.(id) !== undefined) return 'exists'
    const persistence = optionalService('sessionPersistence')
    if (persistence?.stat !== undefined) {
      try {
        const snapshotOfSession = await persistence.stat(id)
        return snapshotOfSession === undefined ? 'missing' : 'exists'
      } catch (error) {
        if (error?.code === 'session/not-found') return 'missing'
        // A storage failure is unknown, never a reason to drop a valid binding.
        return 'unknown'
      }
    }
    const query = optionalService('sessionQuery')
    if (query?.readSession !== undefined) {
      try {
        await query.readSession(id)
        return 'exists'
      } catch (error) {
        return error?.code === 'session/not-found' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'missing' : 'unknown'
      }
    }
    const controller = optionalService('sessionController')
    if (controller?.state !== undefined) {
      try {
        await controller.state({ sessionId: id }, waitSignal())
        return 'exists'
      } catch (error) {
        return error?.code === 'session/not-found' ? 'missing' : 'unknown'
      }
    }
    return 'unknown'
  }

  async function lookupReuse(reuseKey) {
    if (typeof reuseKey !== 'string' || reuseKey === '') return undefined
    const state = snapshot()
    const sessionId = state.reuseKeys[reuseKey]
    if (typeof sessionId !== 'string') return undefined
    const existence = await sessionExists(sessionId)
    if (existence === 'missing') {
      stateStore.updateSync((next) => {
        if (next.reuseKeys[reuseKey] === sessionId) delete next.reuseKeys[reuseKey]
        return next
      })
      return undefined
    }
    return { sessionId, existence }
  }

  function registerReuse(reuseKey, sessionId, { touch = true } = {}) {
    if (typeof reuseKey !== 'string' || reuseKey === '') return
    const at = now()
    stateStore.updateSync((state) => {
      state.reuseKeys[reuseKey] = String(sessionId)
      if (touch) {
        const entry = state.tracked[String(sessionId)] ?? { ephemeral: false, idleArchiveMs: 0, lastActivityAt: at, createdAt: at }
        entry.lastActivityAt = at
        entry.reuseKey = reuseKey
        state.tracked[String(sessionId)] = entry
      }
      return state
    })
  }

  function track(sessionId, { ephemeral = false, idleArchiveMs, reuseKey } = {}) {
    const id = String(sessionId)
    const at = now()
    stateStore.updateSync((state) => {
      const previous = state.tracked[id]
      state.tracked[id] = {
        ephemeral: ephemeral === true,
        idleArchiveMs: idleArchiveMs === undefined ? (previous?.idleArchiveMs ?? 0) : idleArchiveMs,
        lastActivityAt: at,
        createdAt: previous?.createdAt ?? at,
        ...(typeof reuseKey === 'string' && reuseKey !== '' ? { reuseKey } : previous?.reuseKey === undefined ? {} : { reuseKey: previous.reuseKey }),
      }
      if (typeof reuseKey === 'string' && reuseKey !== '') state.reuseKeys[reuseKey] = id
      return state
    })
  }

  function touch(sessionId, at = now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const timestamp = finite(at)
    if (timestamp === undefined) return
    stateStore.updateSync((state) => {
      const entry = state.tracked[sessionId]
      if (entry !== undefined) entry.lastActivityAt = timestamp
      return state
    })
  }

  function trackedOf(sessionId) {
    return snapshot().tracked[String(sessionId)]
  }

  function isTrackedEphemeral(sessionId) {
    return trackedOf(sessionId)?.ephemeral === true
  }

  function isArchived(sessionId) {
    return archivedSet(workspaceRegistry()).has(String(sessionId))
  }

  function isPinned(sessionId) {
    return pinnedSet(workspaceRegistry()).has(String(sessionId))
  }

  function isLive(sessionId) {
    return optionalService('agents')?.get?.(String(sessionId)) !== undefined
  }

  async function stateOf(sessionId) {
    const controller = optionalService('sessionController')
    if (controller?.state === undefined) return undefined
    try {
      return await controller.state({ sessionId: String(sessionId) }, waitSignal())
    } catch {
      return undefined
    }
  }

  function stateIsIdle(state, allowActiveLive = false) {
    if (state === null || typeof state !== 'object') return false
    // In the Host contract `active` means there is a live agent; a cold session
    // has active:false, running:false, queue:null and a pendingInput array.
    if ((state.active !== false && !allowActiveLive) || state.running !== false) return false
    if (state.queue !== null && (!Array.isArray(state.queue) || state.queue.length > 0)) return false
    if (!Array.isArray(state.pendingInput) || state.pendingInput.length > 0) return false
    return true
  }

  async function safetyOf(sessionId, { allowIdleLive = false } = {}) {
    const state = await stateOf(sessionId)
    // Observe the live services after the awaited state read, not before it.
    // Missing evidence is not permission to archive/delete a session.
    let live = false
    let pinned = false
    let pending = false
    let archived = false
    let safetyKnown = false
    try {
      const agents = optionalService('agents')
      const registry = workspaceRegistry()
      if (typeof agents?.get !== 'function' || typeof gate?.hasPending !== 'function') throw new Error('safety service unavailable')
      const archivedIds = registry?.archivedSessionIds
      const pinnedIds = registry?.pinnedSessionIds
      if (!Array.isArray(archivedIds) || !Array.isArray(pinnedIds)) throw new Error('workspace safety sets unavailable')
      live = agents.get(String(sessionId)) != null
      pinned = pinnedIds.map(String).includes(String(sessionId))
      archived = archivedIds.map(String).includes(String(sessionId))
      pending = gate.hasPending(sessionId) === true
      safetyKnown = true
    } catch {
      // The caller receives safety-unavailable and must not mutate the session.
    }
    return {
      live,
      pinned,
      pending: pending || (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0),
      running: state?.running === true,
      archived,
      idle: stateIsIdle(state, allowIdleLive),
      stateKnown: state != null,
      safetyKnown,
    }
  }

  function unsafeReason(safety, { allowIdleLive = false } = {}) {
    // Explicit cleanup of an idle session may archive it with stopActivity:true;
    // automatic sweep and delete still treat any registered live agent as unsafe.
    if (safety.live && !(allowIdleLive && safety.running !== true)) return 'live'
    if (safety.running) return 'running'
    if (safety.pinned) return 'pinned'
    if (safety.pending) return 'pending-interaction'
    if (!safety.safetyKnown) return 'safety-unavailable'
    if (!safety.stateKnown) return 'state-unavailable'
    if (!safety.idle) return 'not-idle'
    return undefined
  }

  async function archiveIfSafe(sessionId, reason = 'sweep', expectedActivityAt) {
    const safety = await safetyOf(sessionId, { allowIdleLive: reason === 'cleanup' })
    if (stopped && (reason === 'idle' || reason === 'cap')) return { archived: false, reason: 'stopped' }
    const blocked = unsafeReason(safety, { allowIdleLive: reason === 'cleanup' })
    if (blocked !== undefined) return { archived: false, reason: blocked }
    if (safety.archived) {
      // Another tool may have archived it; don't leave a dead ephemeral entry.
      try {
        forget(sessionId)
        return { archived: false, reason: 'already-archived' }
      } catch (error) {
        lastError = String(error?.message ?? error)
        logger?.warn?.('mcp-bridge: session %s was already archived but state cleanup failed: %s', sessionId, lastError)
        return { archived: false, reason: 'already-archived', stateCleanupFailed: true, error: lastError }
      }
    }
    if (reason === 'idle' || reason === 'cap') {
      if (stopped) return { archived: false, reason: 'stopped' }
      const state = snapshot()
      const tracked = state.tracked[sessionId]
      if (tracked?.ephemeral !== true) return { archived: false, reason: 'tracking-changed' }
      if (expectedActivityAt !== undefined && tracked.lastActivityAt !== expectedActivityAt) {
        return { archived: false, reason: 'activity-changed' }
      }
      if (reason === 'idle' && now() - tracked.lastActivityAt < tracked.idleArchiveMs) {
        return { archived: false, reason: 'activity-changed' }
      }
      if (reason === 'cap') {
        const entries = Object.entries(state.tracked).filter(([, entry]) => entry.ephemeral === true)
        if (config.maxEphemeralSessions <= 0 || entries.length <= config.maxEphemeralSessions) {
          return { archived: false, reason: 'cap-order-changed' }
        }
      }
    }
    try {
      await workspaceRegistry().archiveSession(sessionId, { stopActivity: reason === 'cleanup' })
    } catch (error) {
      lastError = String(error?.message ?? error)
      return { archived: false, reason: 'archive-failed', error: lastError }
    }
    if (stopped) {
      return { archived: true, reason, stateCleanupFailed: true, error: 'Lifecycle stopped after archive; state cleanup was not attempted.' }
    }
    if ((reason === 'idle' || reason === 'cap') && expectedActivityAt !== undefined) {
      try {
        const current = snapshot().tracked[sessionId]
        if (current !== undefined && current.lastActivityAt !== expectedActivityAt) {
          return { archived: true, reason, stateCleanupFailed: true, error: 'Activity changed while the archive was in flight.' }
        }
      } catch (error) {
        return { archived: true, reason, stateCleanupFailed: true, error: String(error?.message ?? error) }
      }
    }
    try {
      forget(sessionId)
      return { archived: true, reason }
    } catch (error) {
      lastError = String(error?.message ?? error)
      logger?.warn?.('mcp-bridge: session %s was archived but state cleanup failed: %s', sessionId, lastError)
      return { archived: true, reason, stateCleanupFailed: true, error: lastError }
    }
  }

  async function gc() {
    const state = snapshot()
    const ids = new Set([...Object.keys(state.modes), ...Object.values(state.reuseKeys), ...Object.keys(state.tracked)])
    const missing = new Set()
    let unknown = 0
    for (const id of ids) {
      if (stopped) return { stopped: true, removed: { modes: 0, reuseKeys: 0, tracked: 0 }, unknown, checked: ids.size }
      const existence = await sessionExists(id)
      if (existence === 'missing') missing.add(id)
      else if (existence === 'unknown') unknown += 1
    }
    const removed = { modes: 0, reuseKeys: 0, tracked: 0 }
    if (stopped) return { stopped: true, removed, unknown, checked: ids.size }
    // A session can be recreated after the first exact miss; only evict when
    // the second, immediately-preceding check still says missing.
    for (const id of [...missing]) {
      if (await sessionExists(id) !== 'missing') missing.delete(id)
    }
    if (missing.size > 0) {
      stateStore.updateSync((next) => {
        for (const id of missing) {
          if (state.modes[id] !== undefined && next.modes[id] === state.modes[id]) {
            delete next.modes[id]
            removed.modes += 1
          }
          if (state.tracked[id] !== undefined && JSON.stringify(next.tracked[id]) === JSON.stringify(state.tracked[id])) {
            delete next.tracked[id]
            removed.tracked += 1
          }
        }
        for (const [key, id] of Object.entries(state.reuseKeys)) {
          if (missing.has(id) && next.reuseKeys[key] === id) {
            delete next.reuseKeys[key]
            removed.reuseKeys += 1
          }
        }
        return next
      })
      gate?.reloadState?.()
    }
    lastGcAt = now()
    lastGc = { removed, unknown, checked: ids.size }
    logger?.info?.('mcp-bridge: state GC checked %d entries, removed %d mode(s), %d reuse key(s), %d tracked', ids.size, removed.modes, removed.reuseKeys, removed.tracked)
    return lastGc
  }

  async function sweep() {
    if (stopped) return { skipped: true, reason: 'stopped', ...lastSweep }
    if (sweeping) return { skipped: true, ...lastSweep }
    sweeping = true
    try {
      let archived = 0
      let errors = 0
      const state = snapshot()
      const entries = Object.entries(state.tracked)
        .filter(([, entry]) => entry.ephemeral === true)
        .sort((left, right) => left[1].lastActivityAt - right[1].lastActivityAt)
      for (const [sessionId, entry] of entries) {
        if (stopped) break
        const idleMs = entry.idleArchiveMs >= 0 ? entry.idleArchiveMs : config.ephemeralIdleArchiveMs
        if (now() - entry.lastActivityAt < idleMs) continue
        const outcome = await archiveIfSafe(sessionId, 'idle', entry.lastActivityAt)
        if (outcome.archived) {
          archived += 1
          archivedBySweeper += 1
          if (outcome.stateCleanupFailed) errors += 1
        } else if (outcome.reason === 'archive-failed') errors += 1
      }

      let remaining = Object.entries(snapshot().tracked)
        .filter(([, entry]) => entry.ephemeral === true)
        .sort((left, right) => left[1].lastActivityAt - right[1].lastActivityAt)
      while (!stopped && config.maxEphemeralSessions > 0 && remaining.length > config.maxEphemeralSessions) {
        let removed = false
        for (const [sessionId, entry] of remaining) {
          if (stopped) break
          const outcome = await archiveIfSafe(sessionId, 'cap', entry.lastActivityAt)
          if (outcome.archived) {
            archived += 1
            archivedBySweeper += 1
            if (outcome.stateCleanupFailed) {
              errors += 1
              // The entry is still present; retrying in this pass could loop.
              remaining = []
            } else {
              removed = true
            }
            break
          }
          if (outcome.reason === 'archive-failed') errors += 1
        }
        if (!removed) break
        remaining = Object.entries(snapshot().tracked)
          .filter(([, entry]) => entry.ephemeral === true)
          .sort((left, right) => left[1].lastActivityAt - right[1].lastActivityAt)
      }

      lastSweepAt = now()
      sweepRuns += 1
      const stillTracked = Object.values(snapshot().tracked).filter((entry) => entry.ephemeral === true).length
      lastSweep = { archived, errors, checked: entries.length, remaining: stillTracked }
      return lastSweep
    } finally {
      sweeping = false
    }
  }

  function start() {
    if (started) return () => {}
    started = true
    let work = Promise.resolve()
    const run = (task) => {
      work = work.then(task).catch((error) => logger?.warn?.('mcp-bridge: lifecycle task failed: %s', error?.message ?? error))
    }
    run(() => gc())
    if (config.ephemeralSweepIntervalMs > 0) {
      timer = setInterval(() => {
        // Orphan GC is periodic, not only startup: a session deleted by another
        // tool must not leave a reuse binding that resurrects on the next call.
        if (sweepRuns % 5 === 0) run(() => gc())
        run(() => sweep())
      }, config.ephemeralSweepIntervalMs)
      timer.unref?.()
    }
    return () => {
      stop()
      return work
    }
  }

  function stop() {
    stopped = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  /**
   * List every session for cleanup without trusting a UI page.
   *
   * `sessionController.list()` is the visible-session source; the persistence
   * listing is merged in so archived or otherwise hidden stored sessions are
   * still candidates. The persistence snapshot also supplies the exact
   * per-session artifact path used by the guarded delete.
   */
  async function cleanupCandidates() {
    const controller = optionalService('sessionController')
    const persistence = optionalService('sessionPersistence')
    const rows = new Map()
    let listError
    if (controller?.list !== undefined) {
      try {
        const list = await controller.list({}, waitSignal(Math.min(config.maxWaitMs, 120_000)))
        for (const summary of Array.isArray(list) ? list : list?.items ?? []) {
          if (summary?.sessionId === undefined) continue
          rows.set(String(summary.sessionId), {
            ...summary,
            sessionId: String(summary.sessionId),
            running: summary.running === true,
            blank: summary.blank === true,
            origin: summary.origin,
            parentSessionId: nonEmptyString(summary.parentSessionId),
            updatedAt: typeof summary.updatedAt === 'number' && Number.isFinite(summary.updatedAt) ? summary.updatedAt : undefined,
          })
        }
      } catch (error) {
        listError = error
      }
    }
    let persistenceError
    if (persistence?.list !== undefined) {
      try {
        const snapshots = await persistence.list({ signal: waitSignal(Math.min(config.maxWaitMs, 120_000)) })
        for (const snapshot of snapshots ?? []) {
          const id = String(snapshot?.header?.id ?? '')
          if (id === '') continue
          const existing = rows.get(id) ?? { sessionId: id, running: false, blank: false }
          rows.set(id, {
            ...existing,
            sessionId: id,
            archived: undefined,
            cwd: existing.cwd ?? snapshot.header?.cwd,
            origin: existing.origin ?? snapshot.header?.origin,
            parentSessionId: nonEmptyString(existing.parentSessionId) ?? nonEmptyString(snapshot.header?.parentSession),
            // Header creation time is not a trustworthy last-activity time.
            updatedAt: existing.updatedAt,
            location: snapshot.location,
            persistenceHeader: snapshot.header,
          })
        }
      } catch (error) {
        persistenceError = error
      }
    }
    if (rows.size === 0 && (listError !== undefined || persistenceError !== undefined)) {
      throw new LifecycleError('SESSION_LIST_FAILED', `cannot list sessions: ${listError?.message ?? persistenceError?.message ?? 'unknown error'}`)
    }
    const warnings = []
    if (listError !== undefined) warnings.push(`sessionController.list failed: ${listError?.message ?? listError}`)
    if (persistenceError !== undefined) warnings.push(`sessionPersistence.list failed: ${persistenceError?.message ?? persistenceError}`)
    if (controller?.list === undefined && persistence?.list === undefined) {
      warnings.push('no session listing service is available')
    }
    return { rows: [...rows.values()], warnings }
  }

  /**
   * Delete one already-archived, cold session directory.
   *
   * The path comes from persistence (not from a client), and both the sessions
   * root and the session directory are canonicalized before containment is
   * checked. A symlinked directory is refused so a crafted link cannot escape
   * `$DSH_HOME/sessions`.
   */
  /** Best-effort recursive byte count; unreadable entries count as zero. */
  function directorySize(dir) {
    let total = 0
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      try {
        if (entry.isDirectory()) total += directorySize(full)
        else if (entry.isFile()) total += statSync(full).size
      } catch { /* a best-effort metric must not block deletion */ }
    }
    return total
  }

  async function dropProjectionCache(sessionId) {
    const id = String(sessionId)
    const bare = id.startsWith('session-') ? id.slice(8) : id
    const keys = [...new Set([id, bare, `session-${bare}`])]
    try {
      const storageDomain = optionalService('storageDomain')
      const domain = storageDomain?.get?.('session_projcache')
      const table = domain?.table?.('sessions')
      if (table == null) return
      if (typeof table.deleteMany === 'function') {
        await table.deleteMany(keys)
      } else if (typeof table.delete === 'function') {
        for (const key of keys) {
          try { await table.delete(key) } catch { /* best effort */ }
        }
      }
    } catch (error) {
      logger?.warn?.('mcp-bridge: session %s was deleted but projection cache cleanup failed: %s', sessionId, error?.message ?? error)
    }
  }

  async function deleteStoredSession(sessionId, location) {
    const persistence = optionalService('sessionPersistence')
    if (typeof persistence?.stat !== 'function') {
      throw new LifecycleError('SESSION_SAFETY_UNAVAILABLE', 'session persistence cannot verify the current session')
    }
    const snapshot = await persistence.stat(sessionId)
    const current = snapshot?.location
    if (String(snapshot?.header?.id ?? '') !== String(sessionId) || (location !== undefined && current?.path !== location?.path)) {
      throw new LifecycleError('SESSION_SOURCE_CHANGED', `session ${sessionId} no longer has the selected persistence location`)
    }
    // Recheck all safety evidence after the last asynchronous source lookup,
    // immediately before path validation and the synchronous filesystem write.
    const safety = await safetyOf(sessionId)
    const blocked = unsafeReason(safety)
    if (blocked !== undefined) throw new LifecycleError('SESSION_SAFETY_REFUSED', `session ${sessionId} is ${blocked}`)
    if (!safety.archived) throw new LifecycleError('SESSION_NOT_ARCHIVED', `session ${sessionId} is not archived`)
    if (current?.kind !== 'jsonl' || typeof current.path !== 'string' || !isAbsolute(current.path)) {
      throw new LifecycleError('SESSION_PATH_UNSAFE', `session ${sessionId} has no safe JSONL location`)
    }
    const sessionsRoot = join(resolveDshHome(), 'sessions')
    let root
    try {
      root = realpathSync(sessionsRoot)
    } catch {
      throw new LifecycleError('SESSION_PATH_UNSAFE', `the sessions root ${sessionsRoot} does not exist`)
    }
    const dir = dirname(current.path)
    let realDir
    try {
      const stat = lstatSync(dir)
      if (stat.isSymbolicLink()) throw new LifecycleError('SESSION_PATH_UNSAFE', `session directory ${dir} is a symlink`)
      realDir = realpathSync(dir)
    } catch (error) {
      if (error instanceof LifecycleError) throw error
      throw new LifecycleError('SESSION_PATH_UNSAFE', `session directory ${dir} cannot be resolved`)
    }
    const rel = relative(root, realDir)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.split(sep).length < 2) {
      throw new LifecycleError('SESSION_PATH_UNSAFE', `session directory ${realDir} is outside ${root}`)
    }
    if (basename(current.path) === '' || !basename(current.path).startsWith('session.')) {
      throw new LifecycleError('SESSION_PATH_UNSAFE', `unexpected session artifact ${current.path}`)
    }
    const freedBytes = directorySize(realDir)
    try {
      rmSync(realDir, { recursive: true, force: true })
    } catch (error) {
      throw new LifecycleError('SESSION_DELETE_FAILED', `cannot delete ${realDir}: ${error?.message ?? error}`)
    }
    const parentDir = dirname(realDir)
    if (parentDir !== root) {
      try {
        rmdirSync(parentDir)
      } catch { /* ENOTEMPTY/ENOENT are expected; never remove the sessions root */ }
    }
    let stateCleanupFailed = false
    try {
      forget(sessionId)
    } catch (error) {
      stateCleanupFailed = true
      logger?.warn?.('mcp-bridge: session %s was deleted but state cleanup failed: %s', sessionId, error?.message ?? error)
    }
    // Remove derived projection cache through the host storageDomain write chain
    // and notify connected clients before workspace updates broadcast, so cold
    // deleted sessions never resurface under "Ungrouped" in the desktop sidebar.
    await dropProjectionCache(sessionId)
    try {
      ctx.emit?.('api-session/removed', String(sessionId))
    } catch (error) {
      logger?.warn?.('mcp-bridge: session %s was deleted but removal broadcast failed: %s', sessionId, error?.message ?? error)
    }
    try {
      const registry = workspaceRegistry()
      for (const workspace of registry?.list?.() ?? []) {
        if (!(workspace.sessionIds ?? []).map(String).includes(String(sessionId))) continue
        try { await workspace.detachSession?.(sessionId) } catch { /* best effort */ }
      }
      try { await registry?.unpinSession?.(sessionId) } catch { /* best effort */ }
      try { await registry?.unarchiveSession?.(sessionId) } catch { /* best effort */ }
    } catch (error) {
      logger?.warn?.('mcp-bridge: session %s was deleted but registry cleanup failed: %s', sessionId, error?.message ?? error)
    }
    return { path: realDir, freedBytes, stateCleanupFailed }
  }

  /**
   * Archive or delete sessions after strict safety checks.
   *
   * `action: "delete"` is intentionally restricted to sessions the user has
   * already archived; the confirmation rule is enforced by the MCP layer too.
   */
  async function cleanupSessions({
    action = 'archive',
    dryRun = true,
    confirm,
    olderThanMs,
    onlyEphemeral = false,
    onlyBlank = false,
    onlySubagents = false,
    archivedOnly = false,
    sessionIds,
    excludeSessionIds,
    cwd,
    maxCount = DEFAULT_MAX_COUNT,
  } = {}) {
    if (action !== 'archive' && action !== 'delete') throw new LifecycleError('BAD_REQUEST', 'action must be archive or delete')
    // Never infer confirmation from a truthy/falsy accident (`null`, 0, ""):
    // the delete gate is fail-closed unless dryRun is literally true in the
    // request (and only the actual `false` may authorize execution).
    const dryRunFlag = dryRun === undefined ? true : dryRun
    if (typeof dryRunFlag !== 'boolean') throw new LifecycleError('BAD_REQUEST', 'dryRun must be a boolean')
    if (confirm !== undefined && typeof confirm !== 'boolean') throw new LifecycleError('BAD_REQUEST', 'confirm must be a boolean')
    for (const [name, value] of Object.entries({ onlyEphemeral, onlyBlank, onlySubagents, archivedOnly })) {
      if (typeof value !== 'boolean') throw new LifecycleError('BAD_REQUEST', `${name} must be a boolean`)
    }
    if (sessionIds !== undefined) {
      if (!Array.isArray(sessionIds) || sessionIds.some((id) => typeof id !== 'string' || id === '')) {
        throw new LifecycleError('BAD_REQUEST', 'sessionIds must be an array of non-empty strings')
      }
    }
    if (excludeSessionIds !== undefined) {
      if (!Array.isArray(excludeSessionIds) || excludeSessionIds.some((id) => typeof id !== 'string' || id === '')) {
        throw new LifecycleError('BAD_REQUEST', 'excludeSessionIds must be an array of non-empty strings')
      }
    }
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd === '')) throw new LifecycleError('BAD_REQUEST', 'cwd must be a non-empty string')
    const count = finite(maxCount)
    if (maxCount !== undefined && (count === undefined || !Number.isInteger(count) || count < 0)) {
      throw new LifecycleError('BAD_REQUEST', 'maxCount must be a non-negative integer')
    }
    if (olderThanMs !== undefined) {
      const age = finite(olderThanMs)
      if (age === undefined || age < 0) throw new LifecycleError('BAD_REQUEST', 'olderThanMs must be a non-negative number')
    }
    if (action === 'delete' && dryRunFlag !== true && confirm !== true) {
      throw new LifecycleError('CONFIRMATION_REQUIRED', 'action "delete" with dryRun:false requires confirm:true')
    }
    const include = sessionIds === undefined ? undefined : new Set(sessionIds)
    const exclude = new Set(excludeSessionIds ?? [])
    const archived = archivedSet(workspaceRegistry())
    const limit = Math.max(0, Math.min(count ?? DEFAULT_MAX_COUNT, 500))
    const threshold = finite(olderThanMs)
    const wantedCwd = cwd === undefined ? undefined : resolve(cwd)
    const listing = await cleanupCandidates()
    // Filter by archive state before the limit window. A large set of old
    // already-archived sessions must not consume `limit` and starve an
    // explicit archive request; likewise delete must see archived rows.
    const prefilter = action === 'archive'
      ? (sessionIds === undefined && !archivedOnly ? (row) => !archived.has(row.sessionId) : () => true)
      : (sessionIds === undefined ? (row) => archived.has(row.sessionId) : () => true)
    const candidates = listing.rows
      .filter(prefilter)
      .filter((row) => include === undefined || include.has(row.sessionId))
      .filter((row) => !exclude.has(row.sessionId))
      .filter((row) => !onlyEphemeral || isTrackedEphemeral(row.sessionId))
      .filter((row) => !onlyBlank || row.blank === true)
      .filter((row) => !onlySubagents || row.origin === 'subagent' || (typeof row.parentSessionId === 'string' && row.parentSessionId !== ''))
      .filter((row) => !archivedOnly || archived.has(row.sessionId))
      .filter((row) => wantedCwd === undefined || (typeof row.cwd === 'string' && resolve(row.cwd) === wantedCwd))
      .filter((row) => threshold === undefined || (typeof row.updatedAt === 'number' && now() - row.updatedAt >= threshold))
      .sort((left, right) => (left.updatedAt ?? Infinity) - (right.updatedAt ?? Infinity))
    const selected = candidates.slice(0, limit)
    const results = []
    let freedBytes = 0
    for (const row of selected) {
      const safety = await safetyOf(row.sessionId, { allowIdleLive: action === 'archive' })
      const base = {
        sessionId: row.sessionId,
        archived: safety.archived,
        live: safety.live,
        running: safety.running,
        pinned: safety.pinned,
        pending: safety.pending,
      }
      const blocked = unsafeReason(safety, { allowIdleLive: action === 'archive' })
      if (blocked !== undefined) {
        results.push({ ...base, outcome: 'skipped', reason: blocked })
        continue
      }
      if (action === 'archive') {
        if (safety.archived) {
          results.push({ ...base, outcome: 'skipped', reason: 'already-archived' })
          continue
        }
        if (dryRunFlag) {
          results.push({ ...base, outcome: 'would-archive', reason: 'eligible' })
          continue
        }
        const outcome = await archiveIfSafe(row.sessionId, 'cleanup')
        results.push({
          ...base,
          outcome: outcome.archived ? 'archived' : 'skipped',
          reason: outcome.reason,
          ...(outcome.stateCleanupFailed ? { stateCleanupFailed: true } : {}),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        })
        continue
      }
      if (!safety.archived) {
        results.push({ ...base, outcome: 'skipped', reason: 'not-archived' })
        continue
      }
      if (dryRunFlag) {
        let path
        try {
          const location = row.location ?? (await optionalService('sessionPersistence')?.stat?.(row.sessionId))?.location
          if (location?.path !== undefined) path = dirname(location.path)
        } catch { /* report a pathless dry-run */ }
        results.push({
          ...base,
          outcome: 'would-delete',
          reason: 'eligible',
          ...(path === undefined ? {} : { path }),
        })
        continue
      }
      try {
        const removed = await deleteStoredSession(row.sessionId, row.location)
        freedBytes += removed.freedBytes
        results.push({
          ...base,
          outcome: 'deleted',
          reason: 'cleanup',
          path: removed.path,
          freedBytes: removed.freedBytes,
          ...(removed.stateCleanupFailed ? { stateCleanupFailed: true } : {}),
        })
      } catch (error) {
        results.push({ ...base, outcome: 'skipped', reason: error?.code ?? 'DELETE_FAILED', error: String(error?.message ?? error) })
      }
    }
    return {
      action,
      dryRun: dryRunFlag,
      ...(listing.warnings.length === 0 ? {} : { warnings: listing.warnings, partial: true }),
      scanned: candidates.length,
      selected: selected.length,
      truncated: candidates.length > selected.length,
      results,
      archived: results.filter((row) => row.outcome === 'would-archive' || row.outcome === 'archived').length,
      deleted: results.filter((row) => row.outcome === 'would-delete' || row.outcome === 'deleted').length,
      ...(action === 'delete' ? { freedBytes } : {}),
    }
  }

  function status() {
    const state = snapshot()
    return {
      stateFile: stateStore.path,
      version: stateStore.version,
      tracked: Object.keys(state.tracked).length,
      ephemeral: Object.values(state.tracked).filter((entry) => entry.ephemeral === true).length,
      reuseKeys: Object.keys(state.reuseKeys).length,
      modes: Object.keys(state.modes).length,
      sweeper: {
        active: timer !== undefined,
        intervalMs: config.ephemeralSweepIntervalMs,
        idleArchiveMs: config.ephemeralIdleArchiveMs,
        maxEphemeralSessions: config.maxEphemeralSessions,
        lastRunAt: lastSweepAt ?? null,
        lastRun: lastSweep,
        runs: sweepRuns,
        archivedBySweeper,
      },
      gc: { lastRunAt: lastGcAt ?? null, lastRun: lastGc },
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  return {
    start,
    stop,
    gc,
    sweep,
    status,
    sessionExists,
    lookupReuse,
    registerReuse,
    track,
    touch,
    trackedOf,
    isTrackedEphemeral,
    isArchived,
    isPinned,
    isLive,
    forget,
    archiveIfSafe,
    cleanupSessions,
    _snapshot: snapshot,
  }
}
