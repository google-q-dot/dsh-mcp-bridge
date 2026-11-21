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
