/**
 * DSH Host operations behind the MCP tools.
 *
 * Everything here is a thin, defensive wrapper over live Cordis services:
 * it validates arguments, passes a real `AbortSignal` where the host requires
 * one, converts host types to plain JSON, and maps failures to a small set of
 * stable error codes the MCP layer can report to the caller.
 *
 * Two host rules are load-bearing and easy to get wrong, so they are stated
 * once here and followed everywhere below:
 *
 * 1. **`sessionController` needs an explicit signal.** `list`, `search`,
 *    `prompt`, `events`, `state`, `wait` and `projections` call
 *    `signal.throwIfAborted()` internally; omitting it throws a `TypeError`
 *    instead of doing the work. The mutating calls (`create`, `selectModel`,
 *    `rename`, `fork`, `updateQueue`, `cancel`) take no signal.
 * 2. **Plan mode and permission presets are not root services.** `planMode`
 *    lives inside each agent preset's isolated group, so `ctx.get('planMode')`
 *    is `undefined` at the application root. Switching either one must go
 *    through the session's own agent and the command runtime, which merges the
 *    per-agent command layers: `/plan`, `/plan off` and `/permission <name>`.
 *    Reading them is projection-only (`values.plan`, `values.permissions`).
 *
 * @module @local/dsh-mcp-bridge/src/dsh-ops
 */

import { randomUUID } from 'node:crypto'

/** A failure the MCP caller should see as a tool error, with a stable code. */
export class OpsError extends Error {
  /**
   * @param {string} code - stable machine-readable code.
   * @param {string} message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'OpsError'
    this.code = code
  }
}

/** Subagent-shaped failure codes coming back from `resolveAgent`. */
const AGENT_RESULT_ERROR_HINT = Object.freeze({
  'session/not-found': 'SESSION_NOT_FOUND',
  'session/agent-busy': 'SESSION_BUSY',
  'session/writer-held': 'SESSION_BUSY',
  'gateway/internal': 'HOST_ERROR',
})

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Text blocks of a message-like value, joined. */
function textOf(message) {
  if (!isPlainObject(message) || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Collapse one session wire event into the shape MCP callers consume.
 *
 * @param {{type: string, seq: number, time: number, data: unknown}} event - wire event.
 * @returns {object} a compact record.
 */
export function summarizeEvent(event) {
  const base = { seq: event.seq, time: event.time, type: event.type }
  const data = isPlainObject(event.data) ? event.data : {}
  switch (event.type) {
    case 'user/message':
      return { ...base, role: 'user', text: textOf(data) }
    case 'assistant/message':
      return {
        ...base,
        role: 'assistant',
        text: textOf(data.message),
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        ...(data.usage === undefined ? {} : { usage: data.usage }),
      }
    case 'tool/call':
      return {
        ...base,
        role: 'tool-call',
        tool: typeof data.name === 'string' ? data.name : 'unknown',
        callId: data.callId,
        arguments: typeof data.arguments === 'string' ? truncate(data.arguments, 2000) : undefined,
      }
    case 'tool/result': {
      const message = isPlainObject(data.message) ? data.message : {}
      return {
        ...base,
        role: 'tool-result',
        callId: message.toolCallId,
        text: truncate(textOf(message), 4000),
        ...(data.error === undefined ? {} : { error: data.error }),
        ...(message.isError === true ? { isError: true } : {}),
      }
    }
    case 'turn/end':
      return { ...base, role: 'turn-end', reason: isPlainObject(data.reason) ? data.reason.kind : data.reason }
    case 'turn/start':
      return { ...base, role: 'turn-start', turn: data.turn }
    default:
      return base
  }
}

function truncate(text, limit) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`
}

/** JSON-safe copy of a host value (projections are already JSON). */
function plain(value) {
  if (value === undefined || value === null) return value ?? null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

/**
 * Projection values that grow with the conversation and matter only for deep
 * diagnostics. They are excluded from the default reply: one long session's
 * `contextHeaders` alone measured ~405 KB, and every MCP client that persists
 * large tool text ends up spilling it to `steps/<n>/output.txt`. Callers that
 * really want the raw projection pass `fullProjections: true`.
 */
const HEAVY_PROJECTION_KEYS = Object.freeze(['contextHeaders', 'turnOutline', 'contextTimeline', 'contextActivity'])
const HEAVY_PROJECTION_SET = new Set(HEAVY_PROJECTION_KEYS)

/**
 * Order used when a projection has to be cut to fit its byte budget. The
 * fields callers act on come first; unknown future fields are kept last so a
 * new heavy diagnostic cannot crowd out `plan` or `permissions`.
 */
const PROJECTION_PRIORITY = Object.freeze([
  'title',
  'goal',
  'plan',
  'permissions',
  'modelSelection',
  'tokenUsage',
  'contextPressure',
  'contextBreakdown',
  'sessionStats',
  'sessionListMetadata',
  'workingDirectory',
  'agentPreset',
  'todos',
  'inbox',
  'userQuestions',
  'agentTeam',
  'subagent',
  'subagentTiming',
  'subagentCatalog',
  'imageLimits',
  'costUsage',
  'conversationContinuation',
])

/** Compact byte size of a JSON value, matching what the MCP text block costs. */
function compactBytes(value) {
  return Buffer.byteLength(JSON.stringify(value))
}

/**
 * Return a bounded projection view.
 *
 * The default drops the conversation-sized diagnostic fields and then keeps
 * the highest-priority remaining fields until `budget` bytes. Omitted keys are
 * reported so callers can decide to re-read with `fullProjections`.
 *
 * @param {unknown} values - raw `projection.values`.
 * @param {{budget?: number, full?: boolean}} [options] - view controls.
 * @returns {{values: object, omitted: string[], bytes: number, full: boolean}}
 */
export function slimProjections(values, { budget = 16_384, full = false } = {}) {
  if (!isPlainObject(values)) return { values: {}, omitted: [], bytes: 2, full: false }
  if (full === true) return { values, omitted: [], bytes: compactBytes(values), full: true }
  const keys = Object.keys(values)
  const ordered = [
    ...PROJECTION_PRIORITY.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !PROJECTION_PRIORITY.includes(key)).sort(),
  ]
  const out = {}
  const omitted = []
  for (const key of ordered) {
    if (HEAVY_PROJECTION_SET.has(key)) {
      omitted.push(key)
      continue
    }
    let value = values[key]
    // Individual todos are cheap but a long session can accumulate hundreds.
    if (key === 'todos' && Array.isArray(value) && value.length > 50) value = value.slice(0, 50)
    const candidate = { ...out, [key]: value }
    if (compactBytes(candidate) > budget) {
      omitted.push(key)
      continue
    }
    out[key] = value
  }
  return { values: out, omitted, bytes: compactBytes(out), full: false }
}

/**
 * Build the operations object for one plugin lifetime.
 *
 * @param {object} options - dependencies.
 * @param {import('@deepseek-ai/cordis').Context} options.ctx - plugin context.
 * @param {object} options.config - normalized plugin config.
 * @param {object} options.gate - the interaction gate.
 * @param {{info: Function, warn: Function, error: Function}} options.logger - host logger.
 * @param {{get: Function, abort: Function}} options.life - plugin-lifetime abort handle.
 * @returns {object} operations.
 */
export function createOps({ ctx, config, gate, logger, life, lifecycle }) {
  /**
   * Compose the plugin lifetime with an optional per-call timeout.
   *
   * @param {number} [timeoutMs] - per-call budget.
   * @returns {AbortSignal} a signal that aborts on unload or timeout.
   */
  function signalFor(timeoutMs) {
    if (timeoutMs === undefined || timeoutMs === null || timeoutMs <= 0) return life.signal
    return AbortSignal.any([life.signal, AbortSignal.timeout(timeoutMs)])
  }

  /**
   * Require one service, with an actionable error when the deployment lacks it.
   *
   * @param {string} name - Cordis service key.
   * @returns {any} the service.
   */
  function service(name) {
    const value = ctx.get(name)
    if (value === undefined) throw new OpsError('SERVICE_UNAVAILABLE', `the DSH service "${name}" is not composed in this profile`)
    return value
  }

  /** sessionController, always required. */
  function sessions() {
    return service('sessionController')
  }

  /** Optional service: absent is a normal state, never an error. */
  function optionalService(name) {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }

  /**
   * Compact active-run summary for wait/getSession.
   *
   * The workflow plugin is optional and may unload mid-call; a missing or
   * failing service must never turn a session read into an error.
   *
   * @param {string} sessionId - owning session.
   * @returns {Promise<object[] | undefined>} up to five compact runs.
   */
  async function workflowProgressOf(sessionId) {
    const workflow = optionalService('zcodeWorkflow')
    if (workflow?.progress === undefined) return undefined
    try {
      const result = await workflow.progress({ sessionId, limit: 5 })
      const runs = Array.isArray(result?.runs) ? result.runs : []
      return runs.length === 0 ? undefined : runs
    } catch {
      return undefined
    }
  }

  /**
   * Resolve a live agent for command execution, mapping the host's failure
   * union to an OpsError instead of leaking `{error}` downstream.
   *
   * @param {string} sessionId - session to resume or reuse.
   * @param {number} [timeoutMs] - budget for the resume.
   * @returns {Promise<any>} the live agent.
   */
  async function requireAgent(sessionId, timeoutMs) {
    const controller = sessions()
    const result = await controller.resolveAgent(sessionId, signalFor(timeoutMs))
    if (result?.agent !== undefined) return result.agent
    const code = result?.error?.code ?? 'gateway/internal'
    throw new OpsError(AGENT_RESULT_ERROR_HINT[code] ?? 'HOST_ERROR', `cannot resolve a live agent for ${sessionId}: ${code}`)
  }

  /** @param {string} sessionId @returns {Promise<object>} passive session state. */
  async function stateOf(sessionId, timeoutMs) {
    return await sessions().state({ sessionId }, signalFor(timeoutMs))
  }

  /** @param {string} sessionId @returns {Promise<object>} projection values, or `{}`. */
  async function projectionsOf(sessionId, timeoutMs) {
    const value = await sessions().projections({ sessionId }, signalFor(timeoutMs))
    if (value === null || value === undefined) return { kind: 'absent', values: {} }
    if (value.kind === 'migration-required') return { kind: 'migration-required', values: plain(value.values) ?? {} }
    return { kind: 'sequenced', asOfSeq: value.asOfSeq, values: plain(value.values) ?? {} }
  }

  /**
   * One root session id for a session, without resuming it.
   *
   * A live agent answers directly. A **cold** subagent session is the case that needs the
   * persisted lineage: binding its mode by the child id would silently do nothing, because
   * the gate resolves the root from the live agent at question time and would look up the
   * root's binding instead. `sessionQuery.readSession` reads the immutable header without
   * resuming anything, so the parent chain can be walked a few levels up.
   *
   * @param {string} sessionId - any session id, live or cold.
   * @returns {Promise<string>} the root session id (the id itself for an ordinary session).
   */
  async function rootIdOf(sessionId) {
    const live = ctx.get('agents')?.get?.(sessionId)
    if (live !== undefined && live !== null) {
      const root = gate.rootSessionIdOf(live)
      if (root !== '') return root
    }
    let current = sessionId
    for (let depth = 0; depth < 8; depth += 1) {
      const header = await persistedHeader(current)
      if (header === undefined || header.origin !== 'subagent' || typeof header.parentSession !== 'string') return current
      current = header.parentSession
    }
    return current
  }

  /**
   * Read one session's immutable header without resuming it.
   *
   * @param {string} sessionId - session id.
   * @returns {Promise<object | undefined>} the header, or undefined when it cannot be read.
   */
  async function persistedHeader(sessionId) {
    const memory = ctx.get('sessions')?.get?.(sessionId)
    if (memory?.header !== undefined) return memory.header
    const query = ctx.get('sessionQuery')
    if (query?.readSession === undefined) return undefined
    try {
      const snapshot = await query.readSession(sessionId)
      // `SessionLogSnapshot` carries the cloned header as `session` (verified in
      // @deepseek-ai/dsh-session-query `readSession`: `{ session, inheritedEventCount,
      // events }`). `header` is tolerated as a fallback only so an older or repackaged
      // host that names the field differently still resolves the lineage — reading the
      // wrong field silently degrades to "no parent", which is exactly the bug this
      // guard exists to prevent.
      const header = snapshot?.session ?? snapshot?.header
      if (header === undefined) {
        logger.warn('mcp-bridge: %s returned no session header for %s', 'sessionQuery.readSession', sessionId)
      }
      return header
    } catch (error) {
      logger.warn('mcp-bridge: cannot read the header of %s: %s', sessionId, error?.message ?? error)
      return undefined
    }
  }

  /**
   * Recent session output after one cursor, oldest first.
   *
   * @param {string} sessionId - session to read.
   * @param {number} afterSeq - exclusive lower bound.
   * @param {number} [maxMessages] - page budget.
   * @returns {Promise<object[]>} summarized records.
   */
  async function recentOutput(sessionId, afterSeq, maxMessages = 40) {
    const page = await sessions().events({ address: { kind: 'session', sessionId }, maxMessages }, signalFor(config.maxWaitMs))
    return (page?.records ?? [])
      .filter((record) => record?.type === 'event' && typeof record.event?.seq === 'number' && record.event.seq > (afterSeq ?? -1))
      .map((record) => summarizeEvent(record.event))
  }

  /**
   * Determine whether a session state snapshot represents a fully settled turn.
   *
   * @param {object | undefined | null} state - session state snapshot.
   * @returns {boolean} true only when not running and no queued or pending input remains.
   */
  function isStateSettled(state) {
    if (!state || typeof state !== 'object') return false
    if (state.running === true) return false
    if (Array.isArray(state.queue) && state.queue.length > 0) return false
    if (Array.isArray(state.pendingInput) && state.pendingInput.length > 0) return false
    return state.running === false
  }

  /**
   * Build a structured follow-up directive telling the caller which MCP tool
   * to invoke next whenever a turn or interaction has not yet settled.
   *
   * @param {object} params - directive payload.
   * @param {string} params.reason - unsettled state label.
   * @param {string} params.nextTool - recommended next MCP tool name.
   * @param {object} params.nextArgs - arguments for `nextTool`.
   * @param {string} params.instruction - imperative guidance for the calling agent.
   * @returns {object} structured monitoring directive.
   */
  function buildMonitoring({ reason, nextTool, nextArgs, instruction }) {
    return {
      required: true,
      reason,
      nextTool,
      nextArgs,
      instruction,
    }
  }

  /**
   * Build the `input-required` monitoring directive from pending bridge interactions.
   *
   * @param {string} sessionId - owning session id.
   * @param {object[]} [pendingInteractions] - pending bridge interaction summaries.
   * @param {string} [instruction] - override instruction text.
   * @returns {object} structured monitoring directive.
   */
  function inputRequiredMonitoring(sessionId, pendingInteractions, instruction) {
    const first = pendingInteractions?.[0]
    const interactionId = first?.id
    return buildMonitoring({
      reason: 'input-required',
      nextTool: interactionId ? 'dsh_respond_interaction' : 'dsh_list_pending_interactions',
      nextArgs: interactionId ? { interactionId } : { sessionId },
      instruction:
        instruction ??
        'Turn is paused waiting for an interaction decision. Inspect pendingInteractions and call dsh_respond_interaction, then call dsh_wait_session until reason is "idle" (turnSettled: true).',
    })
  }

  /**
   * Attach `turnSettled` and (when unsettled) a `monitoring` directive to a
   * `waitForSession` outcome.
   *
   * @param {object} result - raw wait outcome.
   * @param {number} [afterSeq] - fallback cursor when `result.cursor` is nullish.
   * @returns {object} annotated wait outcome.
   */
  function annotateWaitResult(result, afterSeq) {
    if (result.reason === 'idle') {
      return { ...result, turnSettled: true }
    }
    const cursor = result.cursor ?? afterSeq
    if (result.reason === 'input-required') {
      return {
        ...result,
        turnSettled: false,
        monitoring: inputRequiredMonitoring(result.sessionId, result.pendingInteractions),
      }
    }
    return {
      ...result,
      turnSettled: false,
      monitoring: buildMonitoring({
        reason: result.reason,
        nextTool: 'dsh_wait_session',
        nextArgs: {
          sessionId: result.sessionId,
          ...(typeof cursor === 'number' ? { afterSeq: cursor } : {}),
        },
        instruction:
          'Turn has NOT finished yet. Continue monitoring by calling dsh_wait_session in a loop (and answering any input-required prompts via dsh_respond_interaction) until reason is "idle" and turnSettled is true.',
      }),
    }
  }

  /**
   * Add the session-hygiene reminder to a settled idle wait when the session is
   * tracked as ephemeral.
   *
   * The reminder is deliberately a nudge, not a side effect: archiving here
   * would race a caller that wants one more turn. A caller that is finished
   * calls `dsh_archive_session`; otherwise the idle sweeper archives it.
   *
   * @param {object} result - annotated wait outcome (sendMessage or waitSession result).
   * @param {string} sessionId - session the wait targeted.
   * @returns {object} the same result, plus `hygieneHint` when applicable.
   */
  function attachEphemeralIdleHint(result, sessionId) {
    if (result?.reason !== 'idle' || result.turnSettled !== true || result.waitSkipped === true) return result
    if (lifecycle?.isTrackedEphemeral?.(sessionId) !== true) return result
    return {
      ...result,
      hygieneHint:
        'This ephemeral session has settled and is idle. Call dsh_archive_session now if the work is finished; otherwise it will be archived automatically once it stays idle.',
    }
  }

  /**
   * Read one session's settlement after an action that may have resumed work.
   *
   * Unlike `waitForSession` this never blocks: it snapshots the passive state and turns it
   * into `turnSettled` plus a `monitoring` directive when the caller must keep watching.
   * It exists for tools that are not themselves waits but can start or resume a turn —
   * `dsh_run_command` (a command with a message), queue steering/editing, and cancellation
   * (a cancelled turn can still be winding down).
   *
   * @param {string} sessionId - session to inspect.
   * @param {{queuedReason?: string}} [options] - label used when the session is not running but still has work.
   * @returns {Promise<{turnSettled: boolean, monitoring?: object}>} settlement annotation.
   */
  async function settlementOf(sessionId, options = {}) {
    const state = plain(await stateOf(sessionId, 30_000))
    const pending = gate.listPending(sessionId)
    if (pending.length > 0) {
      return { turnSettled: false, monitoring: inputRequiredMonitoring(sessionId, pending) }
    }
    if (isStateSettled(state)) return { turnSettled: true }
    return {
      turnSettled: false,
      monitoring: buildMonitoring({
        reason: state?.running === true ? 'running' : options.queuedReason ?? 'queued',
        nextTool: 'dsh_wait_session',
        nextArgs: {
          sessionId,
          ...(typeof state?.cursor === 'number' ? { afterSeq: state.cursor } : {}),
        },
        instruction:
          'The session is NOT idle after this action. Continue monitoring with dsh_wait_session until reason is "idle" and turnSettled is true.',
      }),
    }
  }

  /**
   * Wait for one turn to settle, an MCP-suspended interaction to appear, or the
   * budget to expire.
   *
   * `sessionController.wait` alone is not enough: when this bridge suspends an
   * approval or question, the session becomes `input-required` but the answer
   * will never come from the GUI, so the caller must be told immediately
   * instead of burning its whole timeout. Conversely a GUI-owned question
   * resolves through `wait`, so both sources are raced.
   *
   * @param {object} request - wait parameters.
   * @param {string} request.sessionId - session to watch.
   * @param {number} [request.afterSeq] - only report output newer than this.
   * @param {number} request.timeoutMs - budget in milliseconds.
   * @param {number} [request.maxMessages] - output page budget.
   * @returns {Promise<object>} a wait result with `reason` and `assistantOutput`.
   */
  async function waitForSession({ sessionId, afterSeq, timeoutMs, maxMessages = 40 }) {
    const controller = sessions()
    const deadline = Date.now() + timeoutMs
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const pending = gate.listPending(sessionId)
      if (pending.length > 0) {
        return annotateWaitResult(
          {
            reason: 'input-required',
            sessionId,
            pendingInteractions: pending,
            cursor: (await stateOf(sessionId, 15_000)).cursor,
            assistantOutput: await recentOutput(sessionId, afterSeq, maxMessages).catch(() => []),
          },
          afterSeq,
        )
      }
      const remaining = deadline - Date.now()
      if (remaining <= 120) {
        const state = plain(await stateOf(sessionId, 15_000))
        // Guard against a turn completing right as the local poll budget expires.
        const reason = isStateSettled(state) ? 'idle' : 'timeout'
        return annotateWaitResult(
          {
            reason,
            sessionId,
            cursor: state?.cursor ?? null,
            state,
            assistantOutput: await recentOutput(sessionId, afterSeq, maxMessages).catch(() => []),
          },
          afterSeq,
        )
      }

      const waitController = new AbortController()
      let timer
      const race = Promise.race([
        controller.wait({ sessionId, timeoutMs: remaining, afterSeq, maxMessages }, waitController.signal).then(
          (value) => ({ kind: 'wait', value }),
          (error) => ({ kind: 'error', error }),
        ),
        gate.waitForActivity(sessionId, waitController.signal).then(
          (event) => ({ kind: 'activity', event }),
          () => ({ kind: 'idle-abort' }),
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'deadline' }), remaining + 250)
          timer.unref?.()
        }),
      ])
      const outcome = await race
      clearTimeout(timer)
      waitController.abort()

      if (outcome.kind === 'error') throw outcome.error
      if (outcome.kind === 'deadline') continue
      if (outcome.kind === 'activity') continue
      if (outcome.kind === 'wait') {
        const value = outcome.value
        const assistantOutput = (value.output?.records ?? [])
          .filter((record) => record?.type === 'event' && typeof record.event?.seq === 'number' && record.event.seq > (afterSeq ?? -1))
          .map((record) => summarizeEvent(record.event))
        const plainState = plain(value.state)
        const stillPending = gate.listPending(sessionId)
        if (stillPending.length > 0) {
          return annotateWaitResult(
            {
              reason: 'input-required',
              sessionId,
              pendingInteractions: stillPending,
              cursor: value.state?.cursor ?? null,
              state: plainState,
              assistantOutput,
            },
            afterSeq,
          )
        }
        const reason = value.reason === 'timeout' && isStateSettled(plainState) ? 'idle' : value.reason
        return annotateWaitResult(
          {
            reason,
            sessionId,
            cursor: value.state?.cursor ?? null,
            state: plainState,
            assistantOutput,
            truncated: value.output?.truncated === true,
          },
          afterSeq,
        )
      }
    }
  }

  /**
   * Apply the optional session settings a caller asked for at creation or
   * reconfiguration time.
   *
   * Plan and permission go through `/plan` and `/permission <name>` on the
   * session's own agent; `commands.execute` returns `undefined` for an unknown
   * command, an empty line, or a denied scope, which becomes an error here.
   *
   * @param {string} sessionId - target session.
   * @param {object} settings - requested settings.
   * @returns {Promise<object>} what was applied.
   */
  async function applySessionSettings(sessionId, settings, timeoutMs) {
    const applied = {}
    const controller = sessions()
    if (settings.model !== undefined) {
      const selection = isPlainObject(settings.model) ? settings.model : { model: String(settings.model) }
      if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
        throw new OpsError('BAD_REQUEST', 'model must be {provider, model, reasoningEffort?}')
      }
      const value = await controller.selectModel({
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      })
      applied.model = plain(value?.selected ?? selection)
    }
    if (settings.cwd !== undefined) {
      const workingDirectory = service('workingDirectory')
      const agent = await requireAgent(sessionId, timeoutMs)
      applied.cwd = await workingDirectory.set(agent, String(settings.cwd), signalFor(timeoutMs))
    }
    if (settings.permissionPreset !== undefined || settings.planMode !== undefined) {
      const agent = await requireAgent(sessionId, timeoutMs)
      const commands = service('commands')
      if (settings.permissionPreset !== undefined) {
        const line = `/permission ${String(settings.permissionPreset).trim()}`
        const outcome = commandOutcome(await commands.execute(agent, line, [], signalFor(timeoutMs)), line)
        applied.permissionPreset = outcome
        if (outcome.kind === 'error') throw new OpsError('BAD_PERMISSION_PRESET', outcome.text)
      }
      if (settings.planMode !== undefined) {
        const line = settings.planMode === true ? '/plan' : '/plan off'
        applied.planMode = commandOutcome(await commands.execute(agent, line, [], signalFor(timeoutMs)), line)
      }
    }
    if (settings.interactionMode !== undefined) {
      const root = await rootIdOf(sessionId)
      applied.interactionMode = gate.setMode(root, String(settings.interactionMode))
      if (root !== sessionId) applied.interactionModeRoot = root
    }
    return applied
  }

  /** One workspace as plain JSON. */
  async function workspaceSummary(workspace) {
    let status = 'ok'
    try {
      status = await workspace.status()
    } catch {
      status = 'unknown'
    }
    return {
      id: String(workspace.id),
      path: workspace.path,
      title: workspace.title,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
      sessionIds: (workspace.sessionIds ?? []).map(String),
      status,
    }
  }

  /** sessionId -> workspace summary, built from one registry read. */
  function workspaceIndex() {
    const registry = ctx.get('workspaceRegistry')
    const index = new Map()
    if (registry === undefined) return { index, workspaces: [] }
    const workspaces = registry.list()
    for (const workspace of workspaces) {
      for (const sessionId of workspace.sessionIds ?? []) {
        index.set(String(sessionId), workspace)
      }
    }
    return { index, workspaces }
  }

  /**
   * Read a child Session straight from persistence when the controller's
   * subagent address cannot resolve it (ZCode actors).
   *
   * This preserves the controller's authorization rule: the stored header must
   * name the supplied parent as its parent. The page is the trailing window of
   * events, not a message-aligned controller page, so it reports `hasMore`
   * rather than pretending to be identical.
   */
  async function readStoredChildEvents({ parentSessionId, childSessionId, throughSeq, beforeSeq, maxMessages }) {
    const persistence = optionalService('sessionPersistence')
    if (persistence?.open === undefined) {
      throw new OpsError('SERVICE_UNAVAILABLE', 'sessionPersistence is not composed, so this actor transcript cannot be read')
    }
    let handle
    try {
      handle = await persistence.open(childSessionId, 'read', { signal: signalFor(config.maxWaitMs) })
    } catch (error) {
      throw new OpsError('SUBAGENT_NOT_FOUND', `cannot open actor session ${childSessionId}: ${error?.message ?? String(error)}`)
    }
    try {
      if (handle.header?.parentSession !== parentSessionId) {
        throw new OpsError('UNAUTHORIZED_SUBAGENT', `session ${childSessionId} is not a child of ${parentSessionId}`)
      }
      const read = await handle.read(0, undefined, { signal: signalFor(config.maxWaitMs) })
      let events = read.events ?? []
      if (throughSeq !== undefined) events = events.filter((event) => event.seq <= Number(throughSeq))
      if (beforeSeq !== undefined) events = events.filter((event) => event.seq < Number(beforeSeq))
      const budget = Math.max(1, Math.min(Number(maxMessages) || 40, 400))
      const hasMore = events.length > budget
      const page = hasMore ? events.slice(-budget) : events
      return {
        cursor: page.length === 0 ? null : page[page.length - 1].seq,
        hasMore,
        events: page.map(summarizeEvent),
        source: 'persistence',
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  return {
    // ---------------------------------------------------------------- discovery
    /** List workspaces with their sessions and directory status. */
    async listWorkspaces() {
      const registry = service('workspaceRegistry')
      const workspaces = registry.list()
      return { workspaces: await Promise.all(workspaces.map(workspaceSummary)) }
    },

    /** Create (or reuse) a workspace for an existing directory. */
    async createWorkspace({ path: directory, title }) {
      if (typeof directory !== 'string' || directory.trim() === '') throw new OpsError('BAD_REQUEST', 'path is required')
      const controller = service('workspaceController')
      const created = await controller.create({ path: directory.trim(), ...(typeof title === 'string' ? { title } : {}) })
      const registry = ctx.get('workspaceRegistry')
      const lookup = created?.workspace?.id ?? created?.id
      const workspace = lookup === undefined ? undefined : registry?.get?.(lookup)
      if (workspace !== undefined && workspace !== null) return { workspace: await workspaceSummary(workspace) }
      return { workspace: plain(created) }
    },

    /**
     * List visible sessions, optionally filtered by workspace or a content query.
     *
     * Projections (title, plan, permissions) are opt-in because reading them
     * for every session costs a full cold projection pass.
     */
    async listSessions({ workspaceId, query, includeSubagents = false, limit = 30, includeProjections = false } = {}) {
      const controller = sessions()
      const { index } = workspaceIndex()
      /** @type {Set<string>} */
      let wanted
      if (typeof query === 'string' && query.trim() !== '') {
        const search = await controller.search({ query: query.trim() }, signalFor(config.maxWaitMs))
        wanted = new Set((search.items ?? []).map((item) => String(item.sessionId)))
      }
      const list = await controller.list({}, signalFor(config.maxWaitMs))
      const rows = []
      for (const summary of list.items ?? []) {
        const sessionId = String(summary.sessionId)
        if (wanted !== undefined && !wanted.has(sessionId)) continue
        const isSubagent = summary.origin === 'subagent' || summary.parentSessionId !== undefined
        if (isSubagent && includeSubagents !== true) continue
        const workspace = index.get(sessionId)
        if (typeof workspaceId === 'string' && workspaceId !== '' && String(workspace?.id ?? '') !== workspaceId) continue
        rows.push({
          sessionId,
          updatedAt: summary.updatedAt,
          running: summary.running === true,
          blank: summary.blank === true,
          agentAvailable: summary.agentAvailable === true,
          cwd: summary.cwd,
          parentSessionId: summary.parentSessionId === undefined ? undefined : String(summary.parentSessionId),
          origin: summary.origin,
          workspaceId: workspace === undefined ? undefined : String(workspace.id),
          workspaceTitle: workspace?.title,
        })
      }
      rows.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
      const sliced = rows.slice(0, Math.max(1, Math.min(Number(limit) || 30, 200)))
      if (includeProjections === true) {
        await Promise.all(
          sliced.slice(0, 25).map(async (row) => {
            try {
              const projections = await projectionsOf(row.sessionId, 15_000)
              // A list page must stay small: keep only the light fields and drop
              // conversation-sized diagnostics (`contextHeaders`, timelines).
              const view = slimProjections(projections.values, { budget: 2_048 })
              row.projections = view.values
              row.projectionKind = projections.kind
              if (view.omitted.length > 0) row.projectionsOmitted = view.omitted
            } catch (error) {
              row.projectionError = String(error?.message ?? error)
            }
          }),
        )
      }
      return { sessions: sliced, total: rows.length, truncated: rows.length > sliced.length }
    },

    /**
     * Full state of one session: state, projections, model, mode, pending interactions.
     *
     * `projections` is a bounded view by default (conversation-sized diagnostics
     * such as `contextHeaders` are dropped); pass `fullProjections: true` for the
     * raw host projection.
     */
    async getSession({ sessionId, includeRecentEvents = false, maxMessages = 20, fullProjections = false } = {}) {
      requireId(sessionId, 'sessionId')
      const controller = sessions()
      const [state, projections] = await Promise.all([stateOf(sessionId, 30_000), projectionsOf(sessionId, 30_000)])
      const projectionView = slimProjections(projections.values, { budget: 16_384, full: fullProjections === true })
      const liveAgent = ctx.get('agents')?.get?.(sessionId)
      const { index } = workspaceIndex()
      const workspace = index.get(sessionId)
      const summary = {
        sessionId,
        state: plain(state),
        projections: projectionView.values,
        projectionKind: projections.kind,
        projectionsBytes: projectionView.bytes,
        ...(projectionView.omitted.length === 0 ? {} : { projectionsOmitted: projectionView.omitted }),
        ...(fullProjections === true ? { projectionsFull: true } : {}),
        cwd: liveAgent?.session?.header?.cwd,
        agentPreset: liveAgent?.session?.header?.agentPreset,
        workspaceId: workspace === undefined ? undefined : String(workspace.id),
        workspacePath: workspace?.path,
        workspaceTitle: workspace?.title,
        live: liveAgent !== undefined && liveAgent !== null,
        interactionMode: gate.modeOf(await rootIdOf(sessionId)),
        pendingInteractions: gate.listPending(sessionId),
      }
      if (liveAgent !== undefined && liveAgent !== null) {
        try {
          const model = liveAgent.model?.current?.()
          if (model !== undefined) summary.model = plain(model)
        } catch {
          /* the agent may not expose a model in every preset */
        }
      }
      const gateway = ctx.get('typertGateway')
      if (gateway?.getPendingRemoteEvents !== undefined) {
        try {
          // `PendingRemoteEventInfo` is `{ event, agentId }` — the forwarded event carries no
          // `sessionId`, so filtering on it matched every session. Match the agent instead, the
          // way the host's own `pendingInput()` does (`String(agentId) !== sessionId`).
          summary.desktopPendingEvents = gateway
            .getPendingRemoteEvents()
            .filter((entry) => entry?.agentId !== undefined && String(entry.agentId) === sessionId)
            .map(plain)
        } catch {
          /* diagnostics only */
        }
      }
      if (includeRecentEvents === true) {
        const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: Number(maxMessages) || 20 }, signalFor(30_000))
        summary.recentEvents = (page.records ?? []).filter((record) => record?.type === 'event').map((record) => summarizeEvent(record.event))
        summary.hasMore = page.hasMore === true
      }
      const hasDesktopPending =
        (Array.isArray(summary.desktopPendingEvents) && summary.desktopPendingEvents.length > 0) ||
        (Array.isArray(summary.state?.pendingInput) && summary.state.pendingInput.length > 0)
      if (summary.pendingInteractions.length > 0) {
        summary.turnSettled = false
        summary.monitoring = inputRequiredMonitoring(
          sessionId,
          summary.pendingInteractions,
          'Session has a pending MCP interaction. Answer it with dsh_respond_interaction and then call dsh_wait_session until reason is "idle" (turnSettled: true).',
        )
      } else if (hasDesktopPending) {
        summary.turnSettled = false
        summary.monitoring = inputRequiredMonitoring(
          sessionId,
          [],
          'Session is waiting on an interaction or continued question. Inspect with dsh_list_pending_interactions (answer continued questions with dsh_respond_interaction, or monitor via dsh_wait_session) until reason is "idle" (turnSettled: true).',
        )
      } else if (!isStateSettled(summary.state)) {
        summary.turnSettled = false
        summary.monitoring = buildMonitoring({
          reason: summary.state?.running ? 'running' : 'queued',
          nextTool: 'dsh_wait_session',
          nextArgs: {
            sessionId,
            ...(typeof summary.state?.cursor === 'number' ? { afterSeq: summary.state.cursor } : {}),
          },
          instruction:
            'Session is NOT idle yet. Continue monitoring with dsh_wait_session until reason is "idle" and turnSettled is true.',
        })
      } else {
        summary.turnSettled = true
      }
      const activeWorkflowRuns = await workflowProgressOf(sessionId)
      if (activeWorkflowRuns !== undefined) summary.activeWorkflowRuns = activeWorkflowRuns
      return summary
    },

    // ------------------------------------------------------------ lifecycle
    /**
     * Create a session, with optional logical reuse and ephemeral tracking.
     *
     * Reuse is a state-file binding, not a second session log: the returned id
     * is the same real session. A stale binding is dropped only after an exact
     * persistence check says the session is missing.
     */
    async createSession({
      workspaceId,
      cwd: directory,
      agentPreset,
      title,
      model,
      permissionPreset,
      planMode,
      interactionMode,
      reuseKey,
      reuseExisting = true,
      resetOnReuse = false,
      ephemeral,
      idleArchiveMs,
    } = {}) {
      if (workspaceId !== undefined && directory !== undefined) {
        throw new OpsError('BAD_REQUEST', 'workspaceId and cwd are mutually exclusive')
      }
      if (reuseKey !== undefined && (typeof reuseKey !== 'string' || reuseKey.trim() === '')) {
        throw new OpsError('BAD_REQUEST', 'reuseKey must be a non-empty string')
      }
      if (resetOnReuse === true && (typeof reuseKey !== 'string' || reuseKey.trim() === '')) {
        throw new OpsError('BAD_REQUEST', 'resetOnReuse requires reuseKey')
      }
      if (ephemeral !== undefined && typeof ephemeral !== 'boolean') {
        throw new OpsError('BAD_REQUEST', 'ephemeral must be a boolean')
      }
      let requestedIdle
      if (idleArchiveMs !== undefined) {
        const number = Number(idleArchiveMs)
        if (!Number.isFinite(number) || number < 0) throw new OpsError('BAD_REQUEST', 'idleArchiveMs must be a non-negative number')
        requestedIdle = Math.trunc(number)
      }
      const key = typeof reuseKey === 'string' ? reuseKey.trim() : undefined
      const controller = sessions()
      let previous
      if (key !== undefined && reuseExisting !== false) {
        previous = await lifecycle?.lookupReuse?.(key)
        if (previous !== undefined && resetOnReuse === true) {
          const archived = await lifecycle.archiveIfSafe(previous.sessionId, 'reuse-reset')
          if (!archived.archived && archived.reason !== 'already-archived') {
            throw new OpsError('SESSION_BUSY', `cannot reset reuseKey ${JSON.stringify(key)}: previous session ${previous.sessionId} is ${archived.reason}`)
          }
          previous = { ...previous, reset: true }
          // Already-archived prior sessions are a valid reset target; they are
          // not removed by archiveIfSafe, so drop their bridge state explicitly.
          if (archived.reason === 'already-archived') lifecycle.forget(previous.sessionId)
        } else if (previous !== undefined) {
          if (lifecycle.isArchived(previous.sessionId)) {
            await service('workspaceRegistry').unarchiveSession(previous.sessionId)
          }
          const applied = await applySessionSettings(previous.sessionId, { model, permissionPreset, planMode, cwd: directory, interactionMode }, config.maxWaitMs)
          lifecycle.touch(previous.sessionId)
          lifecycle.registerReuse(key, previous.sessionId)
          const effectiveIdle = requestedIdle ?? (ephemeral === true ? config.ephemeralIdleArchiveMs : 0)
          const tracking = ephemeral === true || effectiveIdle > 0
          if (tracking) lifecycle.track(previous.sessionId, { ephemeral: true, idleArchiveMs: effectiveIdle, reuseKey: key })
          return {
            sessionId: previous.sessionId,
            reused: true,
            reuseKey: key,
            archived: false,
            applied,
            state: plain(await stateOf(previous.sessionId, 30_000)),
            ...(tracking ? { ephemeral: true, idleArchiveMs: effectiveIdle } : {}),
          }
        }
      }
      const created = await controller.create({
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(directory === undefined ? {} : { cwd: directory }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })
      const sessionId = String(created.sessionId)
      const applied = {}
      if (typeof title === 'string' && title.trim() !== '') {
        applied.title = (await controller.rename({ sessionId, title: title.trim() }))?.title ?? title.trim()
      }
      Object.assign(applied, await applySessionSettings(sessionId, { model, permissionPreset, planMode, interactionMode }, config.maxWaitMs))
      if (key !== undefined) lifecycle?.registerReuse?.(key, sessionId)
      // Session hygiene fallback: a caller that declared neither intent (no
      // reuseKey, no ephemeral) gets an ephemeral session, so an external agent
      // cannot quietly grow the session list. `ephemeral: false` and reuseKey
      // both opt out explicitly.
      const defaultedEphemeral = ephemeral === undefined && key === undefined && config.defaultEphemeral !== false
      const isEphemeral = ephemeral === true || defaultedEphemeral
      const effectiveIdle = requestedIdle ?? (isEphemeral ? config.ephemeralIdleArchiveMs : 0)
      const tracking = isEphemeral || effectiveIdle > 0
      if (tracking) lifecycle?.track?.(sessionId, { ephemeral: isEphemeral, idleArchiveMs: effectiveIdle, ...(key === undefined ? {} : { reuseKey: key }) })
      return {
        sessionId,
        agentPreset: created.agentPreset,
        reused: false,
        ...(key === undefined ? {} : { reuseKey: key }),
        ...(previous?.reset === true ? { resetPreviousSessionId: previous.sessionId } : {}),
        ...(tracking ? { ephemeral: isEphemeral, idleArchiveMs: effectiveIdle } : {}),
        ...(defaultedEphemeral
          ? {
              ephemeralDefaulted: true,
              hygieneHint:
                'Neither reuseKey nor ephemeral was specified, so this session was automatically marked ephemeral and will auto-archive when idle. Pass reuseKey for recurring tasks, ephemeral: false to keep it open, or call dsh_archive_session when finished.',
            }
          : {}),
        applied,
        state: plain(await stateOf(sessionId, 30_000)),
      }
    },

    /** Fork one session at an optional event boundary. */
    async forkSession({ sessionId, atSeq, title } = {}) {
      requireId(sessionId, 'sessionId')
      const controller = sessions()
      const forked = await controller.fork({
        sessionId,
        ...(atSeq === undefined ? {} : { atSeq: Number(atSeq) }),
      })
      const newSessionId = String(forked.sessionId)
      lifecycle?.touch?.(sessionId)
      lifecycle?.touch?.(newSessionId)
      let appliedTitle
      if (typeof title === 'string' && title.trim() !== '') {
        appliedTitle = (await controller.rename({ sessionId: newSessionId, title: title.trim() }))?.title
      }
      return { sessionId: newSessionId, sourceSessionId: sessionId, title: appliedTitle }
    },

    /** Rename one session. */
    async renameSession({ sessionId, title } = {}) {
      requireId(sessionId, 'sessionId')
      if (typeof title !== 'string' || title.trim() === '') throw new OpsError('BAD_REQUEST', 'title is required')
      const value = await sessions().rename({ sessionId, title: title.trim() })
      return { sessionId, title: value?.title ?? title.trim(), seq: value?.seq }
    },

    /** Archive, unarchive, pin, or unpin one session. */
    async archiveSession({ sessionId, action = 'archive' } = {}) {
      requireId(sessionId, 'sessionId')
      const registry = service('workspaceRegistry')
      switch (action) {
        case 'archive':
          await registry.archiveSession(sessionId, { stopActivity: true })
          lifecycle?.forget?.(sessionId)
          return { sessionId, action, archived: true }
        case 'unarchive':
          await registry.unarchiveSession(sessionId)
          return { sessionId, action, archived: false }
        case 'pin':
          await registry.pinSession(sessionId)
          return { sessionId, action, pinned: true }
        case 'unpin':
          await registry.unpinSession(sessionId)
          return { sessionId, action, pinned: false }
        default:
          throw new OpsError('BAD_REQUEST', 'action must be archive, unarchive, pin, or unpin')
      }
    },

    // ------------------------------------------------------------ capabilities
    /** Model catalog, agent presets, permission presets, and (per session) commands. */
    async listCapabilities({ sessionId } = {}) {
      const controller = sessions()
      const result = {}
      result.models = plain(await controller.modelCatalog())
      const presets = ctx.get('agentPresets')
      if (presets?.list !== undefined) {
        try {
          result.agentPresets = (await presets.list()).map((preset) => ({
            id: preset.id ?? preset.name,
            ...(preset.name === undefined ? {} : { name: preset.name }),
            ...(preset.description === undefined ? {} : { description: preset.description }),
          }))
        } catch (error) {
          result.agentPresetsError = String(error?.message ?? error)
        }
      }
      const permissionPresets = ctx.get('permissionPresets')
      if (permissionPresets?.catalog !== undefined) {
        result.permissionPresets = plain(permissionPresets.catalog())
      }
      if (typeof sessionId === 'string' && sessionId !== '') {
        if (permissionPresets?.catalog !== undefined) {
          const agent = await requireAgent(sessionId, 30_000).catch(() => undefined)
          if (agent !== undefined) {
            try {
              result.currentPermissionPreset = permissionPresets.current(agent.session)
            } catch {
              /* the preset may be unresolved for a custom knob combination */
            }
          }
        }
        result.commands = await this.listCommands({ sessionId })
      }
      if (typeof config.customInstructions === 'string' && config.customInstructions !== '') {
        result.callerGuidelines = config.customInstructions
      }
      return result
    },

    /**
     * Change a live session's model, permission preset, plan mode, cwd, or gate mode.
     *
     * The returned projection is bounded like `getSession`; pass
     * `fullProjections: true` for the raw host values.
     */
    async configureSession({ sessionId, model, permissionPreset, planMode, cwd: directory, interactionMode, fullProjections = false } = {}) {
      requireId(sessionId, 'sessionId')
      lifecycle?.touch?.(sessionId)
      const applied = await applySessionSettings(sessionId, { model, permissionPreset, planMode, cwd: directory, interactionMode }, config.maxWaitMs)
      const view = slimProjections((await projectionsOf(sessionId, 30_000)).values, { budget: 8_192, full: fullProjections === true })
      return {
        sessionId,
        applied,
        projections: view.values,
        projectionsBytes: view.bytes,
        ...(view.omitted.length === 0 ? {} : { projectionsOmitted: view.omitted }),
        ...(fullProjections === true ? { projectionsFull: true } : {}),
      }
    },

    // ------------------------------------------------------------ prompts
    /**
     * Send a user message and wait for its turn to settle by default (`wait: true`).
     *
     * `afterSeq` is sampled *before* admission so the returned output window
     * contains only what this call triggered. With `wait` enabled (default) the session is
     * marked as MCP-driven first, which is what routes a mid-turn approval or
     * question to this bridge instead of the desktop window. Passing explicit `wait: false`
     * returns immediately with `turnSettled: false` and a `monitoring` directive to wait.
     */
    async sendMessage({ sessionId, text, images, mode = 'queue', wait = true, timeoutMs, clientTimeZone, maxMessages = 40 } = {}) {
      requireId(sessionId, 'sessionId')
      const content = []
      if (typeof text === 'string' && text.trim() !== '') content.push({ type: 'text', text })
      if (Array.isArray(images)) {
        for (const image of images) {
          if (!isPlainObject(image) || typeof image.data !== 'string' || image.data === '') {
            throw new OpsError('BAD_REQUEST', 'each image needs {mediaType, data} with base64 data')
          }
          const mediaType = typeof image.mediaType === 'string' ? image.mediaType : 'image/png'
          if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
            throw new OpsError('BAD_REQUEST', `unsupported image mediaType ${mediaType}`)
          }
          content.push({ type: 'image', mediaType, data: image.data, ...(typeof image.name === 'string' ? { name: image.name } : {}) })
        }
      }
      if (content.length === 0) throw new OpsError('BAD_REQUEST', 'text or images are required')
      if (mode !== 'queue' && mode !== 'steer') throw new OpsError('BAD_REQUEST', 'mode must be queue or steer')

      lifecycle?.touch?.(sessionId)
      const controller = sessions()
      const before = await stateOf(sessionId, 30_000)
      const requestId = randomUUID()
      const shouldWait = wait !== false
      const budget = shouldWait ? clampToConfig(timeoutMs, config.defaultWaitMs, config.maxWaitMs) : config.maxWaitMs
      /** @type {Array<() => void>} */
      const releases = []
      if (shouldWait) {
        // Mark before admission so a tool that asks for approval inside the
        // very first step already routes to this bridge.
        const root = await rootIdOf(sessionId)
        releases.push(gate.markMcpActive(sessionId))
        if (root !== sessionId) releases.push(gate.markMcpActive(root))
      }
      try {
        await controller.prompt(
          {
            requestId,
            sessionId,
            mode,
            content,
            ...(typeof clientTimeZone === 'string' && clientTimeZone !== '' ? { clientTimeZone } : {}),
          },
          signalFor(budget),
        )
        if (!shouldWait) {
          return {
            accepted: true,
            waitSkipped: true,
            reason: 'queued',
            turnSettled: false,
            requestId,
            sessionId,
            cursorBefore: before.cursor,
            interactionMode: gate.modeOf(await rootIdOf(sessionId)),
            monitoring: buildMonitoring({
              reason: 'queued',
              nextTool: 'dsh_wait_session',
              nextArgs: {
                sessionId,
                ...(typeof before.cursor === 'number' ? { afterSeq: before.cursor } : {}),
              },
              instruction:
                'Message was sent with wait: false; the turn has NOT settled and approvals/questions may route to the desktop UI. You MUST immediately monitor this session with dsh_wait_session until reason is "idle" and turnSettled is true.',
            }),
          }
        }
        const waited = await waitForSession({ sessionId, afterSeq: before.cursor, timeoutMs: budget, maxMessages })
        return attachEphemeralIdleHint({ accepted: true, requestId, sessionId, cursorBefore: before.cursor, ...waited }, sessionId)
      } finally {
        for (const release of releases) release()
      }
    },

    /**
     * Wait on a session without sending anything.
     *
     * The wait is itself a claim: while an MCP caller is sitting on this session it owns
     * the next approval or question in the same turn. Without the mark, the common
     * "send → input-required → respond → wait" loop would drop back to `auto`, and a second
     * interaction in that same turn would pop up in the desktop window instead.
     */
    async waitSession({ sessionId, afterSeq, timeoutMs, maxMessages = 40 } = {}) {
      requireId(sessionId, 'sessionId')
      lifecycle?.touch?.(sessionId)
      const budget = clampToConfig(timeoutMs, config.defaultWaitMs, config.maxWaitMs)
      const root = await rootIdOf(sessionId)
      /** @type {Array<() => void>} */
      const releases = [gate.markMcpActive(sessionId)]
      if (root !== sessionId) releases.push(gate.markMcpActive(root))
      try {
        const result = await waitForSession({ sessionId, afterSeq, timeoutMs: budget, maxMessages })
        // A workflow run is not a session turn: the session can be idle while a
        // dwf run is still driving its actors. This keeps the waiting caller
        // oriented without forcing it to spend a model turn.
        const activeWorkflowRuns = await workflowProgressOf(sessionId)
        return attachEphemeralIdleHint(
          { sessionId, ...result, ...(activeWorkflowRuns === undefined ? {} : { activeWorkflowRuns }) },
          sessionId,
        )
      } finally {
        for (const release of releases) release()
      }
    },

    /** Read one page of session history (optionally of a subagent child). */
    async readEvents({ sessionId, subagentChildSessionId, throughSeq, beforeSeq, maxMessages = 40, minTurns } = {}) {
      requireId(sessionId, 'sessionId')
      const address =
        typeof subagentChildSessionId === 'string' && subagentChildSessionId !== ''
          ? { kind: 'subagent', parentSessionId: sessionId, childSessionId: subagentChildSessionId, mode: 'continuable' }
          : { kind: 'session', sessionId }
      const request = {
        address,
        ...(throughSeq === undefined ? {} : { throughSeq: Number(throughSeq) }),
        ...(beforeSeq === undefined ? {} : { beforeSeq: Number(beforeSeq) }),
        maxMessages: Math.max(1, Math.min(Number(maxMessages) || 40, 400)),
        ...(minTurns === undefined ? {} : { turnWindow: { minMessages: 1, minTurns: Number(minTurns) } }),
      }
      let page
      try {
        page = await sessions().events(request, signalFor(config.maxWaitMs))
      } catch (error) {
        // ZCode actors are real child Sessions created with `origin: 'subagent'`
        // but they are not subagent-catalog entries; the controller refuses the
        // subagent address. The durable log is still readable, and the header's
        // parent is checked below, so fall back to persistence for those actors.
        const fallbackCodes = new Set(['subagent/catalog-diagnostic', 'session/agent-busy', 'subagent/not-found'])
        if (typeof subagentChildSessionId !== 'string' || subagentChildSessionId === '' || !fallbackCodes.has(error?.code)) throw error
        return await readStoredChildEvents({
          parentSessionId: sessionId,
          childSessionId: subagentChildSessionId,
          throughSeq,
          beforeSeq,
          maxMessages,
        })
      }
      return {
        cursor: page.cursor ?? null,
        hasMore: page.hasMore === true,
        events: (page.records ?? []).filter((record) => record?.type === 'event').map((record) => summarizeEvent(record.event)),
      }
    },

    /** Cancel the active turn of one session without dropping its queue. */
    async cancelSession({ sessionId } = {}) {
      requireId(sessionId, 'sessionId')
      lifecycle?.touch?.(sessionId)
      const value = plain(sessions().cancel({ sessionId }))
      // Cancellation is a request: the turn may still be winding down, so the caller has to
      // keep watching until the state actually reports idle.
      const settlement = await settlementOf(sessionId)
      return { sessionId, ...value, ...settlement }
    },

    /** Remove, steer, or edit one queued prompt. */
    async manageQueue({ sessionId, itemId, action, text } = {}) {
      requireId(sessionId, 'sessionId')
      requireId(itemId, 'itemId')
      lifecycle?.touch?.(sessionId)
      let queueAction
      if (action === 'remove') queueAction = { kind: 'remove' }
      else if (action === 'steer') queueAction = { kind: 'steer' }
      else if (action === 'edit') {
        if (typeof text !== 'string' || text.trim() === '') throw new OpsError('BAD_REQUEST', 'edit needs text')
        queueAction = { kind: 'edit', content: [{ type: 'text', text }] }
      } else throw new OpsError('BAD_REQUEST', 'action must be remove, steer, or edit')
      const value = await sessions().updateQueue({ sessionId, itemId, action: queueAction })
      const settlement = await settlementOf(sessionId)
      return { sessionId, itemId, action, accepted: value?.accepted === true, ...settlement }
    },

    /** The slash commands visible to one session's agent. */
    async listCommands({ sessionId } = {}) {
      requireId(sessionId, 'sessionId')
      const agent = await requireAgent(sessionId, 30_000)
      const commands = service('commands')
      return {
        sessionId,
        commands: (commands.list(agent) ?? []).map((command) => ({
          name: String(command.name),
          description: command.description,
          ...(command.input === undefined ? {} : { input: plain(command.input) }),
        })),
      }
    },

    /** Execute one slash command in a session (e.g. `/compact`, `/plan off`). */
    async runCommand({ sessionId, line } = {}) {
      requireId(sessionId, 'sessionId')
      if (typeof line !== 'string' || line.trim() === '') throw new OpsError('BAD_REQUEST', 'line is required')
      lifecycle?.touch?.(sessionId)
      const agent = await requireAgent(sessionId, config.maxWaitMs)
      const commands = service('commands')
      const outcome = commandOutcome(await commands.execute(agent, line.trim(), [], signalFor(config.maxWaitMs)), line.trim())
      // A command may resume the model (for example `/plan <message>` steers a prompt, and a
      // plugin command may start a turn), so report settlement the same way a prompt does.
      const settlement = await settlementOf(sessionId)
      return { sessionId, line: line.trim(), ...outcome, ...settlement }
    },

    // ---------------------------------------------------------- interactions
    /**
     * Everything currently waiting on a human, from all three sources:
     * this bridge's suspended waterfalls, the desktop window's forwarded
     * Remote events, and timed questions that expired into `continued`.
     */
    async listPendingInteractions({ sessionId } = {}) {
      const result = { bridge: gate.listPending(sessionId), desktop: [], continued: [] }
      const gateway = ctx.get('typertGateway')
      if (gateway?.getPendingRemoteEvents !== undefined) {
        try {
          const wanted = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
          result.desktop = gateway
            .getPendingRemoteEvents()
            // Same shape note as in getSession: match `agentId`, and only skip the filter when
            // the caller asked for every session.
            .filter((entry) => wanted === undefined || (entry?.agentId !== undefined && String(entry.agentId) === wanted))
            .map(plain)
        } catch (error) {
          result.desktopError = String(error?.message ?? error)
        }
      }
      const userQuestions = ctx.get('userQuestions')
      const candidates = []
      if (sessionId !== undefined && sessionId !== '') candidates.push(sessionId)
      else for (const agent of ctx.get('agents')?.list?.() ?? []) candidates.push(String(agent.id))
      for (const id of candidates) {
        const agent = ctx.get('agents')?.get?.(id)
        if (agent === undefined || agent === null || userQuestions?.continued === undefined) continue
        try {
          const continued = userQuestions.continued(agent)
          for (const item of continued ?? []) {
            result.continued.push({
              sessionId: String(id),
              callId: String(item.callId),
              state: item.state,
              questions: (item.questions ?? []).map((question) => ({
                id: String(question.id),
                question: question.question,
                ...(question.options === undefined ? {} : { options: question.options.map((option) => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })) }),
                ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
              })),
            })
          }
        } catch {
          /* projection not available for this session */
        }
      }
      return result
    },

    /**
     * Answer one suspended interaction, or one `continued` question.
     *
     * A continued question is answered through `userQuestions.answer`, which
     * steers the batch into the agent as the message that closes it.
     */
    async respondInteraction({ interactionId, sessionId, callId, answers, outcome, cancel, approve, feedback, selected, custom, text } = {}) {
      if (typeof sessionId === 'string' && sessionId !== '') lifecycle?.touch?.(sessionId)
      if (typeof interactionId === 'string' && interactionId !== '') {
        const settled = gate.respond(interactionId, { outcome, cancel, approve, feedback, selected, custom, answers })
        return {
          source: 'bridge',
          ...settled,
          turnSettled: false,
          monitoring: buildMonitoring({
            reason: 'responded',
            nextTool: 'dsh_wait_session',
            nextArgs: settled.sessionId ? { sessionId: settled.sessionId } : {},
            instruction:
              'Interaction decision was delivered and the turn is resuming. You MUST call dsh_wait_session now and keep waiting until reason is "idle" and turnSettled is true.',
          }),
        }
      }
      if (typeof sessionId === 'string' && sessionId !== '' && typeof callId === 'string' && callId !== '') {
        const userQuestions = service('userQuestions')
        const liveAgent = ctx.get('agents')?.get?.(sessionId)
        if (liveAgent === undefined || liveAgent === null) {
          throw new OpsError('SESSION_NOT_LIVE', `${sessionId} has no live agent; resume it before answering a continued question`)
        }
        if (cancel === true) {
          throw new OpsError(
            'CANNOT_CANCEL_CONTINUED',
            'a continued question already left its foreground wait, so answering it is the only completion; ' +
              'cancel the turn with dsh_cancel_session if the work should stop instead',
          )
        }
        const open = (userQuestions.continued?.(liveAgent) ?? []).find((item) => String(item.callId) === callId)
        if (open === undefined) {
          throw new OpsError(
            'QUESTION_NOT_CONTINUED',
            `${callId} is not an open continued question of ${sessionId}; list them with dsh_list_pending_interactions`,
          )
        }
        const batch = { answers: continuedAnswers(open, { answers, selected, custom, approve, feedback }) }
        const accepted = userQuestions.answer(liveAgent, callId, batch)
        return {
          source: 'continued-question',
          sessionId,
          callId,
          questionIds: (open.questions ?? []).map((question) => String(question.id)),
          accepted: accepted === true,
          turnSettled: false,
          monitoring: buildMonitoring({
            reason: 'responded',
            nextTool: 'dsh_wait_session',
            nextArgs: { sessionId },
            instruction:
              'Answer was steered into the session and the turn is resuming. You MUST call dsh_wait_session now and keep waiting until reason is "idle" and turnSettled is true.',
          }),
        }
      }
      throw new OpsError('BAD_REQUEST', 'provide interactionId, or sessionId + callId for a continued question')
    },

    /** Bind the interaction mode of one session's root. */
    async setInteractionMode({ sessionId, mode } = {}) {
      requireId(sessionId, 'sessionId')
      lifecycle?.touch?.(sessionId)
      const root = await rootIdOf(sessionId)
      const resolved = gate.setMode(root, String(mode))
      return {
        sessionId,
        rootSessionId: root,
        mode: resolved,
        ...(root === sessionId
          ? {}
          : {
              note:
                mode === 'default'
                  ? `cleared the root session ${root}'s binding (a subagent child follows its root)`
                  : `bound on the root session ${root}, not on the subagent child`,
            }),
      }
    },

    // ---------------------------------------------------------------- jobs
    /** Background jobs of one session (or all visible jobs). */
    async listJobs({ sessionId } = {}) {
      const jobs = service('jobs')
      const rows = jobs.list(typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
      return { jobs: rows.map(plain) }
    },

    /** Read a job's output starting at one offset. */
    async readJobOutput({ jobId, fromOffset = 0, sessionId } = {}) {
      requireId(jobId, 'jobId')
      const jobs = service('jobs')
      const caller = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
      if (Number(fromOffset) > 0) return { jobId, ...plain(jobs.readAt(jobId, Number(fromOffset), caller)) }
      return { jobId, ...plain(jobs.read(jobId, caller)) }
    },

    /** Request cancellation of one background job. */
    async killJob({ jobId, sessionId, reason } = {}) {
      requireId(jobId, 'jobId')
      const jobs = service('jobs')
      const caller = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
      const status = jobs.kill(jobId, caller, typeof reason === 'string' && reason !== '' ? reason : 'requested over MCP')
      return { jobId, status }
    },

    // ------------------------------------------------------------ subagents
    /** List the subagent tree below one session. */
    async listSubagents({ sessionId } = {}) {
      requireId(sessionId, 'sessionId')
      const subagents = service('subagents')
      const rows = await subagents.listDescendants(sessionId, signalFor(config.maxWaitMs))
      return {
        sessionId,
        subagents: rows.map((row) => ({
          id: String(row.id),
          kind: row.kind,
          parentId: row.parentId === undefined ? undefined : String(row.parentId),
          depth: row.depth,
          mode: row.mode,
          label: row.label,
          name: row.name,
          activity: row.activity,
          hasChildren: row.hasChildren,
          path: row.path,
          reason: row.reason,
        })),
      }
    },

    /** Send a message to a continuable subagent child. */
    async promptSubagent({ childSessionId, text, delivery = 'queue', clientTimeZone } = {}) {
      requireId(childSessionId, 'childSessionId')
      if (typeof text !== 'string' || text.trim() === '') throw new OpsError('BAD_REQUEST', 'text is required')
      lifecycle?.touch?.(childSessionId)
      const subagents = service('subagents')
      const receipt = await subagents.prompt(
        {
          requestId: randomUUID(),
          childSessionId,
          delivery: delivery === 'steer' ? 'steer' : 'queue',
          content: [{ type: 'text', text }],
          ...(typeof clientTimeZone === 'string' && clientTimeZone !== '' ? { clientTimeZone } : {}),
        },
        signalFor(config.maxWaitMs),
      )
      const rootSessionId = await rootIdOf(childSessionId).catch(() => childSessionId)
      return {
        childSessionId,
        messageId: String(receipt.messageId),
        turnSettled: false,
        monitoring: buildMonitoring({
          // `dsh_list_subagents` is the subagent equivalent of `dsh_wait_session`: it reports the
          // child's activity, so it answers "is the child done?" — a log page does not.
          reason: 'subagent-queued',
          nextTool: 'dsh_list_subagents',
          nextArgs: { sessionId: rootSessionId },
          instruction:
            'Subagent message was delivered. Poll dsh_list_subagents with the returned sessionId until the child reports activity "inactive", then read its output with dsh_read_events using the same sessionId and the childSessionId.',
        }),
      }
    },

    /**
     * Interrupt a running subagent child.
     *
     * Interruption is fire-and-return, so the result reports whether the child is still
     * listed as running; a caller that needs completion must keep polling the tree with
     * `dsh_list_subagents` (there is no `dsh_wait_session` for a subagent child log).
     */
    async interruptSubagent({ childSessionId } = {}) {
      requireId(childSessionId, 'childSessionId')
      lifecycle?.touch?.(childSessionId)
      const subagents = service('subagents')
      const receipt = subagents.interruptByUser(childSessionId)
      const root = await rootIdOf(childSessionId).catch(() => childSessionId)
      let activity
      try {
        const rows = await subagents.listDescendants(root, signalFor(15_000))
        activity = (rows ?? []).find((row) => String(row.id) === childSessionId)?.activity
      } catch {
        activity = undefined
      }
      if (activity !== 'running') {
        return { childSessionId, accepted: receipt?.accepted === true, turnSettled: true }
      }
      return {
        childSessionId,
        accepted: receipt?.accepted === true,
        turnSettled: false,
        monitoring: buildMonitoring({
          reason: 'subagent-interrupted',
          nextTool: 'dsh_list_subagents',
          nextArgs: { sessionId: root },
          instruction:
            'The subagent was still running when the interrupt returned. Keep polling dsh_list_subagents until the child reports activity "inactive" before treating its work as finished.',
        }),
      }
    },

    /** Archive/delete old sessions after strict safety checks. */
    async cleanupSessions(args = {}) {
      if (lifecycle?.cleanupSessions === undefined) {
        throw new OpsError('SERVICE_UNAVAILABLE', 'session lifecycle management is not composed in this bridge')
      }
      return await lifecycle.cleanupSessions(args)
    },

    // ------------------------------------------------------------ resources
    /** The `dsh://status` resource: bridge health and service availability. */
    statusResource() {
      const serviceNames = ['sessionController', 'workspaceRegistry', 'workspaceController', 'commands', 'agents', 'jobs', 'subagents', 'userQuestions', 'permissionPresets', 'workingDirectory', 'typertGateway']
      const availability = {}
      for (const name of serviceNames) availability[name] = ctx.get(name) !== undefined
      const workflow = optionalService('zcodeWorkflow')
      availability.zcodeWorkflow = workflow !== undefined
      let bindings
      let bindingsError
      try {
        bindings = gate.bindingTable()
      } catch (error) {
        bindingsError = String(error?.message ?? error)
      }
      let lifecycleStatus
      let lifecycleError
      try {
        lifecycleStatus = lifecycle?.status?.()
      } catch (error) {
        lifecycleError = String(error?.message ?? error)
      }
      return {
        bridge: {
          pid: process.pid,
          interactionModeDefault: config.interactionMode,
          ...(bindingsError === undefined ? { bindings } : { bindings: null, bindingsError }),
          pendingInteractions: gate.listPending(),
          mcpActiveSessions: gate.mcpActiveCount(),
          liveDesktopClient: gate.hasLiveClient(),
        },
        services: availability,
        zcode: {
          available: workflow !== undefined,
          ...(workflow?.version === undefined ? {} : { version: String(workflow.version) }),
        },
        ...(lifecycleError === undefined ? { lifecycle: lifecycleStatus } : { lifecycle: null, lifecycleError }),
        dshVersion: process.env.DSH_VERSION ?? undefined,
        node: process.version,
      }
    },

    /** The `dsh://workspaces` resource. */
    async workspacesResource() {
      return await this.listWorkspaces()
    },

    /** One session summary for `dsh://sessions/{id}/summary`. */
    async sessionSummaryResource(sessionId) {
      return await this.getSession({ sessionId, includeRecentEvents: false })
    },
  }
}

/**
 * Unwrap one `CommandExecution`.
 *
 * `commands.execute` settles as `{commandId, result: {kind, text?}}` — the
 * verdict lives one level down, which is easy to miss because `commandId` sits
 * at the top. `undefined` means the line never resolved to a command the
 * session may run (unknown name, empty input, denied scope), which callers must
 * see as an error rather than an empty success.
 *
 * @param {{commandId?: unknown, result?: {kind?: unknown, text?: unknown}} | undefined} execution - host return value.
 * @param {string} line - the line that was executed, for diagnostics.
 * @returns {{commandId: string | null, kind: string, text: string | null}} the flat outcome.
 */
function commandOutcome(execution, line) {
  if (execution === undefined || execution === null) {
    throw new OpsError(
      'COMMAND_UNAVAILABLE',
      `the session did not accept ${JSON.stringify(line)}: unknown command, empty input, or an unavailable scope`,
    )
  }
  const result = isPlainObject(execution.result) ? execution.result : {}
  return {
    commandId: execution.commandId === undefined ? null : String(execution.commandId),
    kind: typeof result.kind === 'string' ? result.kind : 'success',
    text: typeof result.text === 'string' ? result.text : null,
  }
}

/**
 * Build the answer batch for one continued question.
 *
 * `userQuestions.answer` validates the batch against each **question's own id** (the ids the
 * tool call declared), not against the tool call id, so a shorthand answer must look the
 * question up instead of reusing `callId` — otherwise the host rejects it with `BAD_ANSWER`.
 *
 * @param {object} open - one entry of `userQuestions.continued(agent)`.
 * @param {object} input - caller arguments.
 * @returns {object[]} one answer per question.
 */
function continuedAnswers(open, { answers, selected, custom, approve, feedback }) {
  if (Array.isArray(answers)) return answers // the host validates ids and coverage
  const questions = Array.isArray(open.questions) ? open.questions : []
  if (approve !== undefined) {
    const target = questions.find((question) => question.intent?.kind === 'plan-review')
    if (target === undefined) {
      throw new OpsError(
        'BAD_REQUEST',
        'approve/feedback applies only to a plan-review question, and a plan review is a blocking ask (it never ' +
          'becomes continued); pass a full answers batch instead',
      )
    }
    const keep = (target.options ?? []).find((option) => option.label !== target.intent.approve)?.label
    const approved = approve === true
    return [
      {
        id: String(target.id),
        selected: approved ? [target.intent.approve] : keep === undefined ? [] : [keep],
        ...(approved || typeof feedback !== 'string' || feedback === '' ? {} : { custom: feedback }),
      },
    ]
  }
  if (Array.isArray(selected) || typeof custom === 'string') {
    if (questions.length !== 1) {
      throw new OpsError(
        'BAD_REQUEST',
        `this call has ${questions.length} questions (ids: ${questions.map((question) => String(question.id)).join(', ')}); ` +
          'pass a full answers batch naming each id',
      )
    }
    return [
      {
        id: String(questions[0].id),
        selected: Array.isArray(selected) ? selected.map(String) : [],
        ...(typeof custom === 'string' && custom !== '' ? { custom } : {}),
      },
    ]
  }
  throw new OpsError(
    'BAD_REQUEST',
    'provide answers (one entry per question id), or selected/custom for a single-question call',
  )
}

function requireId(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new OpsError('BAD_REQUEST', `${name} is required`)
}

function clampToConfig(requested, fallback, max) {
  if (requested === undefined || requested === null) return Math.min(fallback, max)
  const value = Number(requested)
  if (!Number.isFinite(value)) return Math.min(fallback, max)
  return Math.max(1000, Math.min(Math.trunc(value), max))
}