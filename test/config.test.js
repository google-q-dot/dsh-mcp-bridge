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
test('lifecycle defaults and integer validation', () => {
  const base = normalizeConfig({}).config
  assert.equal(base.ephemeralIdleArchiveMs, 900_000)
  assert.equal(base.ephemeralSweepIntervalMs, 60_000)
  assert.equal(base.maxEphemeralSessions, 50)

  const tuned = normalizeConfig({ ephemeralIdleArchiveMs: 0, ephemeralSweepIntervalMs: '1500', maxEphemeralSessions: 3 }).config
  assert.equal(tuned.ephemeralIdleArchiveMs, 0)
  assert.equal(tuned.ephemeralSweepIntervalMs, 1500)
  assert.equal(tuned.maxEphemeralSessions, 3)

  const bad = normalizeConfig({ ephemeralIdleArchiveMs: -1, ephemeralSweepIntervalMs: 'abc', maxEphemeralSessions: 20_000 })
  assert.equal(bad.config.ephemeralIdleArchiveMs, DEFAULT_CONFIG.ephemeralIdleArchiveMs)
  assert.equal(bad.config.ephemeralSweepIntervalMs, DEFAULT_CONFIG.ephemeralSweepIntervalMs)
  assert.equal(bad.config.maxEphemeralSessions, DEFAULT_CONFIG.maxEphemeralSessions)
  assert.equal(bad.warnings.filter((line) => line.toLowerCase().includes('ephemeral')).length, 3)
})

test('defaultEphemeral defaults on and can be turned off', () => {
  assert.equal(DEFAULT_CONFIG.defaultEphemeral, true)
  assert.equal(normalizeConfig({}).config.defaultEphemeral, true)
  assert.equal(normalizeConfig({ defaultEphemeral: false }).config.defaultEphemeral, false)

  const bad = normalizeConfig({ defaultEphemeral: 'no' })
  assert.equal(bad.config.defaultEphemeral, true)
  assert.ok(bad.warnings.some((warning) => warning.includes('defaultEphemeral') && warning.includes('boolean')))
})

test('customInstructions accepts a string or a list of strings', () => {
  assert.equal(DEFAULT_CONFIG.customInstructions, undefined)
  assert.equal(normalizeConfig({}).config.customInstructions, undefined)

  assert.equal(normalizeConfig({ customInstructions: '  Keep replies short.  ' }).config.customInstructions, 'Keep replies short.')

  const lines = normalizeConfig({ customInstructions: ['Line one', 'Line two'] })
  assert.equal(lines.config.customInstructions, 'Line one\nLine two')
  assert.deepEqual(lines.warnings, [])

  assert.equal(normalizeConfig({ customInstructions: ['only'] }).config.customInstructions, 'only')
})

test('customInstructions ignores blank, wrong types, and mixed arrays', () => {
  assert.equal(normalizeConfig({ customInstructions: '   ' }).config.customInstructions, undefined)
  assert.equal(normalizeConfig({ customInstructions: [] }).config.customInstructions, undefined)

  for (const value of [42, true, { text: 'x' }, null, ['ok', 7]]) {
    const { config, warnings } = normalizeConfig({ customInstructions: value })
    assert.equal(config.customInstructions, undefined, `expected ${JSON.stringify(value)} to be ignored`)
    assert.ok(warnings.some((warning) => warning.includes('customInstructions')), `expected a warning for ${JSON.stringify(value)}`)
  }
})

test('customInstructions is truncated to 4096 characters with one warning', () => {
  const long = 'x'.repeat(5000)
  const { config, warnings } = normalizeConfig({ customInstructions: long })
  assert.equal(config.customInstructions.length, 4096)
  assert.equal(warnings.filter((warning) => warning.includes('customInstructions')).length, 1)
  assert.ok(warnings[0].includes('exceeds 4096'))

  const exact = normalizeConfig({ customInstructions: 'y'.repeat(4096) })
  assert.equal(exact.config.customInstructions.length, 4096)
  assert.deepEqual(exact.warnings, [])
})
