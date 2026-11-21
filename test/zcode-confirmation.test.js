/**
 * Cross-plugin confirmation test:
 * `confirmWorkflowExecution` asks the host's `userQuestions.ask`, the bridge
 * waterfall claims it, and `dsh_respond_interaction` settles it through all
 * four outcomes (once, session, reject, custom revision).
 *
 * Skipped when the sibling workflow checkout is not present (the published
 * bridge has no dependency on it).
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createOps } from '../src/dsh-ops.js'
import { createInteractionGate } from '../src/interaction-gate.js'
import { createMockContext, quietLogger, tick } from './helpers.js'

const WORKFLOW_INDEX = join(homedir(), 'Documents/DSH/dsh-workflow-zcode/index.mjs')
const available = existsSync(WORKFLOW_INDEX)
const skip = available ? undefined : `workflow checkout not found at ${WORKFLOW_INDEX}`

async function loadWorkflow() {
  return await import(WORKFLOW_INDEX)
}

function harness() {
  const logger = quietLogger()
  const ctx = createMockContext({ logger })
  const policy = { auto: false, sets: [] }
  const journal = {
    isSessionAutoApproved: (sessionId) => policy.auto && sessionId === 's1',
    setSessionAutoApprove: (sessionId, value) => { policy.sets.push([sessionId, value]); policy.auto = value; return value },
  }
  const cfg = normalizeConfig({ interactionMode: 'mcp', maxWaitMs: 30_000, defaultWaitMs: 5000 }).config
  // The asker is what the workflow plugin sees: every ask goes through the same
  // host waterfall the desktop forwarder uses.
  ctx.services.sessionController = {
    state: async () => ({ cursor: 1, active: false, running: false, queue: [], pendingInput: [] }),
    projections: async () => ({ kind: 'sequenced', asOfSeq: 1, values: {} }),
  }
  ctx.services.userQuestions = {
    ask: (request) => ctx.runWaterfall('user-questions/request', request),
  }
  ctx.services.agents = { get: () => undefined, list: () => [] }
  const gate = createInteractionGate({ ctx, config: cfg, logger, statePath: join(tmpdir(), `zcode-confirm-${Math.random().toString(16).slice(2)}.json`) })
  const life = new AbortController()
  const ops = createOps({ ctx, config: cfg, gate, logger, life })
  return { ctx, journal, ops, gate, life }
}

async function askConfirmation(workflow, harnessValue) {
  return workflow.confirmWorkflowExecution({
    ctx: harnessValue.ctx,
    settings: { confirmExecution: 'ask', maxConcurrency: 2 },
    journal: harnessValue.journal,
    exec: {},
    parentAgent: { id: 's1' },
    mode: 'run',
    workflowId: 'demo',
    directory: '/tmp/demo',
    description: 'A tiny confirmation fixture.',
    phases: ['P1'],
    actors: [{ siteId: 'a', name: 'Analyst', persona: 'be careful' }],
    commands: [],
    args: {},
    maxConcurrency: 2,
    subagentModel: '',
    source: 'return 1',
  })
}

test('confirmWorkflowExecution is answered by dsh_respond_interaction in all four branches', { skip }, async () => {
  const workflow = await loadWorkflow()
  const cases = [
    {
      name: 'allow once',
      payload: { selected: [workflow.CONFIRM_OPTIONS.once] },
      expect: (value) => { assert.equal(value.approved, true); assert.equal(value.scope, 'once') },
    },
    {
      name: 'reject',
      payload: { selected: [workflow.CONFIRM_OPTIONS.reject] },
      expect: (value) => { assert.equal(value.approved, false); assert.equal(value.result.confirmation.decision, 'rejected') },
    },
    {
      name: 'custom revision',
      payload: { custom: '把并发降到 2 再跑' },
      expect: (value) => {
        assert.equal(value.approved, false)
        assert.equal(value.result.confirmation.decision, 'revise')
        assert.match(value.result.confirmation.feedback, /并发降到 2/)
      },
    },
    {
      name: 'allow session',
      payload: { selected: [workflow.CONFIRM_OPTIONS.session] },
      expect: (value, h) => {
        assert.equal(value.approved, true)
        assert.equal(value.scope, 'session')
        assert.equal(h.journal.isSessionAutoApproved('s1'), true)
      },
    },
  ]

  for (const item of cases) {
    const h = harness()
    const pending = askConfirmation(workflow, h)
    await tick(5)
    const listed = await h.ops.listPendingInteractions({})
    assert.equal(listed.bridge.length, 1, `${item.name}: the bridge must claim the question`)
    const interaction = listed.bridge[0]
    assert.equal(interaction.kind, 'question')
    assert.equal(interaction.questions[0].header, '工作流执行确认')
    const settled = await h.ops.respondInteraction({ interactionId: interaction.id, ...item.payload })
    assert.equal(settled.settled, 'answered')
    const value = await pending
    item.expect(value, h)
    h.gate.dispose()
    h.life.abort()
  }
})
