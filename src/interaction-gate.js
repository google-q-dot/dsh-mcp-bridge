/**
 * Interaction gate: how an approval or a `ask_user_question` request is
 * answered while the MCP bridge is mounted.
 *
 * Two host waterfalls decide every human-in-the-loop question:
 *
 * - `approval/request` — a tool wants permission (`ApprovalOutcome`).
 * - `user-questions/request` — the model asks structured questions, including
 *   the plan review raised by `exit_plan_mode`.
 *
 * `@deepseek-ai/dsh-api-remotes` already listens to both and forwards them to
 * the Electron window, so this gate registers with `prepend: true` to sit in
 * front of it. Returning a value claims the request; calling `next()` hands it
 * to the next listener (normally the desktop UI). The two must never both
 * answer, which is why the mode decision happens once, here.
 *
 * Modes are bound per **root** session (a subagent's questions belong to the
 * policy of the session a human is actually driving):
 *
 * | mode           | approval                     | questions                          |
 * | -------------- | ---------------------------- | ---------------------------------- |
 * | `auto`         | MCP while no GUI client or an MCP waiter owns the session, else UI | same |
 * | `mcp`          | suspend here, wait for `dsh_respond_interaction` | suspend here |
 * | `ui`           | `next()` — the window asks   | `next()`                           |
 * | `auto-approve` | `allowed-once`               | falls back to `auto` (never guesses an answer) |
 *
 * Every suspended request is settled on abort, timeout, or plugin unload:
 * a never-settled approval would wedge the agent loop, so teardown resolves
 * approvals as `cancelled` and rejects questions with `ASK_ABORTED`.
 *
 * @module @local/dsh-mcp-bridge/src/interaction-gate
 */

import { randomUUID } from 'node:crypto'
import { INTERACTION_MODES } from './config.js'
import { createStateStore } from './state-store.js'

/** Approval outcomes the host accepts. */
const APPROVAL_OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled'])

/** Error object the host restores into a real `UserQuestionError`. */
function userQuestionError(code, message) {
  return Object.assign(new Error(message), { name: 'UserQuestionError', code })
}

/**
 * @typedef {object} PendingInteraction
 * @property {string} id - stable interaction id handed to MCP callers.
 * @property {'approval' | 'question'} kind - which waterfall suspended.
 * @property {string} sessionId - the session that asked.
 * @property {string} rootSessionId - the session whose mode policy applied.
 * @property {string} createdAt - ISO timestamp.
 * @property {string} [toolName] - approval: the tool asking.
 * @property {string} [callId] - the tool call, when the asker has one.
 * @property {string} [reason] - approval: why it is asking.
 * @property {object[]} [questions] - question payloads (questions/plan review).
 * @property {object} [wait] - the host `wait` descriptor of a timed question.
 */

/**
 * Build the gate for one plugin lifetime.
 *
 * @param {object} options - dependencies.
 * @param {import('@deepseek-ai/cordis').Context} options.ctx - plugin context (services read through it).
 * @param {object} options.config - normalized plugin config.
 * @param {{info: Function, warn: Function, error: Function}} options.logger - host logger.
 * @param {string} [options.statePath] - absolute path for the shared state file.
 * @param {object} [options.stateStore] - shared store; created from `statePath` when omitted.
 * @returns {object} the gate.
 */
export function createInteractionGate({ ctx, config, logger, statePath, stateStore }) {
  const store = stateStore ?? createStateStore({ path: statePath, logger })
  /** @type {Map<string, string>} rootSessionId -> mode */
  const bindings = new Map()
  try {
    for (const [sessionId, mode] of Object.entries(store.read().modes)) {
      if (INTERACTION_MODES.includes(mode)) bindings.set(sessionId, mode)
    }
  } catch (error) {
    logger.warn('mcp-bridge: interaction modes unavailable; approvals will fail closed: %s', error?.message ?? error)
  }
  /** @type {Map<string, PendingInteraction & {resolve: Function, reject: Function, cleanup?: Function}>} */
  const pending = new Map()
  /** @type {Set<(event: {type: 'added' | 'settled', interaction: PendingInteraction}) => void>} */
  const watchers = new Set()
  /** @type {Map<string, number>} rootSessionId -> in-flight MCP waits */
  const mcpActive = new Map()
  /** @type {Set<string>} interaction ids resolved cancelled because the bridge is unloading */
  const disposed = { value: false }

  /**
   * Resolve the root session that owns a question.
   *
   * `subagents.rootOf()` knows the live subagent tree; the header fallback
   * covers a cold or already-detached child, where `origin: 'subagent'` plus
   * `parentSession` is the only trace. A plain fork keeps its own policy.
   *
   * @param {{id: string, session: {id: string, header: {origin?: string, parentSession?: string}}}} agent - asking agent.
   * @returns {string} a session id (never empty when the agent is usable).
   */
  function rootSessionIdOf(agent) {
    try {
      const subagents = ctx.get('subagents')
      if (subagents?.rootOf !== undefined) {
        const root = subagents.rootOf(agent)
        if (root?.id !== undefined) return String(root.id)
      }
    } catch {
      /* fall through to the header-based answer */
    }
    const header = agent?.session?.header
    if (header?.origin === 'subagent' && typeof header.parentSession === 'string') return header.parentSession
    const id = agent?.session?.id ?? agent?.id
    return id === undefined ? '' : String(id)
  }

  /** @returns {boolean} whether a desktop client is attached right now. */
  function hasLiveClient() {
    try {
      const gateway = ctx.get('typertGateway')
      if (gateway?.hasLiveClient === undefined) return false
      return gateway.hasLiveClient() === true
    } catch {
      return false
    }
  }

  function notify(type, interaction) {
    for (const watcher of [...watchers]) {
      try {
        watcher({ type, interaction })
      } catch {
        /* a broken watcher must not break the waterfall */
      }
    }
  }

  function persist(rootSessionId, mode) {
    try {
      // Update exactly one key. Replacing the whole `modes` object would
      // overwrite a sibling mode written by a hot-reloaded/external instance;
      // the shared store also reloads the file first when its signature moved.
      store.updateSync((state) => {
        if (mode === 'default') delete state.modes[rootSessionId]
        else state.modes[rootSessionId] = mode
        return state
      })
      // Pick up sibling/external keys that this gate had not loaded yet.
      reloadState()
    } catch (error) {
      logger.warn('mcp-bridge: could not persist interaction mode for %s: %s', rootSessionId, error?.message ?? error)
      throw error
    }
  }

  /** Refresh bindings before every decision so external revocations take effect. */
  function reloadState() {
    const modes = store.read().modes
    bindings.clear()
    for (const [sessionId, mode] of Object.entries(modes)) {
      if (INTERACTION_MODES.includes(mode)) bindings.set(sessionId, mode)
    }
  }

  /** @param {string} rootSessionId @returns {string} the configured or bound mode. */
  function modeOf(rootSessionId) {
    try {
      reloadState()
    } catch (error) {
      logger.warn('mcp-bridge: cannot read interaction modes; requiring MCP decision for %s: %s', rootSessionId, error?.message ?? error)
      return 'mcp'
    }
    const bound = bindings.get(rootSessionId)
    if (bound !== undefined && INTERACTION_MODES.includes(bound)) return bound
    return config.interactionMode
  }

  /**
   * Decide who answers, once, for one root session.
   *
   * @param {string} rootSessionId - owning root session.
   * @param {'approval' | 'question'} kind - which waterfall is asking.
   * @returns {'mcp' | 'ui' | 'auto-approve'} the answering path.
   */
  function decide(rootSessionId, kind) {
    const mode = modeOf(rootSessionId)
    if (mode === 'ui') return 'ui'
    if (mode === 'mcp') return 'mcp'
    if (mode === 'auto-approve') {
      // Never let auto-approve guess a multiple-choice answer: a question is a
      // user-owned decision, so it falls back to the auto rule. An approval in
      // a session whose policy is `never` never reaches this waterfall at all.
      return kind === 'approval' ? 'auto-approve' : autoPath(rootSessionId)
    }
    return autoPath(rootSessionId)
  }

  /**
   * The `auto` rule: MCP when nobody can click, or when an MCP caller is
   * actively waiting on this session; the desktop window otherwise.
   *
   * @param {string} rootSessionId - owning root session.
   * @returns {'mcp' | 'ui'} the answering path.
   */
  function autoPath(rootSessionId) {
    if (!hasLiveClient()) return 'mcp'
    if ((mcpActive.get(rootSessionId) ?? 0) > 0) return 'mcp'
    return 'ui'
  }

  /**
   * Suspend one approval until an MCP caller answers it.
   *
   * @param {object} req - the host `ApprovalRequestEvent`.
   * @returns {Promise<'allowed-once' | 'rejected' | 'cancelled'>} the decision.
   */
  function suspendApproval(req) {
    const id = randomUUID()
    const rootSessionId = rootSessionIdOf(req.agent)
    const sessionId = String(req.agent?.session?.id ?? req.agent?.id ?? '')
    const { promise, resolve, reject } = Promise.withResolvers()
    const interaction = {
      id,
      kind: 'approval',
      sessionId,
      rootSessionId,
      createdAt: new Date().toISOString(),
      toolName: typeof req.toolName === 'string' ? req.toolName : undefined,
      callId: req.callId === undefined ? undefined : String(req.callId),
      reason: typeof req.reason === 'string' ? req.reason : undefined,
      displayReason: req.displayReason,
    }
    const entry = { ...interaction, resolve, reject }
    const signal = req.signal
    const onAbort = () => settleApproval(id, 'cancelled')
    if (signal !== undefined) {
      if (signal.aborted) {
        // Already withdrawn: answer immediately, never publish a dead request.
        return Promise.resolve('cancelled')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    pending.set(id, entry)
    logger.info('mcp-bridge: approval %s for %s suspended for MCP', id, interaction.toolName ?? 'unknown tool')
    notify('added', interaction)
    return promise
  }

  /**
   * Suspend one user-question request until an MCP caller answers it.
   *
   * @param {object} request - the host `AskUserQuestionRequestEvent`.
   * @returns {Promise<{answers: object[]}>} the structured answer batch.
   */
  function suspendQuestion(request) {
    const id = randomUUID()
    const agent = request.agent
    const rootSessionId = agent === undefined ? '' : rootSessionIdOf(agent)
    const sessionId = agent === undefined ? '' : String(agent.session?.id ?? agent.id ?? '')
    const { promise, resolve, reject } = Promise.withResolvers()
    const interaction = {
      id,
      kind: 'question',
      sessionId,
      rootSessionId,
      createdAt: new Date().toISOString(),
      questions: (request.questions ?? []).map(normalizeQuestion),
      wait: request.wait === undefined ? undefined : { callId: String(request.wait.callId), timed: request.wait.timed === true },
      intent: planReviewIntentOf(request.questions ?? []),
      planMarkdown: planMarkdownOf(request.questions ?? []),
    }
    const entry = { ...interaction, resolve, reject }
    const signal = request.signal
    const onAbort = () => settleQuestionReject(id, userQuestionError('ASK_ABORTED', 'ask_user_question was aborted before the user answered'))
    if (signal !== undefined) {
      if (signal.aborted) {
        return Promise.reject(userQuestionError('ASK_ABORTED', 'ask_user_question was aborted before the user answered'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    pending.set(id, entry)
    logger.info('mcp-bridge: question %s (%d prompts) suspended for MCP', id, interaction.questions.length)
    notify('added', interaction)
    return promise
  }

  /** Strip host-only types down to plain JSON our MCP callers can read. */
  function normalizeQuestion(question) {
    return {
      id: String(question.id),
      question: typeof question.question === 'string' ? question.question : '',
      ...(typeof question.header === 'string' ? { header: question.header } : {}),
      ...(typeof question.detail === 'string' ? { detail: question.detail } : {}),
      ...(question.options === undefined
        ? {}
        : { options: question.options.map((option) => ({ label: String(option.label), ...(option.description === undefined ? {} : { description: option.description }) })) }),
      ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect === true }),
      ...(question.intent === undefined
        ? {}
        : {
            intent:
              question.intent.kind === 'plan-review'
                ? { kind: 'plan-review', approve: question.intent.approve }
                : { kind: 'approval', approve: question.intent.approve, reject: question.intent.reject, ...(question.intent.always === undefined ? {} : { always: question.intent.always }) },
          }),
    }
  }

  function planReviewIntentOf(questions) {
    const item = questions.find((question) => question.intent?.kind === 'plan-review')
    return item === undefined ? undefined : { id: String(item.id), approve: item.intent.approve }
  }

  function planMarkdownOf(questions) {
    const item = questions.find((question) => question.intent?.kind === 'plan-review')
    return item === undefined || typeof item.detail !== 'string' ? undefined : item.detail
  }

  function settleApproval(id, outcome) {
    const entry = pending.get(id)
    if (entry === undefined) return false
    entry.cleanup?.()
    pending.delete(id)
    entry.resolve(outcome)
    notify('settled', entry)
    return true
  }

  function settleQuestion(id, answer) {
    const entry = pending.get(id)
    if (entry === undefined) return false
    entry.cleanup?.()
    pending.delete(id)
    entry.resolve(answer)
    notify('settled', entry)
    return true
  }

  function settleQuestionReject(id, error) {
    const entry = pending.get(id)
    if (entry === undefined) return false
    entry.cleanup?.()
    pending.delete(id)
    entry.reject(error)
    notify('settled', entry)
    return true
  }

  /** Approval waterfall listener: claims or delegates, never both. */
  function onApprovalRequest(req, next) {
    if (disposed.value) return next()
    const rootSessionId = rootSessionIdOf(req.agent)
    const path = decide(rootSessionId, 'approval')
    if (path === 'ui') return next()
    if (path === 'auto-approve') {
      logger.info('mcp-bridge: auto-approved %s for session %s', req.toolName ?? 'tool', rootSessionId)
      return Promise.resolve('allowed-once')
    }
    return suspendApproval(req)
  }

  /** Question waterfall listener: claims or delegates, never both. */
  function onUserQuestionRequest(request, next) {
    if (disposed.value) return next()
    const rootSessionId = rootSessionIdOf(request.agent)
    const path = decide(rootSessionId, 'question')
    if (path === 'ui') return next()
    return suspendQuestion(request)
  }

  /**
   * Answer one suspended interaction.
   *
   * @param {string} interactionId - id from `listPending()`.
   * @param {object} payload - `{outcome}` for approvals, `{answers}` (or `{cancel:true}`, or plan-review `{approve:boolean, feedback?}`) for questions.
   * @returns {{interactionId: string, sessionId: string, kind: string, settled: string}} what was settled.
   */
  function respond(interactionId, payload = {}) {
    const entry = pending.get(interactionId)
    if (entry === undefined) {
      throw Object.assign(new Error(`unknown or already settled interaction ${interactionId}`), { code: 'UNKNOWN_INTERACTION' })
    }
    if (entry.kind === 'approval') {
      const requested = payload.outcome ?? (payload.allowed === true ? 'allowed-once' : undefined)
      const outcome = requested ?? 'rejected'
      if (!APPROVAL_OUTCOMES.includes(outcome)) {
        throw Object.assign(new Error(`outcome must be one of ${APPROVAL_OUTCOMES.join(', ')}`), { code: 'BAD_OUTCOME' })
      }
      settleApproval(entry.id, outcome)
      return { interactionId: entry.id, sessionId: entry.sessionId, kind: entry.kind, settled: outcome }
    }
    if (payload.cancel === true) {
      settleQuestionReject(entry.id, userQuestionError('ASK_CANCELLED', 'the MCP caller cancelled the question'))
      return { interactionId: entry.id, sessionId: entry.sessionId, kind: entry.kind, settled: 'cancelled' }
    }
    const answers = normalizeAnswers(entry, payload)
    settleQuestion(entry.id, { answers })
    return { interactionId: entry.id, sessionId: entry.sessionId, kind: entry.kind, settled: 'answered', answers }
  }

  /**
   * Normalize a caller-supplied answer batch into the host's shape.
   *
   * Three input forms are accepted: a full `answers` batch, a plan-review
   * `{approve, feedback}`, and a single-question `{selected, custom}`.
   */
  function normalizeAnswers(entry, payload) {
    if (Array.isArray(payload.answers)) {
      const ids = new Set(entry.questions.map((question) => question.id))
      const seen = new Set()
      return payload.answers.map((answer) => {
        const id = String(answer.id)
        if (!ids.has(id)) throw Object.assign(new Error(`question ${id} does not belong to this interaction`), { code: 'BAD_ANSWER' })
        if (seen.has(id)) throw Object.assign(new Error(`question ${id} was answered twice`), { code: 'BAD_ANSWER' })
        seen.add(id)
        const selected = Array.isArray(answer.selected) ? answer.selected.map(String) : []
        return { id, selected, ...(typeof answer.custom === 'string' && answer.custom !== '' ? { custom: answer.custom } : {}) }
      })
    }
    if (entry.intent !== undefined) {
      const approved = payload.approve === true
      const target = entry.questions.find((question) => question.id === entry.intent.id) ?? entry.questions[0]
      const keepPlanning = target.options?.find((option) => option.label !== entry.intent.approve)?.label
      const selected = approved ? [entry.intent.approve] : keepPlanning === undefined ? [] : [keepPlanning]
      const custom = !approved && typeof payload.feedback === 'string' && payload.feedback !== '' ? payload.feedback : undefined
      return [{ id: target.id, selected, ...(custom === undefined ? {} : { custom }) }]
    }
    if (entry.questions.length === 1 && (payload.selected !== undefined || payload.custom !== undefined)) {
      const selected = Array.isArray(payload.selected) ? payload.selected.map(String) : []
      return [{ id: entry.questions[0].id, selected, ...(typeof payload.custom === 'string' && payload.custom !== '' ? { custom: payload.custom } : {}) }]
    }
    throw Object.assign(
      new Error('provide `answers` (one entry per question), or `approve`/`feedback` for a plan review, or `selected`/`custom` for a single question'),
      { code: 'BAD_ANSWER' },
    )
  }

  /**
   * List suspended interactions as plain JSON.
   * @param {string} [sessionId] - restrict to one session (or its root).
   * @returns {PendingInteraction[]} summaries, oldest first.
   */
  function listPending(sessionId) {
    const rows = []
    for (const entry of pending.values()) {
      if (sessionId !== undefined && sessionId !== '' && entry.sessionId !== sessionId && entry.rootSessionId !== sessionId) continue
      rows.push({ ...publicSummary(entry) })
    }
    return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  function publicSummary(entry) {
    const { resolve, reject, cleanup, ...rest } = entry
    void resolve
    void reject
    void cleanup
    return rest
  }

  /** @param {string} [sessionId] @returns {boolean} whether anything is suspended. */
  function hasPending(sessionId) {
    if (sessionId === undefined || sessionId === '') return pending.size > 0
    for (const entry of pending.values()) {
      if (entry.sessionId === sessionId || entry.rootSessionId === sessionId) return true
    }
    return false
  }

  /**
   * Wake one waiter when an interaction for its session appears or settles.
   *
   * @param {string} sessionId - session to watch.
   * @param {AbortSignal} signal - caller cancellation.
   * @returns {Promise<{type: 'added' | 'settled', interaction: PendingInteraction}>} the next relevant change.
   */
  function waitForActivity(sessionId, signal) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const listener = (event) => {
      if (event.interaction.sessionId !== sessionId && event.interaction.rootSessionId !== sessionId) return
      cleanup()
      resolve(event)
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    const cleanup = () => {
      watchers.delete(listener)
      signal.removeEventListener('abort', onAbort)
    }
    watchers.add(listener)
    signal.addEventListener('abort', onAbort, { once: true })
    return promise
  }

  /**
   * Mark an MCP caller as actively driving a session.
   *
   * While at least one such wait is open, `auto` routes interactions to MCP
   * even if the desktop window is attached.
   *
   * @param {string} rootSessionId - session being driven.
   * @returns {() => void} idempotent release.
   */
  function markMcpActive(rootSessionId) {
    if (rootSessionId === '') return () => {}
    mcpActive.set(rootSessionId, (mcpActive.get(rootSessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (mcpActive.get(rootSessionId) ?? 1) - 1
      if (next <= 0) mcpActive.delete(rootSessionId)
      else mcpActive.set(rootSessionId, next)
    }
  }

  /** @param {string} [rootSessionId] @returns {number} open MCP waits. */
  function mcpActiveCount(rootSessionId) {
    if (rootSessionId === undefined) {
      let total = 0
      for (const count of mcpActive.values()) total += count
      return total
    }
    return mcpActive.get(rootSessionId) ?? 0
  }

  /**
   * Bind one root session's mode.
   *
   * @param {string} rootSessionId - session id.
   * @param {string} mode - one of `INTERACTION_MODES`, or `default` to clear the binding.
   * @returns {string} the resulting mode.
   */
  function setMode(rootSessionId, mode) {
    if (mode === 'default') {
      persist(rootSessionId, 'default')
      return modeOf(rootSessionId)
    }
    if (!INTERACTION_MODES.includes(mode)) {
      throw Object.assign(new Error(`mode must be one of ${INTERACTION_MODES.join(', ')}, or "default"`), { code: 'BAD_MODE' })
    }
    persist(rootSessionId, mode)
    return mode
  }

  /** @returns {Record<string, string>} every explicit binding. */
  function bindingTable() {
    reloadState()
    return Object.fromEntries(bindings)
  }

  /**
   * Settle everything this gate owns. Called from the plugin's effect disposer.
   *
   * Approvals become `cancelled` and questions reject with `ASK_ABORTED`: a
   * pending promise left behind by a reloaded plugin would stall the agent
   * loop of the session that asked.
   */
  function dispose() {
    disposed.value = true
    for (const entry of [...pending.values()]) {
      if (entry.kind === 'approval') settleApproval(entry.id, 'cancelled')
      else settleQuestionReject(entry.id, userQuestionError('ASK_ABORTED', 'the MCP bridge was unloaded before the question was answered'))
    }
    pending.clear()
    mcpActive.clear()
    for (const watcher of [...watchers]) watchers.delete(watcher)
  }

  const disposers = [
    ctx.on('approval/request', onApprovalRequest, { prepend: true }),
    ctx.on('user-questions/request', onUserQuestionRequest, { prepend: true }),
  ]

  return {
    modeOf,
    decide,
    setMode,
    bindingTable,
    reloadState,
    stateStore: store,
    respond,
    listPending,
    hasPending,
    waitForActivity,
    markMcpActive,
    mcpActiveCount,
    hasLiveClient,
    rootSessionIdOf,
    dispose: () => {
      for (const disposer of disposers) {
        try {
          disposer()
        } catch {
          /* already disposed with the fiber */
        }
      }
      dispose()
    },
    /** @internal test seam */
    _pending: pending,
  }
}