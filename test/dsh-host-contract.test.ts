/**
 * DSH host-contract regression tests (floor: 0.2.2, `engines.dsh`).
 *
 * These pin the SHAPE of the host the plugin must survive, not internal
 * details: a 0.2.2 Loader hands `apply()` a stable volatile reference for the
 * `Config` field marked `.volatile()` and announces saves with
 * `loader/volatile-update`; `SettingsForms` offers `mutate`/`configure` —
 * `register(ns, schema)` and `get(ns)` are gone and must stay gone.
 *
 * The fake below is deliberately minimal — the removed seams throw if touched,
 * so code written against an older protocol fails here instead of silently
 * working in tests and breaking on a real host.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, inject, Config, registeredToolList, type PluginContext } from '../src/index.ts'
import { resolveIpPoolSettings, type AnyIpPoolSection, type IpPoolSettings, type VolatileRef } from '../src/ip-pool-settings/namespace.ts'
import { ModelCatalog } from '../src/adapter/catalog.ts'
import { opencodeUserAgent, disguiseHeaders, deriveRequestIDs } from '../src/adapter/ids.ts'

// These tests exercise registration and settings contracts, not transport or
// the user's on-disk catalog. Real fiber startup is covered by the smoke script.
mock.method(ModelCatalog.prototype, 'start', async () => {})

// `apply()` is the production entry: it installs the real ledger and points the
// catalog/status/sing-box paths at the plugin's state root. Keep every write of
// this file inside a scratch root (src/paths.ts) — a test must never add rows
// to the operator's own 流量统计.
process.env.OC2DSH_HOME = mkdtempSync(join(tmpdir(), 'oc2dsh-host17-'))

/**
 * What cosmokit gives the plugin: a STABLE object whose `get()` returns the
 * current immutable snapshot, so a consumer can hold the reference across
 * saves. `set` stands in for the Loader's commit (not part of the seam), and
 * `reads` counts snapshots taken, so a test can prove the consumer re-reads
 * the reference on every event instead of caching one value.
 */
function volatileRef(initial: AnyIpPoolSection = {}): VolatileRef<IpPoolSettings> & { set(next: AnyIpPoolSection): void; reads: number } {
  let snapshot = resolveIpPoolSettings(initial)
  const ref = {
    reads: 0,
    get() { ref.reads++; return snapshot },
    set(next: AnyIpPoolSection) { snapshot = resolveIpPoolSettings(next) },
  }
  return ref
}

/** A DSH 0.2.2 SettingsForms, with the removed seams made poisonous. */
function settings17() {
  const configureCalls: Array<{ presentation: unknown; owner: unknown }> = []
  const mutations: Array<{ ns: string; ops: unknown }> = []
  const namespaces: Array<{ ns: string; value: unknown }> = []
  return {
    configureCalls,
    mutations,
    namespaces,
    service: {
      describe: () => namespaces,
      mutate: async (ns: string, ops: unknown) => { mutations.push({ ns, ops }) },
      configure: (presentation: unknown, owner?: unknown) => {
        configureCalls.push({ presentation, owner })
        return () => {}
      },
      // Removed before the 0.2.2 floor. If anything still reaches for these, fail loudly.
      get: () => { throw new Error('settings.get(ns) was removed before the 0.2.2 floor') },
      register: () => { throw new Error('settings.register(ns, schema) was removed before the 0.2.2 floor') },
    } as never,
  }
}

/** Records the adapter registrations a host would see. */
function host() {
  const registrations: string[][] = []
  const adapters: unknown[] = []
  const injections: string[][] = []
  const effects: Array<() => void> = []
  const volatileListeners: Array<() => void> = []
  const ipPool = volatileRef({ enabled: false, manual: [] })
  const base: PluginContext = {    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: (providers, adapter) => { registrations.push([...providers]); adapters.push(adapter); return () => {} } },
    on(event, listener) {
      if (event === 'loader/volatile-update') volatileListeners.push(listener as () => void)
      return () => {}
    },
    inject(services, callback) {
      injections.push([...services])
      void callback(base)
      return Promise.resolve()
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
  }
  return { base, registrations, adapters, injections, effects, volatileListeners, ipPool }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))

test('the plugin serves volatile settings nodes and the fiber needs only llm', async () => {
  assert.deepEqual([...inject], ['llm'], 'settings must not gate the fiber: SettingsForms is disabled headless')

  // Config is what DSH 0.2.2 reads to decide what is editable. Each editable
  // surface is its own TOP-LEVEL `.volatile()` node (`ipPool`,
  // `zenClientVersion`, `modelContextWindows`): dsh-settings' volatileForm()
  // selects a node's whole plain schema, and a nested volatile is a
  // schemastery error. None may be a `.transform()` — see the AGENTS.md row on
  // callback-bearing schema nodes.
  const resolved = Config({})
  const ipPool = resolved.ipPool as unknown as { get(): unknown }
  assert.equal(typeof ipPool.get, 'function', 'ipPool is a volatile reference')
  assert.equal(typeof (resolved.zenClientVersion as unknown as { get(): unknown }).get, 'function', 'zenClientVersion is a volatile reference')
  assert.equal(typeof (resolved.modelContextWindows as unknown as { get(): unknown }).get, 'function', 'modelContextWindows is a volatile reference')
})

test('a 0.2.2-shaped host registers the provider and claims its own settings page', async () => {
  const h = host()
  const s = settings17()
  h.base.settings = s.service

  apply(h.base, { ...Config({}), ipPool: h.ipPool })
  await settle()

  assert.deepEqual(h.registrations, [['oc2dsh']], 'exactly one route, and it needed no settings API')
  assert.deepEqual(s.configureCalls.map((c) => c.presentation), [{ auto: false }], 'the IP 池 card is served by this plugin')
  assert.ok(h.injections.some((list) => list.includes('settings')), 'settings is requested on demand, not up front')
  assert.equal(h.volatileListeners.length, 1, 'one live-update listener')
})

test('a settings save reaches the pool through loader/volatile-update', async () => {
  const h = host()
  const s = settings17()
  h.base.settings = s.service

  apply(h.base, { ...Config({}), ipPool: h.ipPool })
  await settle()
  assert.equal(h.volatileListeners.length, 1)
  const before = h.ipPool.reads

  // A save: commit into the same reference, then announce — the Loader's order.
  // `enabled` stays false so this stays hermetic: the assembled runtime installs
  // a global dispatcher and a refresh loop, which is covered with the assemble
  // seam in ip-pool-apply.test.ts rather than here.
  h.ipPool.set({ enabled: false, manual: ['http://10.0.0.1:3128'] })
  h.volatileListeners[0]!()
  await settle()

  assert.ok(h.ipPool.reads > before, 'the handler re-reads the reference instead of caching a snapshot')
})

test('a headless composition with no settings service at all still registers', async () => {
  const h = host()
  delete h.base.settings
  apply(h.base, { ...Config({}), ipPool: h.ipPool })
  await settle()
  assert.deepEqual(h.registrations, [['oc2dsh']])
})

test('an inject that never fires its callback does not block the route', async () => {
  const h = host()
  h.base.inject = () => Promise.resolve()
  apply(h.base, { ...Config({}), ipPool: h.ipPool })
  await settle()
  assert.deepEqual(h.registrations, [['oc2dsh']])
})


test('plugin entry reads the committed client version live and releases its reader on unload', async () => {
  const h = host()
  let value = '2.4.4'
  apply(h.base, { ...Config({}), ipPool: h.ipPool, zenClientVersion: { get: () => value } })
  try {
    assert.equal(opencodeUserAgent(), 'opencode/latest/2.4.4/cli')
    value = '2.5.0'
    assert.equal(opencodeUserAgent(), 'opencode/latest/2.5.0/cli')
    assert.equal(disguiseHeaders(deriveRequestIDs([]))['x-opencode-client'], 'cli', 'the client flag is plugin-owned')
    assert.equal(disguiseHeaders(deriveRequestIDs([]))['user-agent'], 'opencode/latest/2.5.0/cli')
  } finally { for (const dispose of h.effects) dispose() }
  value = '9.9.9'
  assert.match(opencodeUserAgent(), /^opencode\/latest\/\d+\.\d+\.\d+\/cli$/)
})

test('the modelContextWindows node reaches resolveModel live', async () => {
  const h = host()
  let value: Record<string, number> = { 'big-pickle': 1048576 }
  apply(h.base, { ...Config({}), ipPool: h.ipPool, modelContextWindows: { get: () => value } })
  await settle()

  const adapter = h.adapters[0] as {
    resolveModel(provider: string, model: string): { context: { contextWindow: number } }
  }
  assert.ok(adapter !== undefined, 'the adapter was registered')
  // No models.dev metadata in this fake (start() is mocked), so the override
  // is the only source — it must apply even while metadata is silent.
  assert.equal(adapter.resolveModel('oc2dsh', 'big-pickle').context.contextWindow, 1048576)

  // A save commits into the same reference; the next resolution reads it
  // without reinstalling the adapter.
  value = { 'big-pickle': 200000 }
  assert.equal(adapter.resolveModel('oc2dsh', 'big-pickle').context.contextWindow, 200000)

  // Clearing the override falls back to the shipped default (no metadata).
  value = {}
  assert.equal(adapter.resolveModel('oc2dsh', 'big-pickle').context.contextWindow, 262144)
})

test('the registry read walks to the first seam that answers', () => {
  const calls: string[] = []
  const answer = (seam: string) => (): Array<{ name: string; description: string }> => {
    calls.push(seam)
    // Outside a turn `schemas()` answers empty, which must not end the walk.
    return seam === 'schemas' ? [] : [{ name: 'read', description: 'read a file' }]
  }
  const rows = registeredToolList({ schemas: answer('schemas'), getAll: answer('getAll') })
  assert.deepEqual(calls, ['schemas', 'getAll'])
  assert.deepEqual(rows, [{ name: 'read', description: 'read a file' }])

  // A host that only knows names still lists them, without text.
  const names = registeredToolList({ names: () => ({ known: new Set(['read', 'write']) }) })
  assert.deepEqual(names, [{ name: 'read', description: '' }, { name: 'write', description: '' }])

  // Nothing readable and nothing throwing still answers [].
  assert.deepEqual(registeredToolList({ schemas: () => { throw new Error('no root') } }), [])
})
