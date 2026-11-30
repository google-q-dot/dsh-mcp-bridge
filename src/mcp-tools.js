/**
 * The MCP tool and resource catalog.
 *
 * One table is the single source of truth: the protocol layer only knows how to
 * frame JSON-RPC, so every schema, description, and handler lives here and
 * nowhere else. Handlers return plain JSON; the protocol layer serializes it
 * into a `tools/call` result and turns a thrown `OpsError` into `isError`.
 *
 * @module @local/dsh-mcp-bridge/src/mcp-tools
 */

import { createZcodeToolDefinitions } from './zcode-tools.js'

const SESSION_ID = {
  type: 'string',
  description: 'DSH session id (as returned by dsh_list_sessions or dsh_create_session).',
}

const INTERACTION_MODE = {
  type: 'string',
  enum: ['auto', 'mcp', 'ui', 'auto-approve', 'default'],
  description:
    'Who answers approvals and questions for this session: "auto" (MCP while no desktop window is attached or an MCP wait owns the session, else the window), "mcp" (always this bridge), "ui" (always the desktop window), "auto-approve" (approvals are granted, questions still follow "auto"), "default" (clear the binding).',
}

const MODEL = {
  type: 'object',
  description: 'Model selection.',
  properties: {
    provider: { type: 'string', description: 'Provider id from dsh_list_capabilities.models.' },
    model: { type: 'string', description: 'Model id within that provider.' },
    reasoningEffort: { type: 'string', description: 'Optional reasoning effort id declared by the model.' },
  },
  required: ['provider', 'model'],
  additionalProperties: false,
}

function objectSchema(properties, required = []) {
  return { type: 'object', properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }
}

/**
 * Build the catalog bound to one plugin lifetime.
 *
 * @param {object} options - dependencies.
 * @param {object} options.ops - operations from `createOps`.
 * @param {object} options.gate - the interaction gate.
 * @param {object} options.config - normalized plugin config.
 * @param {{info: Function, warn: Function, error: Function}} options.logger - host logger.
 * @param {Function} [options.getZcodeService] - soft discovery for the optional workflow service.
 * @returns {{tools: object[], resources: object[], callTool: Function, readResource: Function, listResources: Function}} catalog.
 */
export function createToolRegistry({ ops, gate, config, logger, getZcodeService = () => undefined }) {
  /** @type {Array<{name: string, title: string, description: string, inputSchema: object, handler: (args: object) => Promise<object>}>} */
  const definitions = [
    // ---------------------------------------------------------- A. discovery
    {
      name: 'dsh_list_workspaces',
      title: 'List workspaces',
      description: 'List the desktop app workspaces with their directory, title, session ids, and directory status.',
      inputSchema: objectSchema({}),
      handler: async () => await ops.listWorkspaces(),
    },
    {
      name: 'dsh_create_workspace',
      title: 'Create workspace',
      description: 'Register a workspace for an existing directory (reuses the registration when the directory is already owned).',
      inputSchema: objectSchema(
        {
          path: { type: 'string', description: 'Absolute path of an existing directory.' },
          title: { type: 'string', description: 'Optional display title for a new registration.' },
        },
        ['path'],
      ),
      handler: async (args) => await ops.createWorkspace(args),
    },
    {
      name: 'dsh_list_sessions',
      title: 'List sessions',
      description:
        'List visible sessions, newest activity first. Rows carry only light metadata: projections are omitted unless `includeProjections` is true, and even then only a small title/plan/permissions subset is added (conversation-sized diagnostics are dropped). Pass `query` to restrict to sessions whose log contains a literal string, or `workspaceId` to one workspace. Subagent children are hidden unless `includeSubagents` is true. SEARCH FIRST: before calling dsh_create_session, list/search here and reuse an existing session (or its `reuseKey`) instead of adding another blank one.',
      inputSchema: objectSchema({
        workspaceId: { type: 'string', description: 'Only sessions in this workspace.' },
        query: { type: 'string', description: 'Literal text to search for in session content.' },
        includeSubagents: { type: 'boolean', description: 'Include subagent child sessions (default false).' },
        includeProjections: { type: 'boolean', description: 'Add a bounded title/plan/permissions projection subset per row (slower; default false).' },
        limit: { type: 'number', description: 'Maximum rows to return (default 30, max 200).' },
      }),
      handler: async (args) => await ops.listSessions(args),
    },
    {
      name: 'dsh_get_session',
      title: 'Get session',
      description:
        'Read one session in detail: passive state (cursor, running, queue, pending input), a bounded projection view (title, goal, plan, permissions, todos, model, token/context pressure), workspace, live model, interaction mode, every interaction currently waiting on a human, plus `turnSettled` and a `monitoring` follow-up directive when active work or pending input remains. Conversation-sized diagnostics such as `contextHeaders`, `turnOutline`, `contextTimeline` and `contextActivity` are omitted by default; pass `fullProjections: true` to include them.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          includeRecentEvents: { type: 'boolean', description: 'Append the most recent summarized events (default false).' },
          maxMessages: { type: 'number', description: 'Event page budget when includeRecentEvents is true (default 20).' },
          fullProjections: {
            type: 'boolean',
            description: 'Return the raw host projection values, including conversation-sized diagnostics (default false). Use only for debugging; on long sessions this can exceed hundreds of KB.',
          },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.getSession(args),
    },

    // ---------------------------------------------------------- B. lifecycle
    {
      name: 'dsh_create_session',
      title: 'Create session',
      description:
        'SESSION HYGIENE RULE (read before every call): for a long-lived, multi-turn project or the same recurring task, pass a stable `reuseKey` (for example "repo-xxx-main") so later calls continue the same real session instead of opening a new blank one. For one-off subtasks, code review, or short verification, pass `ephemeral: true` (optionally `idleArchiveMs`, for example 600000) and call `dsh_archive_session` when the work is finished. If you pass NEITHER `reuseKey` NOR `ephemeral`, the server defaults the new session to `ephemeral: true` (the config fallback `defaultEphemeral`) and auto-archives it when idle; the result then says `ephemeralDefaulted: true` with a `hygieneHint`. Pass `ephemeral: false` explicitly only when you deliberately need a resident session that is not bound to a reuseKey. Create a session only after dsh_list_sessions shows nothing reusable — then optionally rename it and apply a model, permission preset, plan mode, or interaction mode. `workspaceId` and `cwd` are mutually exclusive.',
      inputSchema: objectSchema({
        workspaceId: { type: 'string', description: 'Workspace to place the session in.' },
        cwd: { type: 'string', description: 'Working directory instead of a workspace.' },
        agentPreset: { type: 'string', description: 'Agent preset id (see dsh_list_capabilities.agentPresets).' },
        title: { type: 'string', description: 'Session title.' },
        model: MODEL,
        permissionPreset: { type: 'string', description: 'Permission preset name, e.g. read-only, workspace-write, danger-full-access.' },
        planMode: { type: 'boolean', description: 'Start in plan mode.' },
        interactionMode: INTERACTION_MODE,
        reuseKey: {
          type: 'string',
          description:
            'Stable logical key for a recurring project or task (e.g. "repo-xxx-main"): later calls continue the same real session instead of creating another one. Always prefer this for long-lived work. A session created with a reuseKey is never auto-marked ephemeral by the default fallback.',
        },
        reuseExisting: { type: 'boolean', description: 'Reuse the session bound to reuseKey when it still exists (default true).' },
        resetOnReuse: { type: 'boolean', description: 'Archive the previous idle session bound to reuseKey and create a fresh one (default false).' },
        ephemeral: {
          type: 'boolean',
          description:
            'For one-off subtasks, code review, or short verification: track this session for automatic idle archiving, then call dsh_archive_session when done. When omitted together with reuseKey, the server defaults it to true unless the plugin config sets defaultEphemeral: false; pass false explicitly only for a resident session without a reuseKey.',
        },
        idleArchiveMs: {
          type: 'number',
          description:
            'Idle age for tracked sessions (e.g. 600000); defaults to the plugin ephemeralIdleArchiveMs for ephemeral sessions. A positive value enables tracking; only sessions marked ephemeral are eligible for automatic idle archiving.',
        },
      }),
      handler: async (args) => await ops.createSession(args),
    },
    {
      name: 'dsh_cleanup_sessions',
      title: 'Clean up old sessions',
      description:
        'Archive old sessions after safety checks. `dryRun` defaults to true. Running, pinned, pending-interaction and unknown-state sessions are never touched; explicit archive may stop an idle live session. `action: "delete"` physically removes only already-archived cold sessions after `confirm: true` and never touches a live session; the session directory must resolve inside $DSH_HOME/sessions, and the same guards as dsh-remote apply (archived, !live, !running, !pinned, !pending, idle). Removing a cross-process session.lock inode cannot be made race-free because the persistence service has no lease-aware deletion API.',
      inputSchema: objectSchema({
        action: { type: 'string', enum: ['archive', 'delete'], description: 'archive (default) or delete.' },
        dryRun: { type: 'boolean', description: 'Report only; default true.' },
        confirm: { type: 'boolean', description: 'Must be true for action delete with dryRun:false.' },
        olderThanMs: { type: 'number', description: 'Only sessions whose updatedAt is at least this old.' },
        onlyEphemeral: { type: 'boolean', description: 'Only sessions tracked as ephemeral.' },
        onlyBlank: { type: 'boolean', description: 'Only blank sessions.' },
        onlySubagents: { type: 'boolean', description: 'Only subagent child sessions.' },
        archivedOnly: { type: 'boolean', description: 'Only sessions already in the archive set.' },
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Explicit session ids to consider.' },
        excludeSessionIds: { type: 'array', items: { type: 'string' }, description: 'Session ids to exclude.' },
        cwd: { type: 'string', description: 'Only sessions whose cwd matches this directory.' },
        maxCount: { type: 'number', description: 'Maximum sessions to process (default 100, max 500).' },
      }),
      handler: async (args) => await ops.cleanupSessions(args),
    },
    {
      name: 'dsh_fork_session',
      title: 'Fork session',
      description: 'Fork a session from an optional inclusive event boundary (omit `atSeq` for the latest completed turn).',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          atSeq: { type: 'number', description: 'Inclusive event sequence to fork at.' },
          title: { type: 'string', description: 'Title for the new session.' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.forkSession(args),
    },
    {
      name: 'dsh_rename_session',
      title: 'Rename session',
      description: 'Rename one session.',
      inputSchema: objectSchema({ sessionId: SESSION_ID, title: { type: 'string', description: 'New title.' } }, ['sessionId', 'title']),
      handler: async (args) => await ops.renameSession(args),
    },
    {
      name: 'dsh_archive_session',
      title: 'Archive, pin, or unpin a session',
      description: 'Archive (stopping its running work), unarchive, pin, or unpin one session.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          action: { type: 'string', enum: ['archive', 'unarchive', 'pin', 'unpin'], description: 'What to do (default archive).' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.archiveSession(args),
    },

    // ------------------------------------------------------- C. configuration
    {
      name: 'dsh_list_capabilities',
      title: 'List capabilities',
      description:
        'Read the routable model catalog, agent presets, permission presets, and — when `sessionId` is given — the slash commands and current permission preset visible to that session. When the plugin config sets `customInstructions`, the result also returns them as `callerGuidelines`; follow those operator instructions.',
      inputSchema: objectSchema({ sessionId: { type: 'string', description: 'Optional session whose visible commands should be listed.' } }),
      handler: async (args) => await ops.listCapabilities(args),
    },
    {
      name: 'dsh_configure_session',
      title: 'Configure session',
      description:
        'Change a session model, permission preset, plan mode, working directory, or interaction mode. Plan and permission switches go through the same `/plan` and `/permission` commands the desktop UI uses. Returns a bounded projection view unless `fullProjections` is true.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          model: MODEL,
          permissionPreset: { type: 'string', description: 'Permission preset name.' },
          planMode: { type: 'boolean', description: 'Enter (true) or leave (false) plan mode.' },
          cwd: { type: 'string', description: 'New working directory for the session.' },
          interactionMode: INTERACTION_MODE,
          fullProjections: { type: 'boolean', description: 'Return raw host projection values, including conversation-sized diagnostics (default false).' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.configureSession(args),
    },

    // ------------------------------------------------------------- D. prompts
    {
      name: 'dsh_send_message',
      title: 'Send message',
      description:
        'Send a user message to a session — the same message the desktop window would show. Wait is ENABLED BY DEFAULT (`wait: true`), so the call blocks until the turn reaches "idle", raises "input-required", or hits `timeoutMs`, routing any mid-turn approval or question to the MCP client. If `turnSettled` is false (including `reason: "timeout"`, `"input-required"`, or explicit `wait: false` returning `reason: "queued"`), you MUST keep monitoring via `monitoring.nextTool` (`dsh_wait_session` / `dsh_respond_interaction`) until `reason` is `"idle"` and `turnSettled` is `true`. For a one-off ephemeral session, call `dsh_archive_session` once the work is done instead of leaving it idle; a settled ephemeral reply carries a `hygieneHint` saying so.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          text: { type: 'string', description: 'Message text. Required unless images are supplied.' },
          images: {
            type: 'array',
            description: 'Base64 images sent with the message.',
            items: objectSchema(
              {
                mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], description: 'Image MIME type.' },
                data: { type: 'string', description: 'Base64 payload without a data: prefix.' },
                name: { type: 'string', description: 'Optional file name.' },
              },
              ['data'],
            ),
          },
          mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) delivers after the current turn; steer interrupts at the next step.' },
          wait: {
            type: 'boolean',
            default: true,
            description:
              'Wait for the turn to settle (default true). Pass false only for parallel fan-out; when false, you MUST immediately follow up with dsh_wait_session until idle.',
          },
          timeoutMs: {
            type: 'number',
            description:
              'Wait budget in milliseconds (default 30000, capped by the plugin maxWaitMs). If a slice times out (`turnSettled: false`), continue calling dsh_wait_session until `reason` is "idle".',
          },
          maxMessages: { type: 'number', description: 'Assistant-output page budget (default 40).' },
          clientTimeZone: { type: 'string', description: 'IANA time zone of the caller (e.g. Asia/Shanghai).' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.sendMessage(args),
    },
    {
      name: 'dsh_wait_session',
      title: 'Wait for a session',
      description:
        'Wait until the session is idle (`turnSettled: true`), an interaction needs a decision (`reason: "input-required"`), or the budget expires (`reason: "timeout"`). Keep calling this tool in a loop (using the returned `cursor` as `afterSeq`, and answering any `input-required` prompts via `dsh_respond_interaction`) whenever `turnSettled` is false until `reason` is `"idle"`.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          afterSeq: { type: 'number', description: 'Only report output strictly after this event sequence.' },
          timeoutMs: { type: 'number', description: 'Wait budget in milliseconds (default 30000).' },
          maxMessages: { type: 'number', description: 'Output page budget (default 40).' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.waitSession(args),
    },
    {
      name: 'dsh_read_events',
      title: 'Read session events',
      description:
        'Read one chronological page of session history as compact records (user/assistant text, tool calls and results, turn boundaries). Use `beforeSeq` to page backwards and `cursor` to continue. Pass `subagentChildSessionId` to read a subagent child log.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          subagentChildSessionId: { type: 'string', description: 'Read this subagent child log under sessionId instead of the session itself.' },
          throughSeq: { type: 'number', description: 'Read up to and including this event sequence.' },
          beforeSeq: { type: 'number', description: 'Read strictly before this event sequence (backward paging).' },
          maxMessages: { type: 'number', description: 'Page budget (default 40, max 400).' },
          minTurns: { type: 'number', description: 'Also require at least this many turns in the page.' },
        },
        ['sessionId'],
      ),
      handler: async (args) => await ops.readEvents(args),
    },
    {
      name: 'dsh_cancel_session',
      title: 'Cancel the active turn',
      description:
        'Cancel the active turn of a session without dropping its queued input. The result reports `turnSettled`; cancellation is a request, so when it is false (the turn is still winding down) keep monitoring with `dsh_wait_session` until idle.',
      inputSchema: objectSchema({ sessionId: SESSION_ID }, ['sessionId']),
      handler: async (args) => await ops.cancelSession(args),
    },
    {
      name: 'dsh_manage_queue',
      title: 'Manage the prompt queue',
      description:
        'Remove, steer, or edit one still-pending queued prompt. `itemId` comes from dsh_get_session.state.queue. Steering can resume the turn, so the result reports `turnSettled`; when false, keep monitoring with `dsh_wait_session` until idle.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          itemId: { type: 'string', description: 'Queued message id.' },
          action: { type: 'string', enum: ['remove', 'steer', 'edit'], description: 'What to do with the queued item.' },
          text: { type: 'string', description: 'Replacement text when action is edit.' },
        },
        ['sessionId', 'itemId', 'action'],
      ),
      handler: async (args) => await ops.manageQueue(args),
    },
    {
      name: 'dsh_list_commands',
      title: 'List slash commands',
      description: 'List the slash commands this session can run, including plugin- and skill-registered ones (/compact, /plan, /permission, /goal, …).',
      inputSchema: objectSchema({ sessionId: SESSION_ID }, ['sessionId']),
      handler: async (args) => await ops.listCommands(args),
    },
    {
      name: 'dsh_run_command',
      title: 'Run a slash command',
      description:
        'Execute one slash command in a session, e.g. "/compact" or "/plan off". Pass the line with its leading slash. Not for ordinary conversation — use dsh_send_message for that. A command can resume the model (for example "/plan <message>"), so the result reports `turnSettled`; when false, keep monitoring with `dsh_wait_session` until idle.',
      inputSchema: objectSchema(
        {
          sessionId: SESSION_ID,
          line: { type: 'string', description: 'Full command line, including the leading slash.' },
        },
        ['sessionId', 'line'],
      ),
      handler: async (args) => await ops.runCommand(args),
    },

    // -------------------------------------------------------- E. interactions
    {
      name: 'dsh_list_pending_interactions',
      title: 'List pending interactions',
      description:
        'List everything currently blocked on a human: approvals and questions suspended by this bridge (answer with dsh_respond_interaction), events the desktop window is showing, and timed questions that already expired into a `continued` state (still answerable).',
      inputSchema: objectSchema({ sessionId: { type: 'string', description: 'Optional session filter.' } }),
      handler: async (args) => await ops.listPendingInteractions(args),
    },
    {
      name: 'dsh_respond_interaction',
      title: 'Answer a pending interaction',
      description:
        'Answer one suspended approval/question by `interactionId`, or one `continued` question by `sessionId` + `callId`. Approvals take `outcome` (allowed-once | rejected | cancelled). Questions take `answers` (one entry per question), or `approve`/`feedback` for a plan review, or `selected`/`custom` for a single question, or `cancel: true`. Because answering resumes the turn, immediately follow up with `dsh_wait_session` (`monitoring.nextTool`) until `reason` is `"idle"`.',
      inputSchema: objectSchema({
        interactionId: { type: 'string', description: 'Id from dsh_list_pending_interactions.' },
        sessionId: { type: 'string', description: 'Session of a continued question.' },
        callId: { type: 'string', description: 'Call id of a continued question.' },
        outcome: { type: 'string', enum: ['allowed-once', 'rejected', 'cancelled'], description: 'Approval decision.' },
        answers: {
          type: 'array',
          description: 'One entry per question of the interaction.',
          items: objectSchema(
            {
              id: { type: 'string', description: 'Question id.' },
              selected: { type: 'array', items: { type: 'string' }, description: 'Selected option labels.' },
              custom: { type: 'string', description: 'Free-form answer.' },
            },
            ['id'],
          ),
        },
        approve: { type: 'boolean', description: 'Plan review: approve the plan (true) or keep planning (false).' },
        feedback: { type: 'string', description: 'Plan review: feedback sent back with a rejection.' },
        selected: { type: 'array', items: { type: 'string' }, description: 'Single-question shorthand: selected labels.' },
        custom: { type: 'string', description: 'Single-question shorthand: free-form answer.' },
        cancel: { type: 'boolean', description: 'Reject the question as cancelled so the model sees a clean exit.' },
      }),
      handler: async (args) => await ops.respondInteraction(args),
    },
    {
      name: 'dsh_set_interaction_mode',
      title: 'Set the interaction mode',
      description:
        'Bind who answers approvals and questions for a session (and its subagents). Use "default" to clear the binding. This is the switch between a fully automated MCP-driven session and one where the desktop window keeps asking.',
      inputSchema: objectSchema({ sessionId: SESSION_ID, mode: INTERACTION_MODE }, ['sessionId', 'mode']),
      handler: async (args) => await ops.setInteractionMode(args),
    },

    // ---------------------------------------------------------------- F. jobs
    {
      name: 'dsh_list_jobs',
      title: 'List background jobs',
      description: 'List the background jobs (bash/formatters and other job controllers) of one session, or every visible job.',
      inputSchema: objectSchema({ sessionId: { type: 'string', description: 'Optional session filter.' } }),
      handler: async (args) => await ops.listJobs(args),
    },
    {
      name: 'dsh_read_job_output',
      title: 'Read job output',
      description: 'Read a job’s current state and output, optionally from a byte offset for incremental polling.',
      inputSchema: objectSchema(
        {
          jobId: { type: 'string', description: 'Job id from dsh_list_jobs.' },
          fromOffset: { type: 'number', description: 'Read output from this byte offset (default 0).' },
          sessionId: { type: 'string', description: 'Owning session, when the job is session-scoped.' },
        },
        ['jobId'],
      ),
      handler: async (args) => await ops.readJobOutput(args),
    },
    {
      name: 'dsh_kill_job',
      title: 'Kill a background job',
      description: 'Request cancellation of one background job.',
      inputSchema: objectSchema(
        {
          jobId: { type: 'string', description: 'Job id.' },
          sessionId: { type: 'string', description: 'Owning session, when the job is session-scoped.' },
          reason: { type: 'string', description: 'Recorded reason.' },
        },
        ['jobId'],
      ),
      handler: async (args) => await ops.killJob(args),
    },
  ]

  if (config.exposeSubagents !== false) {
    definitions.push(
      {
        name: 'dsh_list_subagents',
        title: 'List subagents',
        description: 'List the subagent tree below a session (id, path, depth, mode, activity) without resuming any child.',
        inputSchema: objectSchema({ sessionId: SESSION_ID }, ['sessionId']),
        handler: async (args) => await ops.listSubagents(args),
      },
      {
        name: 'dsh_prompt_subagent',
        title: 'Message a subagent',
        description:
          'Send a message to a continuable subagent child. The child must belong to the same subagent tree. Follow up with `dsh_list_subagents` / `dsh_read_events` (as directed in `monitoring`) until the child completes.',
        inputSchema: objectSchema(
          {
            childSessionId: { type: 'string', description: 'Child session id from dsh_list_subagents.' },
            text: { type: 'string', description: 'Message text.' },
            delivery: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) or steer at the next step.' },
            clientTimeZone: { type: 'string', description: 'IANA time zone of the caller.' },
          },
          ['childSessionId', 'text'],
        ),
        handler: async (args) => await ops.promptSubagent(args),
      },
      {
        name: 'dsh_interrupt_subagent',
        title: 'Interrupt a subagent',
        description:
          'Interrupt the running work of one subagent child; its parked inbox is preserved. When the child still reports activity "running" the result carries `turnSettled: false` and a `monitoring` directive to poll `dsh_list_subagents`.',
        inputSchema: objectSchema({ childSessionId: { type: 'string', description: 'Child session id.' } }, ['childSessionId']),
        handler: async (args) => await ops.interruptSubagent(args),
      },
    )
  }

  const zcodeDefinitions = createZcodeToolDefinitions({ getService: getZcodeService })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const zcodeByName = new Map(zcodeDefinitions.map((definition) => [definition.name, definition]))

  /** Whether the optional zcode tools should be listed right now. */
  const zcodeExposed = () => {
    if (config.exposeZcodeTools === false) return false
    if (config.exposeZcodeTools === true) return true
    return Boolean(getZcodeService())
  }

  /** Every tool the registry can currently route, in listing order. */
  const activeDefinitions = () => (zcodeExposed() ? [...definitions, ...zcodeDefinitions] : definitions)

  const resources = [
    {
      uri: 'dsh://status',
      name: 'Bridge status',
      description: 'Bridge health, per-session interaction modes, suspended interactions, and which DSH services are composed.',
      mimeType: 'application/json',
      read: async () => ops.statusResource(),
    },
    {
      uri: 'dsh://workspaces',
      name: 'Workspaces',
      description: 'Every workspace with its sessions and directory status.',
      mimeType: 'application/json',
      read: async () => await ops.workspacesResource(),
    },
  ]

  return {
    /** Recomputed on every tools/list so a late service load is visible. */
    get tools() {
      return activeDefinitions().map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema }))
    },
    resources: resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
    resourceTemplates: [
      {
        uriTemplate: 'dsh://sessions/{sessionId}/summary',
        name: 'Session summary',
        description: 'State, projections, workspace, and pending interactions of one session.',
        mimeType: 'application/json',
      },
    ],

    /**
     * Run one tool.
     *
     * @param {string} name - tool name.
     * @param {object} args - caller arguments.
     * @returns {Promise<object>} plain JSON result.
     */
    async callTool(name, args) {
      // A stale client may still call a zcode tool after the plugin unloaded;
      // route it to the handler so it gets SERVICE_UNAVAILABLE, not UNKNOWN_TOOL.
      const definition = byName.get(name) ?? (config.exposeZcodeTools === false ? undefined : zcodeByName.get(name))
      if (definition === undefined) {
        throw Object.assign(new Error(`unknown tool ${JSON.stringify(name)}`), { code: 'UNKNOWN_TOOL' })
      }
      const validated = validate(definition.inputSchema, args ?? {})
      logger.info?.('mcp-bridge: tool %s', name)
      return await definition.handler(validated)
    },

    /**
     * Read one resource by URI.
     *
     * @param {string} uri - resource URI.
     * @returns {Promise<{uri: string, mimeType: string, value: unknown}>} the resource content.
     */
    async readResource(uri) {
      const direct = resources.find((resource) => resource.uri === uri)
      if (direct !== undefined) return { uri, mimeType: direct.mimeType, value: await direct.read() }
      const match = /^dsh:\/\/sessions\/([^/]+)\/summary$/.exec(uri)
      if (match !== null) {
        return { uri, mimeType: 'application/json', value: await ops.sessionSummaryResource(decodeURIComponent(match[1])) }
      }
      throw Object.assign(new Error(`unknown resource ${JSON.stringify(uri)}`), { code: 'UNKNOWN_RESOURCE' })
    },
  }
}

/**
 * Minimal JSON-Schema validation: required keys, primitive types, enums, and
 * unknown-key rejection. Deliberately small — the tool schemas above are
 * hand-written and this is the last line of defence before the host services.
 *
 * @param {object} schema - the tool's inputSchema.
 * @param {object} args - caller arguments.
 * @returns {object} the arguments, unchanged, once they validate.
 */
export function validate(schema, args) {
  if (schema?.type !== 'object') return args
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw Object.assign(new Error('arguments must be an object'), { code: 'BAD_REQUEST' })
  }
  const properties = schema.properties ?? {}
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) {
      throw Object.assign(new Error(`missing required argument ${JSON.stringify(key)}`), { code: 'BAD_REQUEST' })
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    const property = properties[key]
    if (property === undefined) {
      if (schema.additionalProperties === false) {
        throw Object.assign(new Error(`unknown argument ${JSON.stringify(key)}`), { code: 'BAD_REQUEST' })
      }
      continue
    }
    checkValue(key, property, value)
  }
  return args
}

function checkValue(path, schema, value) {
  // `null` is a JSON value, not “omitted”. Accepting it here would let a
  // caller bypass every primitive/enum check (and, for example, turn an
  // explicit delete confirmation into a falsy value the handler never sees).
  if (value === null) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (types.includes('null')) return
    throw Object.assign(new Error(`${path} must not be null`), { code: 'BAD_REQUEST' })
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  const nonNullTypes = types.filter((type) => type !== 'null')
  if (Array.isArray(schema.type)) {
    // The hand-written catalog currently uses single types, but preserve JSON
    // Schema's common nullable form so explicit `['string', 'null']` does not
    // accidentally disable validation for non-null values.
    if (nonNullTypes.length !== 1) throw Object.assign(new Error(`${path} has an unsupported union schema`), { code: 'BAD_REQUEST' })
    schema = { ...schema, type: nonNullTypes[0] }
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') throw Object.assign(new Error(`${path} must be a string`), { code: 'BAD_REQUEST' })
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        throw Object.assign(new Error(`${path} must be one of ${schema.enum.join(', ')}`), { code: 'BAD_REQUEST' })
      }
      return
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw Object.assign(new Error(`${path} must be a number`), { code: 'BAD_REQUEST' })
      return
    case 'boolean':
      if (typeof value !== 'boolean') throw Object.assign(new Error(`${path} must be a boolean`), { code: 'BAD_REQUEST' })
      return
    case 'array':
      if (!Array.isArray(value)) throw Object.assign(new Error(`${path} must be an array`), { code: 'BAD_REQUEST' })
      if (schema.items !== undefined) value.forEach((item, index) => checkValue(`${path}[${index}]`, schema.items, item))
      return
    case 'object':
      validate(schema, value)
      return
    case 'null':
      throw Object.assign(new Error(`${path} must be null`), { code: 'BAD_REQUEST' })
    default:
      return
  }
}
// Live E2E schema marker: null validation enabled.
