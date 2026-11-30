import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createOps, OpsError, summarizeEvent } from '../src/dsh-ops.js'
import { createInteractionGate } from '../src/interaction-gate.js'
import { createMockContext, mockAgent, quietLogger, tick } from './helpers.js'

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-ops-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

/** The host throws `TypeError` when a required signal is missing; mirror it. */
function requireSignal(signal, method) {
  if (!(signal instanceof AbortSignal)) throw new TypeError(`${method}: expected an AbortSignal`)
}

function sessionEvent(seq, type, data) {
  return { type: 'event', event: { type, seq, time: 1000 + seq, data } }
}

function assistantEvent(seq, text) {
  return sessionEvent(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
}

function createHost(overrides = {}) {
  const calls = []
  const controller = {
    calls,
    list: async (request, signal) => {
      requireSignal(signal, 'list')
      calls.push(['list', request])
      return {
        items: [
          { sessionId: 'a', updatedAt: 30, running: false, blank: false, agentAvailable: true, cwd: '/w' },
          { sessionId: 'b', updatedAt: 20, running: true, blank: false, agentAvailable: true, parentSessionId: 'a', origin: 'subagent' },
        ],
      }
    },
    search: async (request, signal) => {
      requireSignal(signal, 'search')
      calls.push(['search', request])
      return { items: [{ sessionId: 'a', snippet: 'needle' }], hasMore: false }
    },
    state: async (request, signal) => {
      requireSignal(signal, 'state')
      calls.push(['state', request])
      return { cursor: 10, active: false, running: false, queue: [], pendingInput: [] }
    },
    projections: async (request, signal) => {
      requireSignal(signal, 'projections')
      calls.push(['projections', request])
      return { kind: 'sequenced', asOfSeq: 10, values: { plan: { active: true, pending: false }, permissions: { currentValue: 'workspace-write' } } }
    },
    events: async (request, signal) => {
      requireSignal(signal, 'events')
      calls.push(['events', request])
      return {
        cursor: 12,
        hasMore: false,
        records: [sessionEvent(9, 'user/message', { role: 'user', content: [{ type: 'text', text: 'old' }] }), assistantEvent(11, 'fresh answer'), assistantEvent(12, 'more')],
      }
    },
    prompt: async (request, signal) => {
      requireSignal(signal, 'prompt')
      calls.push(['prompt', request])
      return { accepted: true }
    },
    wait: async (request, signal) => {
      requireSignal(signal, 'wait')
      calls.push(['wait', request])
      return { reason: 'idle', state: { cursor: 12, active: false, running: false, queue: [], pendingInput: [] }, output: { records: [assistantEvent(11, 'fresh answer'), assistantEvent(12, 'more')], truncated: false } }
    },
    create: async (request) => {
      calls.push(['create', request])
      return { sessionId: 'new-session', agentPreset: request.agentPreset }
    },
    rename: async (request) => {
      calls.push(['rename', request])
      return { title: request.title, seq: 3 }
    },
    fork: async (request) => {
      calls.push(['fork', request])
      return { sessionId: 'forked' }
    },
    selectModel: async (request) => {
      calls.push(['selectModel', request])
      return { selected: { provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort } }
    },
    modelCatalog: async () => ({ default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] }),
    updateQueue: async (request) => {
      calls.push(['updateQueue', request])
      return { accepted: true }
    },
    cancel: (request) => {
      calls.push(['cancel', request])
      return { accepted: true }
    },
    resolveAgent: async (sessionId) => {
      calls.push(['resolveAgent', sessionId])
      return { agent: mockAgent(sessionId) }
    },
    ...overrides,
  }
  return controller
}

function build({ services = {}, overrides = {}, config = {}, lifecycle } = {}) {
  const logger = quietLogger()
  const host = createHost(overrides)
  const commands = {
    calls: [],
    list: () => [{ name: 'compact', description: 'Compact the conversation' }, { name: 'plan', description: 'Enter or leave plan mode', input: { hint: '[off|message]' } }],
    execute: async (agent, line, attachments, signal) => {
      requireSignal(signal, 'commands.execute')
      commands.calls.push([agent.id, line, attachments])
      if (line.startsWith('/unknown')) return undefined
      if (line.startsWith('/permission nope')) return { commandId: 'c', result: Object.freeze({ kind: 'error', text: 'unknown preset "nope"' }) }
      return { commandId: 'c', result: Object.freeze({ kind: 'success', text: `${line} ok` }) }
    },
  }
  const jobs = {
    rows: [{ id: 'job-1', state: 'running' }],
    list: (caller) => jobs.rows.filter(() => true),
    read: (id, caller) => ({ view: { id }, output: 'hello' }),
    readAt: (id, from, caller) => ({ view: { id }, output: `from ${from}`, from }),
    kill: (id, caller, reason) => 'requested',
  }
  const workspaceRegistry = {
    list: () => [
      {
        id: 'ws-1',
        path: '/work',
        title: 'Work',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        sessionIds: ['a', 'b'],
        status: async () => 'ok',
      },
    ],
    archiveSession: async (sessionId, options) => {
      workspaceRegistry.calls.push(['archive', sessionId, options])
    },
    unarchiveSession: async (sessionId) => workspaceRegistry.calls.push(['unarchive', sessionId]),
    pinSession: async (sessionId) => workspaceRegistry.calls.push(['pin', sessionId]),
    unpinSession: async (sessionId) => workspaceRegistry.calls.push(['unpin', sessionId]),
    calls: [],
  }
  const workingDirectory = { set: async (agent, path) => path }
  const permissionPresets = { catalog: () => ({ options: [{ value: 'read-only', name: 'Read only' }], defaultOptions: [], defaultPreset: 'read-only' }), current: () => 'read-only' }
  const agents = {
    live: new Map(),
    get(id) {
      return agents.live.get(id)
    },
    list() {
      return [...agents.live.values()]
    },
  }
  const userQuestions = {
    // The host keys a continued question by its tool call id, but validates the answer
    // batch against each question's OWN id — these deliberately differ.
    continued: (agent) =>
      userQuestions.rows.filter((row) => row.agentId === agent.id) ?? [],
    rows: [{ agentId: 'a', callId: 'call-9', state: 'continued', questions: [{ id: 'q', question: 'Which?', options: [{ label: 'A' }] }] }],
    answer: (agent, callId, answer) => {
      userQuestions.answered = { agent: agent.id, callId, answer }
      return true
    },
  }
  const subagents = {
    listDescendants: async (sessionId, signal) => {
      requireSignal(signal, 'listDescendants')
      return [{ id: 'child-1', kind: 'child', parentId: sessionId, depth: 1, mode: 'continuable', name: 'checker', activity: 'inactive', hasChildren: false }]
    },
    prompt: async (request, signal) => {
      requireSignal(signal, 'subagents.prompt')
      subagents.lastPrompt = request
      return { messageId: 'msg-1' }
    },
    interruptByUser: (childSessionId) => ({ accepted: true }),
  }
  const ctx = createMockContext({
    services: {
      sessionController: host,
      commands,
      jobs,
      workspaceRegistry,
      workspaceController: { create: async (request) => ({ workspace: { id: 'ws-1' } }) },
      workingDirectory,
      permissionPresets,
      agents,
      userQuestions,
      subagents,
      ...services,
    },
    logger,
  })
  const cfg = normalizeConfig({ maxWaitMs: 30_000, defaultWaitMs: 5000, ...config }).config
  const gate = createInteractionGate({ ctx, config: cfg, logger, statePath: join(root, `state-${Math.random().toString(16).slice(2)}.json`) })
  const life = new AbortController()
  const ops = createOps({ ctx, config: cfg, gate, logger, life, lifecycle })
  return { ops, ctx, gate, cfg, logger, life, host, commands, jobs, workspaceRegistry, agents, userQuestions, subagents }
}

test('every signal-taking host call receives a real AbortSignal', async () => {
  const { ops } = build()
  await ops.listSessions({})
  await ops.getSession({ sessionId: 'a' })
  await ops.readEvents({ sessionId: 'a' })
  await ops.sendMessage({ sessionId: 'a', text: 'hi' })
  await ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })
  // The mocks throw if any signal is missing, so reaching here is the assertion.
  assert.ok(true)
})

test('listSessions hides subagent children by default and maps workspaces', async () => {
  const { ops, host } = build()
  const listed = await ops.listSessions({})
  assert.deepEqual(listed.sessions.map((row) => row.sessionId), ['a'])
  assert.equal(listed.sessions[0].workspaceId, 'ws-1')
  assert.equal(listed.sessions[0].workspaceTitle, 'Work')

  const withChildren = await ops.listSessions({ includeSubagents: true })
  assert.deepEqual(withChildren.sessions.map((row) => row.sessionId), ['a', 'b'])

  const filtered = await ops.listSessions({ query: 'needle' })
  assert.deepEqual(filtered.sessions.map((row) => row.sessionId), ['a'])
  assert.ok(host.calls.some(([name]) => name === 'search'))
})

test('listSessions keeps projections opt-in and bounded', async () => {
  const huge = 'y'.repeat(200_000)
  const { ops } = build({
    overrides: {
      list: async () => ({
        items: [
          {
            sessionId: 'a',
            updatedAt: 30,
            running: false,
            blank: false,
            agentAvailable: true,
            // The host may attach projections to the summary; listSessions must
            // not forward them while includeProjections is false.
            projections: { values: { contextHeaders: { huge }, title: 'Leaky title' } },
          },
          { sessionId: 'b', updatedAt: 20, running: true, blank: false, agentAvailable: true, parentSessionId: 'a', origin: 'subagent' },
        ],
      }),
      projections: async (request, signal) => {
        requireSignal(signal, 'projections')
        return {
          kind: 'sequenced',
          values: {
            contextHeaders: { huge },
            turnOutline: Array.from({ length: 20 }, (_, i) => ({ step: i })),
            contextTimeline: Array.from({ length: 20 }, (_, i) => ({ seq: i })),
            contextActivity: { steps: 20 },
            title: 'Summary',
            plan: { active: false },
            permissions: { currentValue: 'read-only' },
          },
        }
      },
    },
  })

  const plain = await ops.listSessions({})
  assert.equal('projections' in plain.sessions[0], false, 'default list must not forward host projections')
  assert.ok(Buffer.byteLength(JSON.stringify(plain)) < 2_000, 'default list stays small')

  const withProjections = await ops.listSessions({ includeProjections: true })
  const row = withProjections.sessions[0]
  assert.equal(row.projections.title, 'Summary')
  assert.equal(row.projections.contextHeaders, undefined)
  assert.equal(row.projections.turnOutline, undefined)
  assert.deepEqual(row.projectionsOmitted.sort(), ['contextActivity', 'contextHeaders', 'contextTimeline', 'turnOutline'])
  assert.ok(Buffer.byteLength(JSON.stringify(withProjections)) < 10_000, 'projection list rows stay bounded')
})

test('getSession trims conversation-sized projections unless fullProjections is set', async () => {
  const huge = 'x'.repeat(400_000)
  const raw = {
    contextHeaders: { blob: huge },
    turnOutline: Array.from({ length: 30 }, (_, i) => ({ step: i })),
    contextTimeline: Array.from({ length: 30 }, (_, i) => ({ seq: i })),
    contextActivity: { steps: 30 },
    title: 'Long session',
    goal: 'Ship 1.0.1',
    plan: { active: true },
    permissions: { currentValue: 'workspace-write' },
    todos: Array.from({ length: 80 }, (_, i) => ({ text: `todo ${i}` })),
    modelSelection: { provider: 'p', model: 'm' },
    tokenUsage: { input: 10, output: 20 },
    contextPressure: 0.42,
    sessionStats: { turns: 12 },
  }
  const { ops } = build({
    overrides: {
      projections: async (request, signal) => {
        requireSignal(signal, 'projections')
        return { kind: 'sequenced', asOfSeq: 99, values: raw }
      },
    },
  })

  const detail = await ops.getSession({ sessionId: 'a' })
  for (const heavy of ['contextHeaders', 'turnOutline', 'contextTimeline', 'contextActivity']) {
    assert.equal(detail.projections[heavy], undefined, `${heavy} must be stripped by default`)
  }
  assert.equal(detail.projections.title, 'Long session')
  assert.equal(detail.projections.goal, 'Ship 1.0.1')
  assert.deepEqual(detail.projections.plan, { active: true })
  assert.equal(detail.projections.permissions.currentValue, 'workspace-write')
  assert.equal(detail.projections.todos.length, 50, 'todos are capped')
  assert.equal(detail.projectionsBytes < 16_384 + 2_048, true)
  assert.deepEqual(detail.projectionsOmitted.sort(), ['contextActivity', 'contextHeaders', 'contextTimeline', 'turnOutline'])
  assert.ok(Buffer.byteLength(JSON.stringify(detail)) < 20_000, `default getSession stays small, got ${Buffer.byteLength(JSON.stringify(detail))}`)

  const full = await ops.getSession({ sessionId: 'a', fullProjections: true })
  assert.equal(full.projections.contextHeaders.blob.length, 400_000)
  assert.equal(full.projectionsFull, true)
  assert.equal(full.projectionsOmitted, undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 400_000)
})

test('configureSession returns a bounded projection and can be asked for the full one', async () => {
  const huge = 'z'.repeat(120_000)
  const raw = { contextHeaders: { huge }, title: 'T', plan: { active: true }, permissions: { currentValue: 'read-only' } }
  const { ops } = build({
    overrides: {
      projections: async (request, signal) => {
        requireSignal(signal, 'projections')
        return { kind: 'sequenced', values: raw }
      },
    },
  })
  const applied = await ops.configureSession({ sessionId: 'a', planMode: true })
  assert.equal(applied.projections.title, 'T')
  assert.equal(applied.projections.contextHeaders, undefined)
  assert.deepEqual(applied.projectionsOmitted, ['contextHeaders'])
  const full = await ops.configureSession({ sessionId: 'a', planMode: true, fullProjections: true })
  assert.equal(full.projections.contextHeaders.huge.length, 120_000)
})

test('sendMessage samples the cursor first and reports it back', async () => {
  const { ops, host } = build()
  const result = await ops.sendMessage({ sessionId: 'a', text: 'do it' })
  assert.equal(result.accepted, true)
  assert.equal(result.cursorBefore, 10)
  assert.match(result.requestId, /^[0-9a-f-]{36}$/)
  const promptCall = host.calls.find(([name]) => name === 'prompt')
  assert.deepEqual(promptCall[1].content, [{ type: 'text', text: 'do it' }])
  assert.equal(promptCall[1].sessionId, 'a')
  assert.equal(promptCall[1].mode, 'queue')
})

test('sendMessage forwards images as image parts and rejects an empty message', async () => {
  const { ops, host } = build()
  await ops.sendMessage({ sessionId: 'a', text: 'look', images: [{ mediaType: 'image/png', data: 'AAAA', name: 'x.png' }] })
  const promptCall = host.calls.find(([name]) => name === 'prompt')
  assert.deepEqual(promptCall[1].content, [
    { type: 'text', text: 'look' },
    { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'x.png' },
  ])
  await assert.rejects(ops.sendMessage({ sessionId: 'a', text: '   ' }), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    return true
  })
  await assert.rejects(ops.sendMessage({ sessionId: 'a', text: 'x', images: [{ data: 'AAAA', mediaType: 'image/tiff' }] }), /unsupported image mediaType/)
})

test('sendMessage with wait returns only output newer than the sampled cursor', async () => {
  const { ops, host } = build()
  const result = await ops.sendMessage({ sessionId: 'a', text: 'go', wait: true, timeoutMs: 5000 })
  assert.equal(result.reason, 'idle')
  assert.deepEqual(result.assistantOutput.map((event) => event.seq), [11, 12])
  const waitCall = host.calls.find(([name]) => name === 'wait')
  assert.equal(waitCall[1].afterSeq, 10, 'wait must be anchored on the pre-prompt cursor')
})

test('sendMessage wait short-circuits to input-required when this bridge is asked', async () => {
  const { ops, ctx, gate, agents } = build()
  const agent = mockAgent('a')
  agents.live.set('a', agent)
  gate.setMode('a', 'mcp')

  const suspended = ctx.runWaterfall('approval/request', { agent, toolName: 'bash', reason: 'needs permission' })
  await tick()

  const result = await ops.sendMessage({ sessionId: 'a', text: 'go', wait: true, timeoutMs: 20000 })
  assert.equal(result.reason, 'input-required')
  assert.equal(result.pendingInteractions.length, 1)
  assert.equal(result.pendingInteractions[0].toolName, 'bash')

  gate.respond(result.pendingInteractions[0].id, { outcome: 'allowed-once' })
  assert.equal(await suspended, 'allowed-once')
})

test('configureSession routes plan and permission through slash commands', async () => {
  const { ops, commands } = build()
  const applied = await ops.configureSession({ sessionId: 'a', planMode: true, permissionPreset: 'read-only' })
  assert.deepEqual(commands.calls.map(([, line]) => line), ['/permission read-only', '/plan'])
  assert.deepEqual(applied.applied.planMode, { commandId: 'c', kind: 'success', text: '/plan ok' })
  assert.equal(applied.projections.plan.active, true)

  await ops.configureSession({ sessionId: 'a', planMode: false })
  assert.equal(commands.calls.at(-1)[1], '/plan off')
  assert.deepEqual(commands.calls.at(-1)[2], [], 'commands.execute takes the empty attachment list')

  await assert.rejects(ops.configureSession({ sessionId: 'a', permissionPreset: 'nope' }), (error) => {
    assert.equal(error.code, 'BAD_PERMISSION_PRESET')
    return true
  })
})

test('configureSession selects a model with the reasoning effort', async () => {
  const { ops, host } = build()
  await ops.configureSession({ sessionId: 'a', model: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' } })
  const call = host.calls.find(([name]) => name === 'selectModel')
  assert.deepEqual(call[1], { sessionId: 'a', provider: 'deepseek', model: 'v4', reasoningEffort: 'high' })
})

test('createSession rejects workspaceId plus cwd and applies the title', async () => {
  const { ops, gate } = build()
  await assert.rejects(ops.createSession({ workspaceId: 'w', cwd: '/x' }), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    return true
  })
  const created = await ops.createSession({ workspaceId: 'ws-1', title: 'Fresh', interactionMode: 'mcp' })
  assert.equal(created.sessionId, 'new-session')
  assert.equal(created.applied.title, 'Fresh')
  assert.equal(created.applied.interactionMode, 'mcp')
  assert.equal(gate.modeOf('new-session'), 'mcp', 'the binding is keyed by the session id, never by a promise')
})

test('runCommand reports the command result and refuses unknown commands', async () => {
  const { ops } = build()
  const result = await ops.runCommand({ sessionId: 'a', line: '/compact' })
  assert.equal(result.kind, 'success')
  assert.equal(result.text, '/compact ok', 'the command verdict lives in execution.result, not on the execution')
  assert.equal(result.commandId, 'c')
  await assert.rejects(ops.runCommand({ sessionId: 'a', line: '/unknown' }), (error) => {
    assert.equal(error.code, 'COMMAND_UNAVAILABLE')
    return true
  })
})

test('listCommands and listCapabilities read the per-agent command layer', async () => {
  const { ops } = build()
  const commands = await ops.listCommands({ sessionId: 'a' })
  assert.deepEqual(commands.commands.map((command) => command.name), ['compact', 'plan'])
  const capabilities = await ops.listCapabilities({ sessionId: 'a' })
  assert.equal(capabilities.models.default.provider, 'p')
  assert.equal(capabilities.currentPermissionPreset, 'read-only')
  assert.equal(capabilities.commands.commands.length, 2)
})

test('listPendingInteractions aggregates the three sources and keeps sessions apart', async () => {
  // Real `PendingRemoteEventInfo` shape: `{ event, agentId }`. There is no `sessionId` field,
  // and a mock that invented one hid a filter that matched every session at once.
  const { ops, ctx, gate, agents } = build({
    services: {
      typertGateway: {
        getPendingRemoteEvents: () => [
          { event: 'approval/request', agentId: 'a' },
          { event: 'user-questions/request', agentId: 'b' },
        ],
        hasLiveClient: () => true,
      },
    },
  })
  agents.live.set('a', mockAgent('a'))
  agents.live.set('b', mockAgent('b'))
  gate.setMode('a', 'mcp')
  const suspended = ctx.runWaterfall('user-questions/request', { agent: mockAgent('a'), questions: [{ id: 'q1', question: 'ok?' }] })
  await tick()

  const mine = await ops.listPendingInteractions({ sessionId: 'a' })
  assert.equal(mine.bridge.length, 1)
  assert.equal(mine.continued.length, 1)
  assert.equal(mine.continued[0].callId, 'call-9')
  assert.deepEqual(
    mine.desktop.map((entry) => entry.agentId),
    ['a'],
    "another session's desktop event must not leak in",
  )

  const everything = await ops.listPendingInteractions()
  assert.deepEqual(
    everything.desktop.map((entry) => entry.agentId).sort(),
    ['a', 'b'],
    'without a session filter every forwarded event is reported',
  )

  const detail = await ops.getSession({ sessionId: 'a' })
  assert.deepEqual(detail.desktopPendingEvents.map((entry) => entry.agentId), ['a'])
  assert.equal(detail.desktopPendingEvents[0].event, 'approval/request')

  gate.respond(mine.bridge[0].id, { answers: [{ id: 'q1', selected: [] }] })
  await suspended
})

test('respondInteraction handles both bridge ids and continued questions', async () => {
  const { ops, ctx, gate, agents, userQuestions } = build()
  agents.live.set('a', mockAgent('a'))
  gate.setMode('a', 'mcp')
  const suspended = ctx.runWaterfall('approval/request', { agent: mockAgent('a'), toolName: 'bash' })
  await tick()
  const [interaction] = gate.listPending()
  const settled = await ops.respondInteraction({ interactionId: interaction.id, outcome: 'rejected' })
  assert.equal(settled.settled, 'rejected')
  assert.equal(await suspended, 'rejected')

  const continued = await ops.respondInteraction({ sessionId: 'a', callId: 'call-9', selected: ['A'] })
  assert.equal(continued.accepted, true)
  assert.equal(userQuestions.answered.callId, 'call-9')
  assert.deepEqual(
    userQuestions.answered.answer,
    { answers: [{ id: 'q', selected: ['A'] }] },
    'the shorthand must answer with the question id, not the tool call id',
  )
})

test('respondInteraction needs a live agent for a continued question', async () => {
  const { ops } = build()
  await assert.rejects(ops.respondInteraction({ sessionId: 'cold', callId: 'call-9', selected: ['A'] }), (error) => {
    assert.equal(error.code, 'SESSION_NOT_LIVE')
    return true
  })
})

test('archive actions map to the registry', async () => {
  const { ops, workspaceRegistry } = build()
  assert.deepEqual(await ops.archiveSession({ sessionId: 'a', action: 'archive' }), { sessionId: 'a', action: 'archive', archived: true })
  assert.deepEqual(workspaceRegistry.calls[0], ['archive', 'a', { stopActivity: true }])
  await ops.archiveSession({ sessionId: 'a', action: 'pin' })
  assert.deepEqual(workspaceRegistry.calls[1], ['pin', 'a'])
  await assert.rejects(ops.archiveSession({ sessionId: 'a', action: 'nuke' }), /action must be/)
})

test('jobs and subagents expose their host operations', async () => {
  const { ops, subagents } = build()
  const jobs = await ops.listJobs({ sessionId: 'a' })
  assert.equal(jobs.jobs[0].id, 'job-1')
  const output = await ops.readJobOutput({ jobId: 'job-1', fromOffset: 5 })
  assert.equal(output.output, 'from 5')
  assert.equal((await ops.killJob({ jobId: 'job-1' })).status, 'requested')

  const tree = await ops.listSubagents({ sessionId: 'a' })
  assert.equal(tree.subagents[0].id, 'child-1')
  assert.equal(tree.subagents[0].path, undefined)
  const prompted = await ops.promptSubagent({ childSessionId: 'child-1', text: 'check it' })
  assert.equal(prompted.messageId, 'msg-1')
  assert.equal(subagents.lastPrompt.delivery, 'queue')
  assert.equal((await ops.interruptSubagent({ childSessionId: 'child-1' })).accepted, true)
})

test('missing optional services fail with SERVICE_UNAVAILABLE', async () => {
  const { ops, ctx } = build()
  delete ctx.services.jobs
  await assert.rejects(ops.listJobs({}), (error) => {
    assert.ok(error instanceof OpsError)
    assert.equal(error.code, 'SERVICE_UNAVAILABLE')
    return true
  })
})

test('summarizeEvent keeps the model-visible text and truncates tool payloads', () => {
  const assistant = summarizeEvent({ type: 'assistant/message', seq: 4, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } })
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.text, 'hello')

  const toolCall = summarizeEvent({ type: 'tool/call', seq: 5, time: 1, data: { name: 'bash', callId: 'c1', arguments: 'x'.repeat(5000) } })
  assert.equal(toolCall.tool, 'bash')
  assert.ok(toolCall.arguments.length < 2100)
  assert.match(toolCall.arguments, /more characters/)
})
test('waitSession keeps the MCP takeover for the whole wait', async () => {
  const { ops, ctx, gate, agents, services } = build({
    services: { typertGateway: { hasLiveClient: () => true } },
    overrides: {
      wait: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150))
        return { reason: 'idle', state: { cursor: 12, active: false, running: false, queue: [], pendingInput: [] }, output: { records: [], truncated: false } }
      },
    },
  })
  const agent = mockAgent('a')
  agents.live.set('a', agent)
  gate.setMode('a', 'auto')

  const waiting = ops.waitSession({ sessionId: 'a', timeoutMs: 3000 })
  await tick(30)
  assert.equal(gate.mcpActiveCount('a'), 1, 'a waiting MCP caller owns the session')

  // A second interaction while the caller is waiting must come to it, not to the window.
  const suspended = ctx.runWaterfall('approval/request', { agent, toolName: 'bash' })
  const result = await waiting
  assert.equal(result.reason, 'input-required')
  assert.equal(result.pendingInteractions.length, 1)
  gate.respond(result.pendingInteractions[0].id, { outcome: 'allowed-once' })
  assert.equal(await suspended, 'allowed-once')
  assert.equal(gate.mcpActiveCount('a'), 0, 'the mark is released when the wait ends')

  // With nobody waiting, the window owns the next request again.
  assert.equal(await ctx.runWaterfall('approval/request', { agent, toolName: 'bash' }, async () => 'ui'), 'ui')
  void services
})

test('setInteractionMode binds the root even for a cold subagent child', async () => {
  const { ops, gate, ctx } = build()
  // Mirror the real `SessionLogSnapshot` exactly: the cloned header is `session`, NOT
  // `header`. A mock that says `{ header }` would hide the very bug this test exists for.
  ctx.services.sessionQuery = {
    readSession: async (sessionId) => {
      if (sessionId === 'child') return { session: { id: 'child', origin: 'subagent', parentSession: 'root' }, inheritedEventCount: 0, events: [] }
      if (sessionId === 'root') return { session: { id: 'root' }, inheritedEventCount: 0, events: [] }
      throw new Error('unknown session')
    },
  }
  const bound = await ops.setInteractionMode({ sessionId: 'child', mode: 'mcp' })
  assert.equal(bound.rootSessionId, 'root')
  assert.equal(bound.mode, 'mcp')
  assert.match(bound.note, /root session/)
  assert.equal(gate.modeOf('root'), 'mcp')
  assert.equal(gate.modeOf('child'), 'auto', 'the child id must not carry its own binding')
})

test('a continued question is answered with the question id and refuses the rest', async () => {
  const { ops, agents, userQuestions } = build()
  agents.live.set('a', mockAgent('a'))

  await assert.rejects(ops.respondInteraction({ sessionId: 'a', callId: 'call-9', cancel: true }), (error) => {
    assert.equal(error.code, 'CANNOT_CANCEL_CONTINUED')
    return true
  })
  await assert.rejects(ops.respondInteraction({ sessionId: 'a', callId: 'nope', selected: ['A'] }), (error) => {
    assert.equal(error.code, 'QUESTION_NOT_CONTINUED')
    return true
  })
  await assert.rejects(ops.respondInteraction({ sessionId: 'a', callId: 'call-9', approve: true }), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    assert.match(error.message, /blocking ask/)
    return true
  })

  const answered = await ops.respondInteraction({ sessionId: 'a', callId: 'call-9', selected: ['A'] })
  assert.deepEqual(answered.questionIds, ['q'])
  assert.deepEqual(userQuestions.answered.answer, { answers: [{ id: 'q', selected: ['A'] }] })

  userQuestions.rows[0].questions.push({ id: 'q2', question: 'And?', options: [{ label: 'B' }] })
  await assert.rejects(ops.respondInteraction({ sessionId: 'a', callId: 'call-9', selected: ['A'] }), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    assert.match(error.message, /q, q2/)
    return true
  })
  const batch = await ops.respondInteraction({ sessionId: 'a', callId: 'call-9', answers: [{ id: 'q', selected: ['A'] }, { id: 'q2', selected: ['B'] }] })
  assert.equal(batch.accepted, true)
  assert.equal(batch.turnSettled, false)
  assert.equal(batch.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(batch.monitoring.nextArgs, { sessionId: 'a' })
})

test('sendMessage waits by default, claims MCP ownership, and returns turnSettled: true', async () => {
  let observedMcpActiveDuringWait = 0
  const { ops, host, gate, ctx, agents } = build({
    services: { typertGateway: { hasLiveClient: () => true } },
    overrides: {
      wait: async (request) => {
        host.calls.push(['wait', request])
        observedMcpActiveDuringWait = gate.mcpActiveCount('a')
        return {
          reason: 'idle',
          state: { cursor: 12, active: false, running: false, queue: [], pendingInput: [] },
          output: { records: [assistantEvent(11, 'done')], truncated: false },
        }
      },
    },
  })
  agents.live.set('a', mockAgent('a'))
  gate.setMode('a', 'auto')
  void ctx

  const result = await ops.sendMessage({ sessionId: 'a', text: 'run default wait' })
  assert.equal(result.accepted, true)
  assert.equal(result.reason, 'idle')
  assert.equal(result.turnSettled, true)
  assert.equal(result.monitoring, undefined)
  assert.equal(observedMcpActiveDuringWait, 1, 'default wait must claim MCP ownership during host.wait')
  assert.equal(gate.mcpActiveCount('a'), 0, 'MCP ownership must be released once wait completes')
})

test('sendMessage with explicit wait: false skips wait and emits mandatory monitoring directive', async () => {
  const { ops, host } = build()
  const result = await ops.sendMessage({ sessionId: 'a', text: 'fire async', wait: false })
  assert.equal(result.accepted, true)
  assert.equal(result.waitSkipped, true)
  assert.equal(result.reason, 'queued')
  assert.equal(result.turnSettled, false)
  assert.equal(host.calls.some(([name]) => name === 'wait'), false)
  assert.equal(result.monitoring.required, true)
  assert.equal(result.monitoring.reason, 'queued')
  assert.equal(result.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(result.monitoring.nextArgs, { sessionId: 'a', afterSeq: 10 })
})

test('waitSession emits timeout monitoring when running and resolves settled timeout race to idle', async () => {
  const unsettled = build({
    overrides: {
      wait: async () => ({
        reason: 'timeout',
        state: { cursor: 14, active: true, running: true, queue: [], pendingInput: [] },
        output: { records: [], truncated: false },
      }),
    },
  })
  const timedOut = await unsettled.ops.waitSession({ sessionId: 'a', afterSeq: 10, timeoutMs: 2000 })
  assert.equal(timedOut.reason, 'timeout')
  assert.equal(timedOut.turnSettled, false)
  assert.equal(timedOut.monitoring.required, true)
  assert.equal(timedOut.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(timedOut.monitoring.nextArgs, { sessionId: 'a', afterSeq: 14 })

  const settledAtRace = build({
    overrides: {
      wait: async () => ({
        reason: 'timeout',
        state: { cursor: 15, active: false, running: false, queue: [], pendingInput: [] },
        output: { records: [assistantEvent(15, 'finished just in time')], truncated: false },
      }),
    },
  })
  const resolved = await settledAtRace.ops.waitSession({ sessionId: 'a', afterSeq: 10, timeoutMs: 2000 })
  assert.equal(resolved.reason, 'idle')
  assert.equal(resolved.turnSettled, true)
  assert.equal(resolved.monitoring, undefined)
  assert.deepEqual(resolved.assistantOutput.map((e) => e.seq), [15])
})

test('getSession and bridge respondInteraction include turnSettled and monitoring directives', async () => {
  const { ops, gate, ctx, agents } = build({
    overrides: {
      state: async () => ({ cursor: 22, active: true, running: true, queue: [], pendingInput: [] }),
    },
  })
  const runningSummary = await ops.getSession({ sessionId: 'a' })
  assert.equal(runningSummary.turnSettled, false)
  assert.equal(runningSummary.monitoring.reason, 'running')
  assert.equal(runningSummary.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(runningSummary.monitoring.nextArgs, { sessionId: 'a', afterSeq: 22 })

  agents.live.set('a', mockAgent('a'))
  gate.setMode('a', 'mcp')
  const pendingApproval = ctx.runWaterfall('approval/request', { agent: mockAgent('a'), toolName: 'bash' })
  await tick()

  const pausedSummary = await ops.getSession({ sessionId: 'a' })
  assert.equal(pausedSummary.turnSettled, false)
  assert.equal(pausedSummary.monitoring.reason, 'input-required')
  assert.equal(pausedSummary.monitoring.nextTool, 'dsh_respond_interaction')
  const interactionId = pausedSummary.pendingInteractions[0].id
  assert.deepEqual(pausedSummary.monitoring.nextArgs, { interactionId })

  const waitPaused = await ops.waitSession({ sessionId: 'a', timeoutMs: 2000 })
  assert.equal(waitPaused.reason, 'input-required')
  assert.equal(waitPaused.turnSettled, false)
  assert.equal(waitPaused.monitoring.nextTool, 'dsh_respond_interaction')
  assert.deepEqual(waitPaused.monitoring.nextArgs, { interactionId })

  const reply = await ops.respondInteraction({ interactionId, outcome: 'allowed-once' })
  assert.equal(reply.source, 'bridge')
  assert.equal(reply.sessionId, 'a')
  assert.equal(reply.turnSettled, false)
  assert.equal(reply.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(reply.monitoring.nextArgs, { sessionId: 'a' })
  assert.equal(await pendingApproval, 'allowed-once')
})

test('promptSubagent emits subagent-queued monitoring directive with parent sessionId when known', async () => {
  const { ops } = build({
    services: {
      sessionQuery: {
        readSession: async (id) => (id === 'child-1' ? { session: { id: 'child-1', origin: 'subagent', parentSession: 'a' } } : undefined),
      },
    },
  })
  const res = await ops.promptSubagent({ childSessionId: 'child-1', text: 'check status' })
  assert.equal(res.turnSettled, false)
  assert.equal(res.monitoring.required, true)
  assert.equal(res.monitoring.reason, 'subagent-queued')
  assert.equal(res.monitoring.nextTool, 'dsh_list_subagents')
  assert.deepEqual(res.monitoring.nextArgs, { sessionId: 'a' })
})

test('tools that can resume a turn report settlement and a monitoring directive', async () => {
  // A running session: any action that may resume work must tell the caller to keep watching.
  const runningHost = () => ({
    state: async () => ({ cursor: 33, active: true, running: true, queue: [], pendingInput: [] }),
  })
  const running = build({ overrides: runningHost() })

  const command = await running.ops.runCommand({ sessionId: 'a', line: '/plan keep going' })
  assert.equal(command.turnSettled, false)
  assert.equal(command.monitoring.required, true)
  assert.equal(command.monitoring.reason, 'running')
  assert.equal(command.monitoring.nextTool, 'dsh_wait_session')
  assert.deepEqual(command.monitoring.nextArgs, { sessionId: 'a', afterSeq: 33 })

  const steered = await running.ops.manageQueue({ sessionId: 'a', itemId: 'item-1', action: 'steer' })
  assert.equal(steered.turnSettled, false)
  assert.deepEqual(steered.monitoring.nextArgs, { sessionId: 'a', afterSeq: 33 })

  const cancelled = await running.ops.cancelSession({ sessionId: 'a' })
  assert.equal(cancelled.accepted, true)
  assert.equal(cancelled.turnSettled, false, 'a cancelled turn can still be winding down')

  // An idle session settles immediately; the same calls carry turnSettled: true and no directive.
  const idle = build()
  const idleCommand = await idle.ops.runCommand({ sessionId: 'a', line: '/compact' })
  assert.equal(idleCommand.turnSettled, true)
  assert.equal(idleCommand.monitoring, undefined)
  const idleQueued = await idle.ops.manageQueue({ sessionId: 'a', itemId: 'item-1', action: 'remove' })
  assert.equal(idleQueued.turnSettled, true)
  const idleCancelled = await idle.ops.cancelSession({ sessionId: 'a' })
  assert.equal(idleCancelled.turnSettled, true)
})

test('an interrupted subagent reports monitoring only while it still runs', async () => {
  const running = build({ services: { subagents: {
    listDescendants: async () => [{ id: 'child-1', kind: 'child', parentId: 'a', depth: 1, mode: 'continuable', activity: 'running', hasChildren: false }],
    prompt: async () => ({ messageId: 'm' }),
    interruptByUser: () => ({ accepted: true }),
  } } })
  const interrupted = await running.ops.interruptSubagent({ childSessionId: 'child-1' })
  assert.equal(interrupted.accepted, true)
  assert.equal(interrupted.turnSettled, false)
  assert.equal(interrupted.monitoring.nextTool, 'dsh_list_subagents')
  assert.deepEqual(interrupted.monitoring.nextArgs, { sessionId: 'child-1' })

  const idle = build({ services: { subagents: {
    listDescendants: async () => [{ id: 'child-1', kind: 'child', parentId: 'a', depth: 1, mode: 'continuable', activity: 'inactive', hasChildren: false }],
    prompt: async () => ({ messageId: 'm' }),
    interruptByUser: () => ({ accepted: true }),
  } } })
  const alreadyIdle = await idle.ops.interruptSubagent({ childSessionId: 'child-1' })
  assert.equal(alreadyIdle.turnSettled, true)
  assert.equal(alreadyIdle.monitoring, undefined)
})

test('getSession and waitSession attach a compact activeWorkflowRuns summary', async () => {
  const workflow = {
    version: '0.2.3',
    progress: async ({ sessionId, limit }) => {
      assert.equal(sessionId, 'a')
      assert.equal(limit, 5)
      return {
        runs: [{
          runId: 'dwfrun-1',
          name: 'demo',
          status: 'running',
          phase: 'P1',
          nodeStats: { total: 4, completed: 2, running: 1, failed: 1 },
          spentTokens: 120,
        }],
      }
    },
  }
  const { ops } = build({ services: { zcodeWorkflow: workflow } })
  const detail = await ops.getSession({ sessionId: 'a' })
  assert.equal(detail.activeWorkflowRuns[0].runId, 'dwfrun-1')
  assert.equal(detail.activeWorkflowRuns[0].phase, 'P1')
  assert.ok(Buffer.byteLength(JSON.stringify(detail.activeWorkflowRuns)) < 1024)

  const waited = await ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })
  assert.equal(waited.reason, 'idle')
  assert.equal(waited.activeWorkflowRuns[0].nodeStats.running, 1)

  const status = await ops.statusResource()
  assert.equal(status.services.zcodeWorkflow, true)
  assert.equal(status.zcode.available, true)
  assert.equal(status.zcode.version, '0.2.3')
})

test('a failing or absent workflow service never breaks a session read', async () => {
  const broken = { progress: async () => { throw new Error('service unloaded') } }
  const { ops } = build({ services: { zcodeWorkflow: broken } })
  const detail = await ops.getSession({ sessionId: 'a' })
  assert.equal(detail.activeWorkflowRuns, undefined)
  const status = await ops.statusResource()
  assert.equal(status.services.zcodeWorkflow, true)
})

test('readEvents falls back to persistence for a ZCode actor outside the subagent catalog', async () => {
  const raw = [
    { seq: 0, time: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'ping' }] } },
    { seq: 1, time: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'workflow-ok' }] }, usage: { totalTokens: 42 } } },
    { seq: 2, time: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const closed = []
  const sessionController = {
    events: async () => { throw Object.assign(new Error('subagent descriptor is corrupt'), { code: 'subagent/catalog-diagnostic' }) },
  }
  const sessionPersistence = {
    async open(id, access) {
      assert.equal(id, 'sess_dwf-actor')
      assert.equal(access, 'read')
      return {
        header: { id, origin: 'subagent', parentSession: 'session-root' },
        read: async () => ({ events: raw }),
        close: async () => { closed.push(id) },
      }
    },
  }
  const { ops } = build({ services: { sessionController, sessionPersistence } })
  const page = await ops.readEvents({ sessionId: 'session-root', subagentChildSessionId: 'sess_dwf-actor', maxMessages: 10 })
  assert.equal(page.source, 'persistence')
  assert.equal(page.events.length, 3)
  assert.equal(page.events[1].text, 'workflow-ok')
  assert.deepEqual(page.events[1].usage, { totalTokens: 42 })
  assert.equal(page.hasMore, false)
  assert.deepEqual(closed, ['sess_dwf-actor'])
})

test('the persistence fallback refuses an actor that belongs to another parent', async () => {
  const sessionController = {
    events: async () => { throw Object.assign(new Error('subagent descriptor is corrupt'), { code: 'subagent/catalog-diagnostic' }) },
  }
  const sessionPersistence = {
    async open(id) {
      return { header: { id, origin: 'subagent', parentSession: 'session-other' }, read: async () => ({ events: [] }), close: async () => {} }
    },
  }
  const { ops } = build({ services: { sessionController, sessionPersistence } })
  await assert.rejects(
    ops.readEvents({ sessionId: 'session-root', subagentChildSessionId: 'sess_dwf-actor' }),
    (error) => error.code === 'UNAUTHORIZED_SUBAGENT',
  )
})

function fakeLifecycle(overrides = {}) {
  const calls = { touch: [], track: [], register: [], forget: [], archive: [] }
  return {
    calls,
    lookupReuse: async () => undefined,
    isArchived: () => false,
    touch: (sessionId) => { calls.touch.push(sessionId) },
    track: (sessionId, value) => { calls.track.push([sessionId, value]) },
    registerReuse: (key, sessionId) => { calls.register.push([key, sessionId]) },
    forget: (sessionId) => { calls.forget.push(sessionId) },
    archiveIfSafe: async (sessionId) => { calls.archive.push(sessionId); return { archived: true, reason: 'test' } },
    cleanupSessions: async (args) => ({ delegated: args }),
    ...overrides,
  }
}

test('createSession reuses a live binding and applies requested settings', async () => {
  const lifecycle = fakeLifecycle({ lookupReuse: async () => ({ sessionId: 'old', existence: 'exists' }) })
  const { ops, host } = build({ lifecycle })
  const created = await ops.createSession({
    reuseKey: 'job',
    model: { provider: 'p', model: 'm2' },
    interactionMode: 'mcp',
  })
  assert.equal(created.reused, true)
  assert.equal(created.sessionId, 'old')
  assert.equal(created.reuseKey, 'job')
  assert.equal(host.calls.some(([name]) => name === 'create'), false)
  assert.deepEqual(lifecycle.calls.register, [['job', 'old']])
  assert.ok(lifecycle.calls.touch.includes('old'))
})

test('createSession drops a stale binding and creates a fresh session', async () => {
  const lifecycle = fakeLifecycle({ lookupReuse: async () => undefined })
  const { ops, host } = build({ lifecycle })
  const created = await ops.createSession({ reuseKey: 'job' })
  assert.equal(created.reused, false)
  assert.equal(created.sessionId, 'new-session')
  assert.equal(host.calls.some(([name]) => name === 'create'), true)
  assert.deepEqual(lifecycle.calls.register, [['job', 'new-session']])
})

test('resetOnReuse archives the prior idle session and reports it', async () => {
  const lifecycle = fakeLifecycle({ lookupReuse: async () => ({ sessionId: 'old', existence: 'exists' }) })
  const { ops } = build({ lifecycle })
  const created = await ops.createSession({ reuseKey: 'job', resetOnReuse: true })
  assert.equal(created.reused, false)
  assert.equal(created.resetPreviousSessionId, 'old')
  assert.deepEqual(lifecycle.calls.archive, ['old'])
})

test('resetOnReuse refuses to discard a live/running/pinned previous session', async () => {
  const lifecycle = fakeLifecycle({
    lookupReuse: async () => ({ sessionId: 'busy', existence: 'exists' }),
    archiveIfSafe: async () => ({ archived: false, reason: 'live' }),
  })
  const { ops, host } = build({ lifecycle })
  await assert.rejects(
    ops.createSession({ reuseKey: 'job', resetOnReuse: true }),
    (error) => error.code === 'SESSION_BUSY',
  )
  assert.equal(host.calls.some(([name]) => name === 'create'), false)
})

test('ephemeral and idleArchiveMs track the created session', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle })
  const created = await ops.createSession({ ephemeral: true })
  assert.equal(created.ephemeral, true)
  assert.equal(lifecycle.calls.track[0][0], 'new-session')
  assert.equal(lifecycle.calls.track[0][1].ephemeral, true)
  const byIdle = await ops.createSession({ idleArchiveMs: 1234 })
  assert.equal(byIdle.ephemeral, true)
  assert.equal(lifecycle.calls.track[1][1].idleArchiveMs, 1234)
})

test('send/wait/configure/fork touch lifecycle activity', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle })
  await ops.sendMessage({ sessionId: 'a', text: 'hi', wait: false })
  await ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })
  await ops.configureSession({ sessionId: 'a' })
  await ops.forkSession({ sessionId: 'a' })
  assert.ok(lifecycle.calls.touch.includes('a'))
  assert.ok(lifecycle.calls.touch.includes('forked'))
})

test('statusResource exposes lifecycle summary and cleanup delegates', async () => {
  const lifecycle = fakeLifecycle({ status: () => ({ tracked: 3, ephemeral: 1 }), cleanupSessions: async (args) => ({ delegated: args }) })
  const { ops } = build({ lifecycle })
  const status = await ops.statusResource()
  assert.deepEqual(status.lifecycle, { tracked: 3, ephemeral: 1 })
  const result = await ops.cleanupSessions({ dryRun: true })
  assert.deepEqual(result, { delegated: { dryRun: true } })
})

// ---------------------------------------------------------------- hygiene 1.3.0

test('createSession with no reuseKey and no ephemeral defaults to ephemeral and explains it', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle })
  const created = await ops.createSession({})
  assert.equal(created.ephemeral, true)
  assert.equal(created.ephemeralDefaulted, true)
  assert.equal(created.idleArchiveMs, 900_000)
  assert.match(created.hygieneHint, /automatically marked ephemeral/)
  assert.match(created.hygieneHint, /dsh_archive_session/)
  assert.equal(lifecycle.calls.track.length, 1)
  assert.equal(lifecycle.calls.track[0][0], 'new-session')
  assert.equal(lifecycle.calls.track[0][1].ephemeral, true)
  assert.equal(lifecycle.calls.track[0][1].idleArchiveMs, 900_000)
  assert.equal(lifecycle.calls.track[0][1].reuseKey, undefined)
})

test('createSession({ ephemeral: false }) opts out of the default fallback', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle })
  const created = await ops.createSession({ ephemeral: false })
  assert.equal(created.ephemeral, undefined)
  assert.equal(created.ephemeralDefaulted, undefined)
  assert.equal(created.hygieneHint, undefined)
  assert.deepEqual(lifecycle.calls.track, [])
})

test('createSession({ reuseKey }) never triggers the default ephemeral fallback', async () => {
  const freshLifecycle = fakeLifecycle({ lookupReuse: async () => undefined })
  const fresh = await build({ lifecycle: freshLifecycle }).ops.createSession({ reuseKey: 'k' })
  assert.equal(fresh.reused, false)
  assert.equal(fresh.ephemeral, undefined)
  assert.equal(fresh.ephemeralDefaulted, undefined)
  assert.equal(fresh.hygieneHint, undefined)
  assert.deepEqual(freshLifecycle.calls.track, [])

  const reusedLifecycle = fakeLifecycle({ lookupReuse: async () => ({ sessionId: 'old', existence: 'exists' }) })
  const reused = await build({ lifecycle: reusedLifecycle }).ops.createSession({ reuseKey: 'k' })
  assert.equal(reused.reused, true)
  assert.equal(reused.ephemeral, undefined)
  assert.equal(reused.ephemeralDefaulted, undefined)
  assert.equal(reused.hygieneHint, undefined)
  assert.deepEqual(reusedLifecycle.calls.track, [])
})

test('config.defaultEphemeral false disables the createSession fallback', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle, config: { defaultEphemeral: false } })
  const created = await ops.createSession({})
  assert.equal(created.ephemeral, undefined)
  assert.equal(created.ephemeralDefaulted, undefined)
  assert.equal(created.hygieneHint, undefined)
  assert.deepEqual(lifecycle.calls.track, [])
})

test('createSession rejects a non-boolean ephemeral instead of coercing it', async () => {
  const { ops } = build()
  for (const ephemeral of ['true', 1, null]) {
    await assert.rejects(ops.createSession({ ephemeral }), (error) => {
      assert.equal(error.code, 'BAD_REQUEST')
      assert.match(error.message, /ephemeral must be a boolean/)
      return true
    })
  }
})

test('ephemeral false with idleArchiveMs tracks idle archiving but not ephemeral', async () => {
  const lifecycle = fakeLifecycle()
  const { ops } = build({ lifecycle })
  const created = await ops.createSession({ ephemeral: false, idleArchiveMs: 1234 })
  assert.equal(created.ephemeral, false)
  assert.equal(created.idleArchiveMs, 1234)
  assert.equal(lifecycle.calls.track[0][1].ephemeral, false)
  assert.equal(lifecycle.calls.track[0][1].idleArchiveMs, 1234)
})

test('sendMessage and waitSession remind the caller to archive a settled ephemeral session', async () => {
  const lifecycle = fakeLifecycle({ isTrackedEphemeral: () => true })
  const { ops } = build({ lifecycle })

  const sent = await ops.sendMessage({ sessionId: 'a', text: 'hi' })
  assert.equal(sent.reason, 'idle')
  assert.equal(sent.turnSettled, true)
  assert.match(sent.hygieneHint, /ephemeral session/)

  const waited = await ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })
  assert.equal(waited.reason, 'idle')
  assert.equal(waited.turnSettled, true)
  assert.match(waited.hygieneHint, /dsh_archive_session/)
})

test('the ephemeral hint is omitted for ordinary sessions and unsettled turns', async () => {
  const ordinary = fakeLifecycle({ isTrackedEphemeral: () => false })
  const { ops } = build({ lifecycle: ordinary })
  assert.equal((await ops.sendMessage({ sessionId: 'a', text: 'hi' })).hygieneHint, undefined)
  assert.equal((await ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })).hygieneHint, undefined)

  // A timeout leaves the turn unsettled; the hint must wait for a settled idle.
  const unsettled = fakeLifecycle({ isTrackedEphemeral: () => true })
  const overrides = {
    wait: async (request, signal) => {
      requireSignal(signal, 'wait')
      return {
        reason: 'timeout',
        state: { cursor: 12, active: false, running: true, queue: [], pendingInput: [] },
        output: { records: [], truncated: false },
      }
    },
  }
  const pending = build({ lifecycle: unsettled, overrides })
  const sent = await pending.ops.sendMessage({ sessionId: 'a', text: 'hi', timeoutMs: 1000 })
  assert.equal(sent.turnSettled, false)
  assert.equal(sent.hygieneHint, undefined)
  const waited = await pending.ops.waitSession({ sessionId: 'a', timeoutMs: 1000 })
  assert.equal(waited.turnSettled, false)
  assert.equal(waited.hygieneHint, undefined)

  // wait: false returns a queued acknowledgement before any wait happens.
  const queued = await pending.ops.sendMessage({ sessionId: 'a', text: 'hi', wait: false })
  assert.equal(queued.waitSkipped, true)
  assert.equal(queued.hygieneHint, undefined)
})

test('listCapabilities returns callerGuidelines only when customInstructions is configured', async () => {
  const plain = build()
  assert.equal((await plain.ops.listCapabilities({})).callerGuidelines, undefined)

  const configured = build({ config: { customInstructions: 'Prefer short answers.' } })
  const result = await configured.ops.listCapabilities({})
  assert.equal(result.callerGuidelines, 'Prefer short answers.')
  assert.ok(result.models)
})
