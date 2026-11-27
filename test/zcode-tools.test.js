/**
 * Optional-service tests: the base catalog stays exactly 27 tools without
 * `zcodeWorkflow`, the four zcode tools appear only when the service is there
 * (or when forced), and every handler fails with SERVICE_UNAVAILABLE when the
 * service vanished.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createToolRegistry } from '../src/mcp-tools.js'
import { createZcodeToolDefinitions } from '../src/zcode-tools.js'
import { quietLogger } from './helpers.js'

const BASE_TOOL_COUNT = 27

const fakeOps = {
  statusResource: async () => ({ ok: true }),
  workspacesResource: async () => ({ workspaces: [] }),
  sessionSummaryResource: async () => ({ sessionId: 'x' }),
}

function registry(config = {}, service) {
  return createToolRegistry({
    ops: fakeOps,
    gate: { respond: () => ({}), listPending: () => [], bindingTable: () => [], mcpActiveCount: () => 0, hasLiveClient: () => false },
    config: { exposeSubagents: true, exposeZcodeTools: 'auto', ...config },
    logger: quietLogger(),
    getZcodeService: () => service,
  })
}

function fakeService() {
  const service = {
    version: '0.2.4',
    async listRuns(args) { return { runs: [{ runId: 'dwfrun-1', status: 'running', phase: 'P1', nodeStats: { total: 2, completed: 1, running: 1, failed: 0 }, spentTokens: 12 }], args } },
    async getRun(args) { return { runId: args.runId, phase: 'P1', actors: [{ sessionId: 'sess-actor' }] } },
    async cancelRun(args) { return { runId: args.runId, cancelled: true } },
    async resumeRun(args) { return { runId: args.runId, resumed: true } },
    async configureRun(args) { return { runId: args.runId, changed: true, resumed: false } },
    async deleteRun(args) { return { runId: args.runId, deleted: true } },
    async getSessionPolicy(args) { return { sessionId: args.sessionId, autoApprove: false } },
    async setSessionPolicy(args) { return { sessionId: args.sessionId, autoApprove: args.autoApprove } },
    async pruneRuns(args) { service.pruneCalls.push(args); return { dryRun: args.dryRun !== false, pruned: 0, args } },
    async progress() { return { runs: [] } },
  }
  service.pruneCalls = []
  return service
}

test('without the service the catalog stays at the base 27 tools', () => {
  const list = registry()
  assert.equal(list.tools.length, BASE_TOOL_COUNT)
  assert.equal(list.tools.some((tool) => tool.name.startsWith('dsh_zcode_')), false)
  assert.equal(list.tools.some((tool) => tool.name === 'dsh_cleanup_sessions'), true)
})

test('auto exposes the five zcode tools when the service exists', () => {
  const list = registry({ exposeZcodeTools: 'auto' }, fakeService())
  assert.equal(list.tools.length, BASE_TOOL_COUNT + 5)
  assert.deepEqual(
    list.tools.filter((tool) => tool.name.startsWith('dsh_zcode_')).map((tool) => tool.name).sort(),
    ['dsh_zcode_control_run', 'dsh_zcode_get_run', 'dsh_zcode_list_runs', 'dsh_zcode_prune_runs', 'dsh_zcode_session_policy'],
  )
})

test('exposeZcodeTools:false hides the tools even with a service', () => {
  const list = registry({ exposeZcodeTools: false }, fakeService())
  assert.equal(list.tools.length, BASE_TOOL_COUNT)
  return assert.rejects(list.callTool('dsh_zcode_list_runs', {}), (error) => error.code === 'UNKNOWN_TOOL')
})

test('exposeZcodeTools:true lists the tools without a service and answers SERVICE_UNAVAILABLE', async () => {
  const list = registry({ exposeZcodeTools: true })
  assert.equal(list.tools.length, BASE_TOOL_COUNT + 5)
  const argsFor = {
    dsh_zcode_list_runs: {},
    dsh_zcode_get_run: { runId: 'x', sessionId: 's' },
    dsh_zcode_prune_runs: { dryRun: true },
    dsh_zcode_control_run: { runId: 'x', sessionId: 's', action: 'cancel' },
    dsh_zcode_session_policy: { sessionId: 's' },
  }
  for (const [name, args] of Object.entries(argsFor)) {
    await assert.rejects(list.callTool(name, args), (error) => {
      assert.equal(error.code, 'SERVICE_UNAVAILABLE')
      assert.match(error.message, /dsh-workflow-zcode/)
      return true
    })
  }
})

test('the zcode tools route through the service with strict arguments', async () => {
  const service = fakeService()
  const list = registry({ exposeZcodeTools: 'auto' }, service)
  const runs = await list.callTool('dsh_zcode_list_runs', { sessionId: 'sess-1', limit: 5 })
  assert.equal(runs.runs[0].runId, 'dwfrun-1')
  const detail = await list.callTool('dsh_zcode_get_run', { runId: 'dwfrun-1', sessionId: 'sess-1' })
  assert.equal(detail.actors[0].sessionId, 'sess-actor')
  const cancelled = await list.callTool('dsh_zcode_control_run', { runId: 'dwfrun-1', sessionId: 'sess-1', action: 'cancel' })
  assert.equal(cancelled.cancelled, true)
  const configured = await list.callTool('dsh_zcode_control_run', { runId: 'dwfrun-1', sessionId: 'sess-1', action: 'configure', maxConcurrency: 5 })
  assert.equal(configured.resumed, false)
  const policy = await list.callTool('dsh_zcode_session_policy', { sessionId: 'sess-1', autoApprove: true })
  assert.equal(policy.autoApprove, true)
  await assert.rejects(
    list.callTool('dsh_zcode_control_run', { runId: 'dwfrun-1', sessionId: 'sess-1', action: 'cancel', bogus: true }),
    (error) => error.code === 'BAD_REQUEST',
  )
})

test('config accepts auto/true/false and falls back on nonsense', () => {
  assert.equal(normalizeConfig({}).config.exposeZcodeTools, 'auto')
  assert.equal(normalizeConfig({ exposeZcodeTools: true }).config.exposeZcodeTools, true)
  assert.equal(normalizeConfig({ exposeZcodeTools: false }).config.exposeZcodeTools, false)
  const bad = normalizeConfig({ exposeZcodeTools: 'yes' })
  assert.equal(bad.config.exposeZcodeTools, 'auto')
  assert.equal(bad.warnings.some((line) => line.includes('exposeZcodeTools')), true)
})

test('prune defaults to dryRun and forwards filters', async () => {
  const service = fakeService()
  const list = registry({ exposeZcodeTools: 'auto' }, service)
  const preview = await list.callTool('dsh_zcode_prune_runs', {})
  assert.equal(preview.dryRun, true)
  const real = await list.callTool('dsh_zcode_prune_runs', {
    dryRun: false,
    olderThanMs: 1000,
    statuses: ['completed', 'failed'],
    maxDelete: 5,
    sessionId: 'sess-1',
  })
  assert.equal(real.dryRun, false)
  assert.deepEqual(real.args, { dryRun: false, olderThanMs: 1000, statuses: ['completed', 'failed'], maxDelete: 5, sessionId: 'sess-1' })
  const scoped = await list.callTool('dsh_zcode_prune_runs', { dryRun: false, sessionId: '  sess-1  ' })
  assert.equal(scoped.args.sessionId, 'sess-1')
  await assert.rejects(
    list.callTool('dsh_zcode_prune_runs', { bogus: true }),
    (error) => error.code === 'BAD_REQUEST',
  )
})

test('an older workflow service without pruneRuns gets a clear upgrade error', async () => {
  const service = fakeService()
  delete service.pruneRuns
  const list = registry({ exposeZcodeTools: 'auto' }, service)
  await assert.rejects(
    list.callTool('dsh_zcode_prune_runs', {}),
    (error) => error.code === 'SERVICE_UNAVAILABLE' && /0\.2\.4/.test(error.message) && /pruneRuns/.test(error.message),
  )
})


test('prune rejects null/invalid narrowers instead of widening the prune', async () => {
  const service = fakeService()
  const list = registry({ exposeZcodeTools: 'auto' }, service)
  for (const args of [
    { sessionId: null },
    { sessionId: '' },
    { sessionId: '   ', dryRun: false },
    { olderThanMs: null },
    { olderThanMs: -1 },
    { maxDelete: null },
    { maxDelete: 0 },
    { maxDelete: 1.5 },
    { maxDelete: Number.MAX_SAFE_INTEGER + 1 },
    { statuses: null },
    { statuses: [] },
    { statuses: ['running'] },
    { dryRun: null },
    { dryRun: 'false' },
  ]) {
    await assert.rejects(list.callTool('dsh_zcode_prune_runs', args), (error) => error.code === 'BAD_REQUEST')
  }
  assert.deepEqual(service.pruneCalls, [])
})

test('prune only advertises terminal statuses', () => {
  const list = registry({ exposeZcodeTools: 'auto' }, fakeService())
  const prune = list.tools.find((tool) => tool.name === 'dsh_zcode_prune_runs')
  assert.deepEqual(prune.inputSchema.properties.statuses.items.enum, ['completed', 'failed', 'cancelled'])
})


test('the prune handler defends itself when called without registry validation', async () => {
  const service = fakeService()
  const definition = createZcodeToolDefinitions({ getService: () => service }).find((tool) => tool.name === 'dsh_zcode_prune_runs')
  for (const args of [
    { sessionId: null },
    { olderThanMs: null },
    { maxDelete: null },
    { statuses: null },
    { dryRun: null },
  ]) {
    await assert.rejects(definition.handler(args), (error) => error.code === 'BAD_REQUEST')
  }
  assert.deepEqual(service.pruneCalls, [])
})
