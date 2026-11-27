/**
 * MCP tools backed by the optional `zcodeWorkflow` service.
 *
 * These definitions are only added to the catalog when `dsh-workflow-zcode`
 * is installed and `exposeZcodeTools` allows it. They never import that
 * package: the service object is discovered on the Cordis context, and every
 * handler re-checks it, so a plugin that is unloaded after the tool list was
 * read still fails with a clear `SERVICE_UNAVAILABLE` instead of a stack trace.
 *
 * @module @local/dsh-mcp-bridge/src/zcode-tools
 */

import { OpsError } from './dsh-ops.js'

const RUN_ID = {
  type: 'string',
  description: 'Workflow run id (`dwfrun-…`) as returned by dsh_zcode_list_runs or dsh_zcode_get_run.',
}

const SESSION_ID = {
  type: 'string',
  description: 'DSH session id that owns the workflow run (the session that started it).',
}

/** The workflow control service only prunes terminal journal rows. */
const PRUNABLE_STATUSES = Object.freeze(['completed', 'failed', 'cancelled'])

function objectSchema(properties, required = []) {
  return { type: 'object', properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }
}

/**
 * Wrap one service call with discovery and error translation.
 *
 * @param {Function} getService - returns the optional service or `undefined`.
 * @param {Function} body - receives the service and returns a plain JSON value.
 * @returns {Promise<object>} the service result.
 */
async function invoke(getService, body) {
  const service = getService()
  if (service === undefined || service === null) {
    throw new OpsError(
      'SERVICE_UNAVAILABLE',
      'The zcodeWorkflow service is not available. Install/enable @local/dsh-workflow-zcode, or set exposeZcodeTools to "auto" (the default) so these tools appear only when the plugin is loaded.',
    )
  }
  try {
    return await body(service)
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('WORKFLOW_')) {
      throw new OpsError(error.code, error.message ?? String(error))
    }
    throw error
  }
}

/**
 * Validate the prune request independently of the JSON schema.
 *
 * This is deliberately strict: `null` or a wrong primitive type must fail
 * rather than be dropped. In particular, a dropped `sessionId` would widen a
 * prune from one session to every session, so it is never silently ignored.
 *
 * @param {object} args - validated (or direct) tool arguments.
 * @returns {object} the exact request passed to the workflow service.
 */
function pruneRequest(args = {}) {
  const bad = (message) => { throw new OpsError('BAD_REQUEST', message) }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) bad('prune arguments must be an object')
  const dryRun = args.dryRun === undefined ? true : args.dryRun
  if (typeof dryRun !== 'boolean') bad('dryRun must be a boolean')
  const request = { dryRun }
  if (args.olderThanMs !== undefined) {
    if (typeof args.olderThanMs !== 'number' || !Number.isFinite(args.olderThanMs) || args.olderThanMs < 0) {
      bad('olderThanMs must be a non-negative number')
    }
    request.olderThanMs = args.olderThanMs
  }
  if (args.statuses !== undefined) {
    if (!Array.isArray(args.statuses) || args.statuses.length === 0 || args.statuses.some((status) => !PRUNABLE_STATUSES.includes(status))) {
      bad(`statuses must be a non-empty array of ${PRUNABLE_STATUSES.join(', ')}`)
    }
    request.statuses = args.statuses
  }
  if (args.maxDelete !== undefined) {
    if (typeof args.maxDelete !== 'number' || !Number.isSafeInteger(args.maxDelete) || args.maxDelete < 1) {
      bad('maxDelete must be a positive safe integer')
    }
    request.maxDelete = args.maxDelete
  }
  if (args.sessionId !== undefined) {
    if (typeof args.sessionId !== 'string' || args.sessionId.trim() === '') bad('sessionId must be a non-empty string')
    request.sessionId = args.sessionId.trim()
  }
  return request
}

/**
 * Build the optional tool definitions for one registry lifetime.
 *
 * @param {object} options - dependencies.
 * @param {Function} options.getService - soft discovery for `zcodeWorkflow`.
 * @returns {Array<object>} tool definitions.
 */
export function createZcodeToolDefinitions({ getService }) {
  return [
    {
      name: 'dsh_zcode_list_runs',
      title: 'List ZCode workflow runs',
      description:
        'List workflow runs recorded by @local/dsh-workflow-zcode, newest first, compact by default (status, current phase, node counts, spent tokens, actor count). Filter by owning `sessionId`, workspace `cwd`, or `status`. Requires the optional zcodeWorkflow service.',
      inputSchema: objectSchema({
        sessionId: { type: 'string', description: 'Only runs started by this session.' },
        cwd: { type: 'string', description: 'Only runs recorded in this working directory.' },
        status: { type: 'string', enum: ['pending', 'running', 'completed', 'failed', 'cancelled'], description: 'Only runs in this status.' },
        limit: { type: 'number', description: 'Maximum rows (default 20, max 100).' },
      }),
      handler: async (args) => await invoke(getService, (service) => service.listRuns(args)),
    },
    {
      name: 'dsh_zcode_get_run',
      title: 'Get ZCode workflow run',
      description:
        'Read one workflow run: current phase, node states, actors with their subagent `sessionId`s and token counts, artifacts, error, and a bounded node list. The script source and full trace are omitted unless `includeScript` / `includeTrace` are set. Use an actor `sessionId` with dsh_read_events to inspect that actor’s turns.',
      inputSchema: objectSchema(
        {
          runId: RUN_ID,
          sessionId: SESSION_ID,
          includeScript: { type: 'boolean', description: 'Include the workflow script source (can be large; default false).' },
          includeTrace: { type: 'boolean', description: 'Include the last `maxEvents` lifecycle events (default false).' },
          maxNodes: { type: 'number', description: 'Maximum node rows in the reply (default 50, max 500).' },
          maxEvents: { type: 'number', description: 'Maximum trace events when includeTrace is true (default 50, max 500).' },
        },
        ['runId', 'sessionId'],
      ),
      handler: async (args) => await invoke(getService, (service) => service.getRun(args)),
    },
    {
      name: 'dsh_zcode_control_run',
      title: 'Control a ZCode workflow run',
      description:
        'Act on exactly one workflow run without cancelling its parent session. `cancel` aborts a live run; `resume` restarts a failed/cancelled run (reusing completed journal nodes); `configure` changes maxConcurrency/subagentModel only and never starts a run; `delete` removes a settled run. Requires the optional zcodeWorkflow service.',
      inputSchema: objectSchema(
        {
          runId: RUN_ID,
          sessionId: SESSION_ID,
          action: { type: 'string', enum: ['cancel', 'resume', 'configure', 'delete'], description: 'Operation to perform.' },
          allowRehydrate: { type: 'boolean', description: 'resume only: recreate a missing actor session instead of failing.' },
          maxConcurrency: { type: 'number', description: 'resume/configure: new simultaneous-subagent limit (1-64).' },
          subagentModel: { type: 'string', description: 'resume/configure: subagent model as "provider/model", or "session".' },
        },
        ['runId', 'sessionId', 'action'],
      ),
      handler: async (args) => await invoke(getService, async (service) => {
        if (args.action === 'cancel') return await service.cancelRun({ runId: args.runId, sessionId: args.sessionId })
        if (args.action === 'resume') {
          return await service.resumeRun({
            runId: args.runId,
            sessionId: args.sessionId,
            ...(args.allowRehydrate === undefined ? {} : { allowRehydrate: args.allowRehydrate }),
            ...(args.maxConcurrency === undefined ? {} : { maxConcurrency: args.maxConcurrency }),
            ...(args.subagentModel === undefined ? {} : { subagentModel: args.subagentModel }),
          })
        }
        if (args.action === 'configure') {
          return await service.configureRun({
            runId: args.runId,
            sessionId: args.sessionId,
            ...(args.maxConcurrency === undefined ? {} : { maxConcurrency: args.maxConcurrency }),
            ...(args.subagentModel === undefined ? {} : { subagentModel: args.subagentModel }),
          })
        }
        return await service.deleteRun({ runId: args.runId, sessionId: args.sessionId })
      }),
    },
    {
      name: 'dsh_zcode_prune_runs',
      title: 'Prune ZCode workflow runs',
      description:
        'Ask the optional zcodeWorkflow service to prune old run journal rows. `dryRun` defaults to true; set it to false only after reviewing a dry-run. Requires a workflow plugin that exposes `pruneRuns` (0.2.4+).',
      inputSchema: objectSchema({
        dryRun: { type: 'boolean', description: 'Report only (default true).' },
        olderThanMs: { type: 'number', description: 'Only runs older than this many milliseconds.' },
        statuses: {
          type: 'array',
          items: { type: 'string', enum: PRUNABLE_STATUSES },
          description: 'Only terminal runs in these statuses.',
        },
        maxDelete: { type: 'number', description: 'Maximum runs to prune.' },
        sessionId: { type: 'string', description: 'Only runs owned by this session.' },
      }),
      handler: async (args) => await invoke(getService, async (service) => {
        if (typeof service.pruneRuns !== 'function') {
          throw new OpsError(
            'SERVICE_UNAVAILABLE',
            'this zcodeWorkflow service does not expose pruneRuns; upgrade @local/dsh-workflow-zcode to 0.2.4 or newer',
          )
        }
        return await service.pruneRuns(pruneRequest(args))
      }),
    },
    {
      name: 'dsh_zcode_session_policy',
      title: 'ZCode session workflow policy',
      description:
        'Read or change whether one session auto-approves the next workflow execution (the "工作流执行确认" prompt). Omit `autoApprove` to read; pass true/false to set. This is the same journal policy the sidebar panel edits.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          autoApprove: { type: 'boolean', description: 'Set the policy; omit to read it.' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await invoke(getService, (service) => (
        args.autoApprove === undefined
          ? service.getSessionPolicy({ sessionId: args.sessionId })
          : service.setSessionPolicy({ sessionId: args.sessionId, autoApprove: args.autoApprove })
      )),
    },
  ]
}
