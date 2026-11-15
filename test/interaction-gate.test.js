import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { readState } from '../src/discovery.js'
import { createInteractionGate } from '../src/interaction-gate.js'
import { createMockContext, mockAgent, observe, quietLogger, tick } from './helpers.js'

let root
before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-gate-'))
})
after(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
function buildGate({ services = {}, config = {}, sessionId = 's1' } = {}) {
  counter += 1
  const logger = quietLogger()
  const ctx = createMockContext({ services, logger })
  const normalized = normalizeConfig({ ...config }).config
  const gate = createInteractionGate({ ctx, config: normalized, logger, statePath: join(root, `state-${counter}.json`) })
  const agent = mockAgent(sessionId)
  return { ctx, gate, agent, logger, sessionId, services }
}

const approvalRequest = (agent) => ({ agent, toolName: 'bash', callId: 'call-1', reason: 'runs a command' })

const questionRequest = (agent, questions = [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }]) => ({
  agent,
  questions,
})

test('auto without a desktop client suspends the approval for MCP', async () => {
  const { ctx, gate, agent } = buildGate()
  const pending = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  await tick()
  assert.equal(pending.state.settled, false, 'the watermark must stay open until MCP answers')
  const list = gate.listPending()
  assert.equal(list.length, 1)
  assert.equal(list[0].kind, 'approval')
  assert.equal(list[0].toolName, 'bash')
  assert.equal(list[0].sessionId, 's1')

  const settled = gate.respond(list[0].id, { outcome: 'allowed-once' })
  assert.equal(settled.settled, 'allowed-once')
  assert.equal(await pending.promise, 'allowed-once')
  assert.equal(gate.listPending().length, 0)
})

test('auto with a live desktop client delegates to the next listener', async () => {
  const { ctx, gate, agent } = buildGate({ services: { typertGateway: { hasLiveClient: () => true } } })
  const outcome = await ctx.runWaterfall('approval/request', approvalRequest(agent), async () => 'ui-decided')
  assert.equal(outcome, 'ui-decided')
  assert.equal(gate.listPending().length, 0)
})

test('ui mode always delegates, even with no client', async () => {
  const { ctx, gate, agent, sessionId } = buildGate()
  gate.setMode(sessionId, 'ui')
  assert.equal(await ctx.runWaterfall('approval/request', approvalRequest(agent), async () => 'ui'), 'ui')
  assert.equal(await ctx.runWaterfall('user-questions/request', questionRequest(agent), async () => 'ui-answer'), 'ui-answer')
})

test('auto-approve grants approvals without asking anyone', async () => {
  const { ctx, gate, agent, sessionId, logger } = buildGate()
  gate.setMode(sessionId, 'auto-approve')
  assert.equal(await ctx.runWaterfall('approval/request', approvalRequest(agent)), 'allowed-once')
  assert.equal(gate.listPending().length, 0)
  assert.ok(logger.messages.info.some((line) => line.includes('auto-approved')))
})

test('auto-approve never guesses a multiple-choice answer', async () => {
  const { ctx, gate, agent, sessionId } = buildGate({ services: { typertGateway: { hasLiveClient: () => true } } })
  gate.setMode(sessionId, 'auto-approve')
  const answer = await ctx.runWaterfall('user-questions/request', questionRequest(agent), async () => 'from-ui')
  assert.equal(answer, 'from-ui')
})

test('mcp mode suspends questions and accepts a full answer batch', async () => {
  const { ctx, gate, agent, sessionId } = buildGate()
  gate.setMode(sessionId, 'mcp')
  const pending = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent)))
  await tick()
  const [interaction] = gate.listPending()
  assert.equal(interaction.kind, 'question')
  assert.equal(interaction.questions[0].id, 'q1')
  assert.deepEqual(interaction.questions[0].options.map((option) => option.label), ['Yes', 'No'])

  gate.respond(interaction.id, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  const answer = await pending.promise
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['Yes'] }] })
})

test('a bad answer batch is refused and leaves the interaction open', async () => {
  const { ctx, gate, agent, sessionId } = buildGate()
  gate.setMode(sessionId, 'mcp')
  const pending = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent)))
  await tick()
  const [interaction] = gate.listPending()
  assert.throws(() => gate.respond(interaction.id, { answers: [{ id: 'other', selected: ['Yes'] }] }), /does not belong/)
  assert.throws(() => gate.respond(interaction.id, {}), /provide `answers`/)
  assert.equal(gate.listPending().length, 1, 'a refused answer must not settle the request')
  gate.respond(interaction.id, { answers: [{ id: 'q1', selected: ['No'] }] })
  assert.deepEqual((await pending.promise).answers[0].selected, ['No'])
})

test('plan review accepts approve/feedback shorthand', async () => {
  const { ctx, gate, agent, sessionId } = buildGate()
  gate.setMode(sessionId, 'mcp')
  const questions = [
    {
      id: 'review',
      question: 'Approve this plan and leave plan mode?',
      detail: '# Plan\n\nDo the thing.',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    },
  ]

  const approved = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent, questions)))
  await tick()
  const [first] = gate.listPending()
  assert.equal(first.planMarkdown, '# Plan\n\nDo the thing.')
  assert.deepEqual(first.intent, { id: 'review', approve: 'Approve' })
  gate.respond(first.id, { approve: true })
  assert.deepEqual((await approved.promise).answers, [{ id: 'review', selected: ['Approve'] }])

  const rejected = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent, questions)))
  await tick()
  const [second] = gate.listPending()
  gate.respond(second.id, { approve: false, feedback: 'add tests' })
  const answer = await rejected.promise
  assert.deepEqual(answer.answers, [{ id: 'review', selected: ['Keep planning'], custom: 'add tests' }])
})

test('aborting the host signal cancels without leaving a phantom interaction', async () => {
  const { ctx, gate, agent } = buildGate()
  const controller = new AbortController()
  const pending = observe(ctx.runWaterfall('approval/request', { ...approvalRequest(agent), signal: controller.signal }))
  await tick()
  assert.equal(gate.listPending().length, 1)
  controller.abort()
  assert.equal(await pending.promise, 'cancelled')
  assert.equal(gate.listPending().length, 0)
  assert.throws(() => gate.respond('gone', { outcome: 'allowed-once' }), /unknown or already settled/)
})

test('an already-aborted signal produces an immediate cancelled outcome', async () => {
  const { ctx, gate, agent } = buildGate()
  const controller = new AbortController()
  controller.abort()
  const outcome = await ctx.runWaterfall('approval/request', { ...approvalRequest(agent), signal: controller.signal })
  assert.equal(outcome, 'cancelled')
  assert.equal(gate.listPending().length, 0)
})

test('dispose settles approvals as cancelled and questions as ASK_ABORTED', async () => {
  const { ctx, gate, agent } = buildGate()
  const approval = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  const question = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent)))
  await tick()
  assert.equal(gate.listPending().length, 2)

  gate.dispose()
  assert.equal(await approval.promise, 'cancelled')
  await assert.rejects(question.promise, (error) => {
    assert.equal(error.name, 'UserQuestionError')
    assert.equal(error.code, 'ASK_ABORTED')
    return true
  })
  assert.equal(gate.listPending().length, 0)
})

test('a subagent question is governed by its root session mode', async () => {
  const services = { subagents: { rootOf: () => ({ id: 'root' }) } }
  const { ctx, gate, agent } = buildGate({ services, sessionId: 'child' })
  gate.setMode('root', 'mcp')
  const pending = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  await tick()
  const [interaction] = gate.listPending()
  assert.equal(interaction.sessionId, 'child')
  assert.equal(interaction.rootSessionId, 'root')
  gate.respond(interaction.id, { outcome: 'rejected' })
  assert.equal(await pending.promise, 'rejected')
})

test('the header fallback still finds the root when the subagent service is absent', async () => {
  const { ctx, gate } = buildGate({ sessionId: 'child' })
  const child = mockAgent('child', { origin: 'subagent', parentSession: 'parent-session' })
  gate.setMode('parent-session', 'mcp')
  const pending = observe(ctx.runWaterfall('approval/request', approvalRequest(child)))
  await tick()
  assert.equal(gate.listPending()[0].rootSessionId, 'parent-session')
  gate.respond(gate.listPending()[0].id, { outcome: 'allowed-once' })
  await pending.promise
})

test('an in-flight MCP wait takes the session from auto to mcp', async () => {
  const { ctx, gate, agent, sessionId } = buildGate({ services: { typertGateway: { hasLiveClient: () => true } } })
  const release = gate.markMcpActive(sessionId)
  const pending = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  await tick()
  assert.equal(gate.listPending().length, 1, 'an MCP caller is waiting, so it gets the question')
  gate.respond(gate.listPending()[0].id, { outcome: 'allowed-once' })
  await pending.promise
  release()
  release()
  assert.equal(gate.mcpActiveCount(), 0, 'release is idempotent')
  const after = await ctx.runWaterfall('approval/request', approvalRequest(agent), async () => 'ui')
  assert.equal(after, 'ui')
})

test('waitForActivity wakes on the matching session only', async () => {
  const { ctx, gate, agent } = buildGate()
  const controller = new AbortController()
  const waiting = gate.waitForActivity('s1', controller.signal)
  const other = ctx.runWaterfall('approval/request', approvalRequest(mockAgent('s2')))
  await tick()
  let woken = false
  waiting.then(() => {
    woken = true
  })
  await tick()
  assert.equal(woken, false, 'a different session must not wake the waiter')
  const mine = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  await tick()
  await waiting
  assert.equal(woken, true)

  gate.respond(gate.listPending()[0].id, { outcome: 'allowed-once' })
  gate.respond(gate.listPending()[0].id, { outcome: 'allowed-once' })
  await Promise.all([mine.promise, other])
  controller.abort()
})

test('mode bindings persist and clear', () => {
  counter += 1
  const statePath = join(root, `persist-${counter}.json`)
  const logger = quietLogger()
  const ctx = createMockContext({ logger })
  const gate = createInteractionGate({ ctx, config: normalizeConfig({ interactionMode: 'auto' }).config, logger, statePath })

  assert.equal(gate.modeOf('a'), 'auto')
  gate.setMode('a', 'mcp')
  assert.equal(gate.modeOf('a'), 'mcp')
  assert.deepEqual(readState(statePath).modes, { a: 'mcp' })

  const reloaded = createInteractionGate({ ctx: createMockContext({ logger }), config: normalizeConfig({ interactionMode: 'auto' }).config, logger, statePath })
  assert.equal(reloaded.modeOf('a'), 'mcp', 'a reload keeps the binding')
  assert.equal(reloaded.setMode('a', 'default'), 'auto')
  assert.deepEqual(readState(statePath).modes, {})
  assert.throws(() => reloaded.setMode('a', 'yolo'), /mode must be/)
})

test('respond returns sessionId across approvals, cancelled questions, and answered questions', async () => {
  const { ctx, gate, agent, sessionId } = buildGate()
  gate.setMode(sessionId, 'mcp')

  const approval = observe(ctx.runWaterfall('approval/request', approvalRequest(agent)))
  await tick()
  const [pendingApproval] = gate.listPending(sessionId)
  assert.deepEqual(gate.respond(pendingApproval.id, { outcome: 'allowed-once' }), {
    interactionId: pendingApproval.id,
    sessionId,
    kind: 'approval',
    settled: 'allowed-once',
  })
  assert.equal(await approval.promise, 'allowed-once')

  const cancelled = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent)))
  await tick()
  const [pendingCancel] = gate.listPending(sessionId)
  assert.deepEqual(gate.respond(pendingCancel.id, { cancel: true }), {
    interactionId: pendingCancel.id,
    sessionId,
    kind: 'question',
    settled: 'cancelled',
  })
  await assert.rejects(cancelled.promise, /cancelled/)

  const answered = observe(ctx.runWaterfall('user-questions/request', questionRequest(agent)))
  await tick()
  const [pendingAnswer] = gate.listPending(sessionId)
  const reply = gate.respond(pendingAnswer.id, { selected: ['Yes'] })
  assert.equal(reply.sessionId, sessionId)
  assert.equal(reply.settled, 'answered')
  await answered.promise
})
