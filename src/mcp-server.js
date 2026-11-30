/**
 * MCP protocol layer: JSON-RPC 2.0 messages in, JSON-RPC responses out.
 *
 * The transport (Streamable HTTP in `http-server.js`, and the stdio proxy in
 * `bin/dsh-mcp-stdio.mjs`) only moves bytes; every method name, capability
 * shape, and result envelope lives here so both transports stay consistent.
 *
 * Only the server side of MCP is implemented, with the surface this bridge
 * needs: `initialize`, `ping`, `tools/*`, `resources/*`, `prompts/list` (empty),
 * and `logging/setLevel` (accepted and ignored). Unknown methods answer
 * `-32601`, as the specification requires, so a client can tell "not
 * implemented" from "failed".
 *
 * @module @local/dsh-mcp-bridge/src/mcp-server
 */

/** Protocol revisions this server can speak, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05'])

/** Revision used when the client asks for one we do not know. */
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

/** JSON-RPC / MCP error codes used below. */
export const ERROR_CODES = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
})

export const SERVER_NAME = 'dsh-mcp-bridge'
export const SERVER_VERSION = '1.3.0'

const INSTRUCTIONS = [
  'Drives the running DeepSeek Harness desktop app: workspaces, sessions, prompts, models, permission presets, plan mode, slash commands, background jobs, and subagents.',
  'Start with dsh_list_workspaces, then dsh_list_sessions. Send work with dsh_send_message, which waits by default (`wait: true`) until the turn reaches "idle", raises "input-required", or hits the wait budget.',
  'CRITICAL MONITORING RULE: whenever ANY tool returns `turnSettled: false` or `monitoring.required: true` — dsh_send_message, dsh_wait_session, dsh_get_session, dsh_respond_interaction, dsh_run_command, dsh_manage_queue, dsh_cancel_session, dsh_prompt_subagent, dsh_interrupt_subagent (reasons include "timeout", "queued", "running", "input-required", "responded", "subagent-queued", "subagent-interrupted") — DO NOT stop or report completion; follow `monitoring.nextTool` with `monitoring.nextArgs`. Keep looping `dsh_wait_session` (or polling `dsh_list_subagents` for a subagent) and answering any pending approvals/questions with `dsh_list_pending_interactions` + `dsh_respond_interaction` until `reason` is "idle" and `turnSettled` is `true`.',
  'CRITICAL SESSION HYGIENE RULE: (a) For a long-lived, multi-turn project or the same recurring task, ALWAYS pass a stable `reuseKey` to dsh_create_session (for example "repo-xxx-main") so later calls continue the same real session instead of opening a new blank one every time. (b) For one-off subtasks, code review, or short verification runs, pass `ephemeral: true` (optionally `idleArchiveMs`, for example 600000) and call `dsh_archive_session` when the work is done. (c) If dsh_create_session is called with NEITHER `reuseKey` NOR `ephemeral`, the server treats the new session as `ephemeral: true` by default (unless the operator disabled `defaultEphemeral`) and tracks it for idle archiving; only pass `ephemeral: false` when you deliberately need a resident session that is not bound to a reuseKey. Before creating anything, look for an existing session to reuse.',
  'Messages, tool calls, and assistant output you produce here appear live in the same session the desktop window shows.',
  'For long-lived MCP jobs use dsh_create_session with reuseKey (and ephemeral/idleArchiveMs when the session is disposable). Run dsh_cleanup_sessions with its default dryRun:true before any archive or confirmed delete.',
].join(' ')

/**
 * @typedef {object} McpSession
 * @property {string} id - transport session id.
 * @property {string} protocolVersion - negotiated revision.
 * @property {boolean} initialized - whether `initialize` completed.
 */

/**
 * Build the protocol handler.
 *
 * @param {object} options - dependencies.
 * @param {{tools: object[], resources: object[], resourceTemplates: object[], callTool: Function, readResource: Function}} options.registry - tool catalog.
 * @param {{info: Function, warn: Function, error: Function, debug?: Function}} options.logger - host logger.
 * @param {boolean} [options.toolListChanged] - advertise `tools.listChanged`.
 * @param {string} [options.customInstructions] - operator guidance appended to the initialize instructions.
 * @returns {{handleMessage: Function, negotiate: Function, session: Function}} the handler.
 */
export function createMcpProtocol({ registry, logger, toolListChanged = false, customInstructions }) {
  const operatorInstructions =
    typeof customInstructions === 'string' && customInstructions !== ''
      ? `${INSTRUCTIONS}\n\nOPERATOR CUSTOM INSTRUCTIONS:\n${customInstructions}`
      : INSTRUCTIONS

  /**
   * Pick the protocol revision for one `initialize` request.
   *
   * @param {unknown} requested - the client's `protocolVersion`.
   * @returns {string} a revision this server speaks.
   */
  function negotiate(requested) {
    if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested
    return LATEST_PROTOCOL_VERSION
  }

  /** Build one success response. */
  function result(id, value) {
    return { jsonrpc: '2.0', id, result: value }
  }

  /** Build one error response. */
  function failure(id, code, message, data) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } }
  }

  /** Server capabilities advertised at initialize. */
  function capabilities() {
    return {
      tools: { listChanged: toolListChanged === true },
      resources: { subscribe: false, listChanged: false },
      logging: {},
    }
  }

  /**
   * Whether one message is a notification (no `id`, no response expected).
   *
   * @param {object} message - JSON-RPC message.
   * @returns {boolean} true for notifications and client responses.
   */
  function isNotification(message) {
    return message.id === undefined || message.id === null
  }

  /**
   * Dispatch one JSON-RPC message.
   *
   * @param {object} message - a parsed JSON-RPC message.
   * @param {McpSession} session - the transport session (mutated by `initialize`).
   * @returns {Promise<object | undefined>} a response, or undefined for notifications.
   */
  async function handleMessage(message, session) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return failure(null, ERROR_CODES.invalidRequest, 'Invalid Request')
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return failure(message.id ?? null, ERROR_CODES.invalidRequest, 'Invalid Request: expected jsonrpc "2.0" and a method')
    }
    const id = message.id
    const params = typeof message.params === 'object' && message.params !== null ? message.params : {}

    // Notifications: act, never answer. A `notifications/*` method is treated
    // as a notification even when a client wrongly attaches an id, because
    // answering it would make a violation of the spec look like a server bug.
    const notificationMethod = message.method.startsWith('notifications/')
    if (isNotification(message) || notificationMethod) {
      if (message.method === 'notifications/initialized') session.initialized = true
      return undefined
    }

    switch (message.method) {
      case 'initialize': {
        const protocolVersion = negotiate(params.protocolVersion)
        session.protocolVersion = protocolVersion
        return result(id, {
          protocolVersion,
          capabilities: capabilities(),
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: operatorInstructions,
        })
      }
      case 'ping':
        return result(id, {})
      case 'logging/setLevel':
        return result(id, {})
      case 'tools/list':
        return result(id, { tools: registry.tools })
      case 'tools/call': {
        const name = params.name
        if (typeof name !== 'string' || name === '') return failure(id, ERROR_CODES.invalidParams, 'tools/call requires a tool name')
        const args = params.arguments === undefined ? {} : params.arguments
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          return failure(id, ERROR_CODES.invalidParams, 'tool arguments must be an object')
        }
        try {
          const value = await registry.callTool(name, args)
          return result(id, toolResult(value))
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : undefined
          logger.warn?.('mcp-bridge: tool %s failed (%s): %s', name, code ?? 'ERROR', error?.message ?? String(error))
          return result(id, toolError(error, code))
        }
      }
      case 'resources/list':
        return result(id, { resources: registry.resources })
      case 'resources/templates/list':
        return result(id, { resourceTemplates: registry.resourceTemplates ?? [] })
      case 'resources/read': {
        const uri = params.uri
        if (typeof uri !== 'string' || uri === '') return failure(id, ERROR_CODES.invalidParams, 'resources/read requires a uri')
        try {
          const content = await registry.readResource(uri)
          return result(id, {
            contents: [
              {
                uri: content.uri,
                mimeType: content.mimeType ?? 'application/json',
                text: typeof content.text === 'string' ? content.text : JSON.stringify(content.value),
              },
            ],
          })
        } catch (error) {
          return failure(id, ERROR_CODES.invalidParams, `cannot read ${uri}: ${error?.message ?? String(error)}`)
        }
      }
      case 'prompts/list':
        return result(id, { prompts: [] })
      default:
        return failure(id, ERROR_CODES.methodNotFound, `Method not found: ${message.method}`)
    }
  }

  /** Wrap a tool's return value in the MCP `tools/call` result envelope. */
  function toolResult(value) {
    // Compact on the wire: pretty-printing doubled the text block's size and
    // pushed routine replies past MCP clients' spill-to-disk threshold.
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    const structured = typeof value === 'object' && value !== null && !Array.isArray(value)
    return {
      content: [{ type: 'text', text: text ?? 'null' }],
      ...(structured ? { structuredContent: value } : {}),
      isError: false,
    }
  }

  /** Wrap a thrown tool error as an MCP tool error result. */
  function toolError(error, code) {
    const message = error?.message ?? String(error)
    const payload = { error: message, ...(code === undefined ? {} : { code }) }
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true }
  }

  return {
    handleMessage,
    negotiate,
    /** @returns {McpSession} a fresh transport session. */
    session: () => ({ id: '', protocolVersion: LATEST_PROTOCOL_VERSION, initialized: false }),
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  }
}
