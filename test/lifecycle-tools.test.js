import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeConfig } from '../src/config.js'
import { createToolRegistry, validate } from '../src/mcp-tools.js'
import { quietLogger } from './helpers.js'

function registry() {
  const calls = { cleanup: 0, create: 0 }
  const ops = {
    createSession: async (args) => { calls.create += 1; return { args } },
    cleanupSessions: async (args) => { calls.cleanup += 1; return { args } },
    statusResource: async () => ({ ok: true }),
    workspacesResource: async () => ({ workspaces: [] }),
    sessionSummaryResource: async () => ({ sessionId: 'x' }),
  }
  const gate = { respond: () => ({}), listPending: () => [], bindingTable: () => [], mcpActiveCount: () => 0, hasLiveClient: () => false }
  const list = createToolRegistry({ ops, gate, config: normalizeConfig({}).config, logger: quietLogger() })
  return { ...list, calls }
}

test('cleanup tool is in the base catalog with strict arguments', async () => {
  const list = registry()
  assert.ok(list.tools.some((tool) => tool.name === 'dsh_cleanup_sessions'))
  const result = await list.callTool('dsh_cleanup_sessions', { action: 'delete', dryRun: false, confirm: true, maxCount: 3 })
  assert.deepEqual(result.args, { action: 'delete', dryRun: false, confirm: true, maxCount: 3 })
  await assert.rejects(list.callTool('dsh_cleanup_sessions', { bogus: true }), (error) => error.code === 'BAD_REQUEST')
  const before = list.calls.cleanup
  await assert.rejects(
    list.callTool('dsh_cleanup_sessions', { action: 'delete', dryRun: null }),
    (error) => error.code === 'BAD_REQUEST' && /dryRun/.test(error.message),
  )
  await assert.rejects(
    list.callTool('dsh_cleanup_sessions', { action: 'delete', dryRun: 'false' }),
    (error) => error.code === 'BAD_REQUEST',
  )
  assert.equal(list.calls.cleanup, before, 'invalid dryRun must never reach the handler')
})

test('create session schema accepts reuse and ephemeral controls but rejects unknown fields', async () => {
  const list = registry()
  const args = {
    reuseKey: 'job',
    reuseExisting: false,
    resetOnReuse: true,
    ephemeral: true,
    idleArchiveMs: 1000,
  }
  const result = await list.callTool('dsh_create_session', args)
  assert.deepEqual(result.args, args)
  await assert.rejects(list.callTool('dsh_create_session', { reuseKey: 'job', bogus: true }), (error) => error.code === 'BAD_REQUEST')
})

test('typed schema fields reject null, including nested values', async () => {
  const list = registry()
  for (const args of [
    { reuseKey: null },
    { ephemeral: null },
    { idleArchiveMs: null },
    { model: null },
    { model: { provider: 'p', model: null } },
  ]) {
    await assert.rejects(list.callTool('dsh_create_session', args), (error) => error.code === 'BAD_REQUEST')
  }
  assert.equal(list.calls.create, 0)
})


test('null is accepted only by schemas that explicitly admit it', () => {
  assert.deepEqual(validate({ type: 'object', properties: { value: { type: 'null' } }, required: ['value'], additionalProperties: false }, { value: null }), { value: null })
  assert.deepEqual(validate({ type: 'object', properties: { value: { type: ['string', 'null'] } }, required: ['value'], additionalProperties: false }, { value: null }), { value: null })
  assert.throws(() => validate({ type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'], additionalProperties: false }, { value: null }), (error) => error.code === 'BAD_REQUEST')
  assert.throws(() => validate({ type: 'object', properties: { value: { type: ['string', 'null'] } }, required: ['value'], additionalProperties: false }, { value: false }), (error) => error.code === 'BAD_REQUEST')
})
