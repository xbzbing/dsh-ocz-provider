import test from 'node:test'
import assert from 'node:assert/strict'

import Schema from '@deepseek-ai/schemastery'

import { Config, type ResolvedPluginConfig } from '../src/config.ts'
import { DEFAULT_ZEN_CLIENT_VERSION, parseZenClientVersion, sanitizeZenClientVersion, zenUserAgentString } from '../src/zen-client-version.ts'
import { zenClientVersionWriteOps } from '../src/client/settings-writes.ts'

/**
 * The Zen client version is the ONE knob that follows a client upgrade, so its
 * two boundaries and the value it produces on the wire are pinned here: the
 * editor refuses anything that is not a version segment, every request falls
 * back to the built-in release instead of shipping a bad header, and the
 * channel/identity halves stay unconfigurable.
 */

test('the built-in release is the current-client shape, never a 1.x string', () => {
  assert.match(DEFAULT_ZEN_CLIENT_VERSION, /^\d+\.\d+\.\d+$/)
  assert.equal(zenUserAgentString(), `opencode/latest/${DEFAULT_ZEN_CLIENT_VERSION}/cli`)
  assert.equal(zenUserAgentString('2.4.5'), 'opencode/latest/2.4.5/cli')
  // Only the version segment moves: a value carrying its own channel or client
  // name is not a version and falls back to the built-in.
  assert.equal(zenUserAgentString('opencode/desktop/2.4.5'), `opencode/latest/${DEFAULT_ZEN_CLIENT_VERSION}/cli`)
})

test('the editor accepts a version segment and refuses anything else', () => {
  assert.equal(parseZenClientVersion(' 2.4.5 '), '2.4.5')
  assert.equal(parseZenClientVersion('2.4.5-beta.1'), '2.4.5-beta.1')
  assert.equal(parseZenClientVersion(''), '', 'empty means the built-in release')
  assert.equal(parseZenClientVersion('   '), '')
  for (const bad of ['2.4', 'latest', '2.4.5/cli', 'opencode/latest/2.4.5/cli', '2.4.5.1', 'v2.4.5']) {
    assert.throws(() => parseZenClientVersion(bad), /Invalid client version/, bad)
  }
  // Header injection and unbounded values are refused like any other bad
  // segment: this text ends up on the wire, and a hand-edited profile is an
  // input the plugin tolerates.
  assert.throws(() => parseZenClientVersion('2.4.5\r\nX-Injected: 1'), /Invalid client version/)
  assert.throws(() => parseZenClientVersion(`${'1'.repeat(100)}.0.0`), /Invalid client version/)
})

test('the request boundary falls back instead of shipping a hand-edited value', () => {
  assert.equal(sanitizeZenClientVersion('2.4.5'), '2.4.5')
  assert.equal(sanitizeZenClientVersion(' 2.4.5 '), '2.4.5')
  for (const bad of ['', '   ', 'latest', '2.4', 'opencode/latest/2.4.5/cli', undefined, 42, null]) {
    assert.equal(sanitizeZenClientVersion(bad), '', String(bad))
  }
  assert.equal(sanitizeZenClientVersion('2.4.5\r\nX-Injected: 1'), '')
  assert.equal(sanitizeZenClientVersion(`${'1'.repeat(100)}.0.0`), '', 'an oversized segment falls back, never rides the wire')
})

test('a version edit writes its own root node, and reverting removes the override', () => {
  assert.deepEqual(zenClientVersionWriteOps('2.4.5', '', ''), [
    { op: 'set', path: ['zenClientVersion'], value: '2.4.5' },
  ], 'a new version writes the node')
  assert.deepEqual(zenClientVersionWriteOps('2.4.5', '2.4.5', ''), [], 'an unchanged draft writes nothing')
  assert.deepEqual(zenClientVersionWriteOps('', '2.4.5', ''), [
    { op: 'unset', path: ['zenClientVersion'] },
  ], 'clearing the field removes the override')
  assert.throws(() => zenClientVersionWriteOps('latest', '', ''), /Invalid client version/)
})

test('the Config node is a plain volatile string, so the served form round-trips', () => {
  const config = Config({ zenClientVersion: '2.4.5' })
  const resolved = config as unknown as ResolvedPluginConfig
  assert.equal(typeof (resolved.zenClientVersion as unknown as { get(): unknown }).get, 'function')
  assert.equal(resolved.zenClientVersion.get(), '2.4.5')
  const serialized = JSON.parse(JSON.stringify(Config.toJSON()))
  const rebuilt = new Schema(JSON.parse(JSON.stringify(new Schema(serialized).toJSON())))
  const decoded = rebuilt({ zenClientVersion: '2.4.5', ipPool: { enabled: false } }) as unknown as {
    zenClientVersion: string | { get(): string }
  }
  const value = typeof decoded.zenClientVersion === 'string' ? decoded.zenClientVersion : decoded.zenClientVersion.get()
  assert.equal(value, '2.4.5', 'the second serialization keeps the value')
  // The other half of the fingerprint is not configurable at all.
  const plain = serialized as Record<string, unknown>
  assert.equal('userAgent' in plain, false)
  assert.equal('requestHeaders' in plain, false)
})
