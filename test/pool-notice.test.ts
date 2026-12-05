/**
 * The stats modal's "no exit carries traffic" sentence: which of the three
 * faults it names, and on what evidence. The bug this covers: the copy claimed
 * "the switch is on" from a runtime flag, so a host whose pool was never
 * switched on (or whose switch was never saved) read as an assembly failure
 * pointing at `pool.wiringError`, a field only the synchronous wiring fills.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { poolOffNotice, type PoolNoticeTranslate } from '../src/client/pool-notice.ts'
import { en, zh } from '../src/client/locales.ts'
import type { PoolStatusView, TokenTotalsView } from '../src/client/types.ts'

const tokens: TokenTotalsView = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
}

/** A minimal /status view; every case below overrides what it is about. */
const view = (over: Partial<PoolStatusView> = {}): PoolStatusView => ({
  enabled: false,
  runtimeReady: false,
  deferredReason: '',
  total: 0,
  bySource: { manual: 0, subscription: 0, goproxy: 0 },
  availableTotal: 0,
  poolSize: 20,
  pinned: null,
  proxyHosts: [],
  exits: [],
  prober: { queued: 0, inFlight: 0, enqueued: 0, completed: 0 },
  subscription: null,
  direct: { requests: 0, tokens },
  at: 0,
  ...over,
})

/** The host's translator over one dictionary, with `{name}` interpolation. */
const translate = (dict: Record<string, string>): PoolNoticeTranslate =>
  (key, params) => (dict[key] ?? key).replace(/\{(\w+)\}/g, (_m, name: string) => String(params?.[name] ?? ''))

const tZh = translate(zh as Record<string, string>)
const tEn = translate(en as Record<string, string>)

test('the saved switch being off is reported as off, never as a failed assembly', () => {
  const text = poolOffNotice(view({ settingsEnabled: false, runtimeReady: false }), tZh)
  assert.equal(text, zh.statsPoolOff)
  assert.doesNotMatch(text, /装配|wiringError/)
})

test('a switch that is on but has no runtime names the assembly cause and the log', () => {
  const text = poolOffNotice(view({
    settingsEnabled: true,
    runtimeReady: false,
    assemblyError: 'Error: undici unavailable',
  }), tZh)
  assert.match(text, /已打开/)
  assert.match(text, /undici unavailable/)
  assert.match(text, /logs\/oc2dsh\.log/, 'points at the file that always has a record')
  assert.doesNotMatch(text, /wiringError/)
})

test('an assembly with no recorded cause says so instead of inventing one', () => {
  const text = poolOffNotice(view({ settingsEnabled: true, runtimeReady: false }), tZh)
  assert.match(text, new RegExp(zh.statsPoolNoError))
})

test('a yielding installer keeps the 退避 sentence, whatever the switch says', () => {
  const text = poolOffNotice(view({
    settingsEnabled: true,
    runtimeReady: true,
    deferredReason: 'owned by "ProxyAgent"',
  }), tZh)
  assert.equal(text, zh.statsPoolDeferred.replace('{reason}', 'owned by "ProxyAgent"'))
})

test('an older host snapshot without settingsEnabled still reads honestly', () => {
  // No settingsEnabled and no runtime: the old behaviour was "switch is on but
  // never assembled"; it must not claim a cause it does not have.
  const text = poolOffNotice(view({ runtimeReady: false }), tZh)
  assert.match(text, new RegExp(zh.statsPoolNoError))
  // A live runtime that simply is not enabled keeps the plain off sentence.
  assert.equal(poolOffNotice(view({ runtimeReady: true, enabled: false }), tZh), zh.statsPoolOff)
})

test('the English dictionary carries the same three faults', () => {
  const text = poolOffNotice(view({ settingsEnabled: true, runtimeReady: false }), tEn)
  assert.match(text, /never assembled/)
  assert.match(text, /logs\/oc2dsh\.log/)
})
