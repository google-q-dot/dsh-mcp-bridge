import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_CONFIG, INTERACTION_MODES, clampTimeout, normalizeConfig } from '../src/config.js'

test('normalizeConfig fills every default', () => {
  const { config, warnings } = normalizeConfig(undefined)
  assert.deepEqual(warnings, [])
  assert.equal(config.port, DEFAULT_CONFIG.port)
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.interactionMode, 'auto')
  assert.equal(config.maxWaitMs, DEFAULT_CONFIG.maxWaitMs)
  assert.ok(INTERACTION_MODES.includes(config.interactionMode))
})

test('normalizeConfig refuses to bind anything but loopback', () => {
  const { config, warnings } = normalizeConfig({ host: '0.0.0.0' })
  assert.equal(config.host, '127.0.0.1')
  assert.ok(warnings.some((warning) => warning.includes('loopback')))

  assert.equal(normalizeConfig({ host: 'localhost' }).config.host, '127.0.0.1')
  assert.equal(normalizeConfig({ host: '::1' }).config.host, '127.0.0.1')
})

test('normalizeConfig clamps and rejects unusable numbers', () => {
  assert.equal(normalizeConfig({ port: 0 }).config.port, 0)
  assert.equal(normalizeConfig({ port: 70000 }).config.port, DEFAULT_CONFIG.port)
  assert.equal(normalizeConfig({ port: 'abc' }).config.port, DEFAULT_CONFIG.port)
  assert.equal(normalizeConfig({ port: '24500' }).config.port, 24500)
  assert.equal(normalizeConfig({ maxWaitMs: 10 }).config.maxWaitMs, DEFAULT_CONFIG.maxWaitMs)
  assert.equal(normalizeConfig({ defaultWaitMs: 999_999_999 }).config.defaultWaitMs, DEFAULT_CONFIG.defaultWaitMs)
  assert.ok(normalizeConfig({ defaultWaitMs: 900_000, maxWaitMs: 60_000 }).config.defaultWaitMs <= 60_000)
})

test('normalizeConfig validates mode and token', () => {
  assert.equal(normalizeConfig({ interactionMode: 'mcp' }).config.interactionMode, 'mcp')
  const bad = normalizeConfig({ interactionMode: 'yolo' })
  assert.equal(bad.config.interactionMode, 'auto')
  assert.ok(bad.warnings.some((warning) => warning.includes('interactionMode')))

  assert.equal(normalizeConfig({ token: 'deadbeefdeadbeef' }).config.token, 'deadbeefdeadbeef')
  const badToken = normalizeConfig({ token: 'nope' })
  assert.equal(badToken.config.token, undefined)
  assert.ok(badToken.warnings.some((warning) => warning.includes('token')))
})

test('normalizeConfig tolerates a non-object row config', () => {
  const { config, warnings } = normalizeConfig('nonsense')
  assert.equal(config.port, DEFAULT_CONFIG.port)
  assert.ok(warnings.length > 0)
})

test('clampTimeout bounds caller input', () => {
  assert.equal(clampTimeout(undefined, 30_000, 600_000), 30_000)
  assert.equal(clampTimeout(5, 30_000, 600_000), 1000)
  assert.equal(clampTimeout(9_999_999, 30_000, 600_000), 600_000)
  assert.equal(clampTimeout('4500', 30_000, 600_000), 4500)
  assert.equal(clampTimeout('abc', 30_000, 600_000), 30_000)
})