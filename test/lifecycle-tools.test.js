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

test('create_session schema leads with the session hygiene rule', () => {
  const list = registry()
  const tool = list.tools.find((entry) => entry.name === 'dsh_create_session')
  assert.ok(tool.description.startsWith('SESSION HYGIENE RULE'), 'the rule must come first, before the mechanics')
  assert.match(tool.description, /reuseKey/)
  assert.match(tool.description, /ephemeral: true/)
  assert.match(tool.description, /defaultEphemeral/)
  assert.match(tool.description, /ephemeral: false/)
  assert.match(tool.description, /dsh_archive_session/)

  const fields = tool.inputSchema.properties
  assert.match(fields.reuseKey.description, /reuseKey/)
  assert.match(fields.ephemeral.description, /one-off/)
  assert.match(fields.ephemeral.description, /dsh_archive_session/)
  assert.match(fields.idleArchiveMs.description, /idle/i)
})

test('session-aware tool descriptions point at reuse and archiving', () => {
  const list = registry()
  const byName = (name) => list.tools.find((entry) => entry.name === name)
  assert.match(byName('dsh_list_sessions').description, /SEARCH FIRST/)
  assert.match(byName('dsh_send_message').description, /dsh_archive_session/)
  assert.match(byName('dsh_list_capabilities').description, /callerGuidelines/)
})
