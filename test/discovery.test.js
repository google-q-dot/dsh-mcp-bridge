import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  defaultDiscoveryPath,
  readDiscovery,
  readState,
  resolveDshHome,
  resolveToken,
  publishDiscovery,
  retireDiscovery,
  writeJsonFile,
  writeState,
} from '../src/discovery.js'

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-bridge-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('resolveDshHome prefers DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/custom-home' }), '/tmp/custom-home')
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/custom-home/' }), '/tmp/custom-home')
  assert.match(resolveDshHome({}), /\.dsh$/)
  assert.match(defaultDiscoveryPath('/tmp/x'), /\/tmp\/x\/mcp-bridge\.json$/)
})

test('publishDiscovery writes 0600 and round-trips', () => {
  const { dir, cleanup } = tempHome()
  try {
    const path = join(dir, 'nested', 'mcp-bridge.json')
    publishDiscovery({ path, host: '127.0.0.1', port: 19830, token: 'a'.repeat(64), instanceId: 'inst-1', pid: () => 4242, dshVersion: '0.2.2-rc.3' })
    const mode = statSync(path).mode & 0o777
    assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`)
    const record = readDiscovery(path)
    assert.equal(record.pid, 4242)
    assert.equal(record.port, 19830)
    assert.equal(record.url, 'http://127.0.0.1:19830/mcp')
    assert.equal(record.token, 'a'.repeat(64))
    assert.equal(record.instanceId, 'inst-1')
    assert.equal(record.dshVersion, '0.2.2-rc.3')
    assert.equal(record.running, true)
  } finally {
    cleanup()
  }
})

test('resolveToken reuses the published token and ignores a corrupt file', () => {
  const { dir, cleanup } = tempHome()
  try {
    const path = join(dir, 'mcp-bridge.json')
    const first = resolveToken({ path })
    assert.match(first, /^[0-9a-f]{64}$/)
    publishDiscovery({ path, host: '127.0.0.1', port: 1, token: first, instanceId: 'x' })
    assert.equal(resolveToken({ path }), first, 'a restart must keep the token clients were configured with')

    writeFileSync(path, '{ not json', 'utf8')
    const recovered = resolveToken({ path })
    assert.match(recovered, /^[0-9a-f]{64}$/)
    assert.notEqual(recovered, first)

    writeFileSync(path, JSON.stringify({ token: 'short' }), 'utf8')
    assert.match(resolveToken({ path }), /^[0-9a-f]{64}$/)

    assert.equal(resolveToken({ explicitToken: 'deadbeef'.repeat(4), path }), 'deadbeef'.repeat(4))
  } finally {
    cleanup()
  }
})

test('retireDiscovery only touches its own instance', () => {
  const { dir, cleanup } = tempHome()
  try {
    const path = join(dir, 'mcp-bridge.json')
    publishDiscovery({ path, host: '127.0.0.1', port: 1, token: 'a'.repeat(64), instanceId: 'old' })
    assert.equal(retireDiscovery(path, 'new'), 'kept', 'a newer instance must survive an old teardown')
    assert.equal(readDiscovery(path).running, true)

    assert.equal(retireDiscovery(path, 'old'), 'marked-offline')
    const after = readDiscovery(path)
    assert.equal(after.running, false)
    assert.equal(after.token, 'a'.repeat(64), 'the token stays readable so reconnecting clients keep working')

    assert.equal(retireDiscovery(join(dir, 'missing.json'), 'old'), 'missing')
  } finally {
    cleanup()
  }
})

test('state file round-trips and tolerates corruption', () => {
  const { dir, cleanup } = tempHome()
  try {
    const path = join(dir, 'state.json')
    assert.deepEqual(readState(path).modes, {})
    writeState(path, { modes: { 'session-a': 'mcp', 'session-b': 'ui' } })
    assert.deepEqual(readState(path).modes, { 'session-a': 'mcp', 'session-b': 'ui' })
    assert.equal(statSync(path).mode & 0o777, 0o600)

    writeFileSync(path, 'garbage', 'utf8')
    assert.deepEqual(readState(path).modes, {})
  } finally {
    cleanup()
  }
})

test('writeJsonFile leaves no temp files behind and survives an existing target', () => {
  const { dir, cleanup } = tempHome()
  try {
    const path = join(dir, 'file.json')
    writeFileSync(path, '{"old":true}', 'utf8')
    chmodSync(path, 0o644)
    writeJsonFile(path, { fresh: true })
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { fresh: true })
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const names = readFileSync(path, 'utf8')
    assert.ok(names.includes('fresh'))
  } finally {
    cleanup()
  }
})