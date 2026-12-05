/**
 * IP-5 live-apply tests: the apply controller over the DSH 0.2.2 settings
 * model — a stable volatile reference plus `loader/volatile-update` instead of
 * the older `ctx.settings.register()/watch()` scope. Boot-time enable,
 * event-driven reconfigure (enabled flip included) and the section-shape
 * mapping from either layer's spelling. The real startIpPool is replaced
 * through the assemble seam, so no undici or global dispatcher is ever
 * installed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyIpPoolSettings, type AssembleIpPool } from '../src/ip-pool-settings/apply.ts'
import { IP_POOL_NAMESPACE, resolveIpPoolSettings, type AnyIpPoolSection, type IpPoolSettings, type VolatileRef } from '../src/ip-pool-settings/namespace.ts'
import { IP_POOL_BRIDGE_PREFIX } from '../src/ip-pool-settings/bridge.ts'
import { resolveConfig, type OrdinaryPluginConfig } from '../src/config.ts'
import type { PluginContext } from '../src/index.ts'
import { UsageStore } from '../src/pool/usage-store.ts'

/** Recorded assembly + reconfigure calls (reset per test). */
let starts: Array<{ config: Record<string, unknown> }> = []
let reconfigures: Array<Record<string, unknown>> = []

function resetCalls(): void {
  starts = []
  reconfigures = []
}

/** Test assembly seam: a runtime face with just what apply.ts touches. */
const assemble: AssembleIpPool = async (config) => {
  const runtime = {
    pool: { snapshot: () => ({ total: 1 }), list: () => [], has: () => true, get: () => undefined },
    installer: { enabled: false, install() { this.enabled = true }, disable() { this.enabled = false }, dispose() {} },
    prober: { stats: { queued: 0, inFlight: 0, enqueued: 0, completed: 0 }, setMaxConcurrent() {} },
    subscriptions: null,
    reconfigure: async (next: Record<string, unknown>) => { reconfigures.push(next) },
    probeAll: async () => 0,
    probeExit: async () => 1,
    refreshSubscriptions: async () => {},
    dispose: async () => {},
  }
  starts.push({ config: config as Record<string, unknown> })
  return runtime as never
}

/** The ordinary half of a config, as the Loader would resolve it. */
const ordinary = (over: Partial<OrdinaryPluginConfig> = {}): OrdinaryPluginConfig =>
  resolveConfig({ ...over } as never)

/**
 * A DSH 0.2.2-shaped host: the Loader hands `apply()` a stable volatile
 * reference, commits a settings save into it, and announces it with
 * `loader/volatile-update`. No `register`, no `watch` — the 0.2.2 contract.
 */
function makeVolatileHost(initial?: AnyIpPoolSection) {
  let current: IpPoolSettings = resolveIpPoolSettings(initial)
  const listeners = new Set<() => void>()
  const ref: VolatileRef<IpPoolSettings> = { get: () => current }

  const ctx: PluginContext = {
    logger: { info() {}, warn() {}, error() {} },
    on(event: string, listener: () => void) {
      assert.equal(event, 'loader/volatile-update')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  return {
    ctx,
    ref,
    get value(): IpPoolSettings { return current },
    /** Simulate a settings-page save: commit into the ref, then announce. */
    commit(next: AnyIpPoolSection): void {
      current = resolveIpPoolSettings({ ...current, ...next })
      for (const listener of [...listeners]) listener()
    },
  }
}

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))

test('edits during pool startup share one runtime and apply the latest value', async () => {
  const host = makeVolatileHost({ enabled: true })
  let release = (): void => {}
  const gate = new Promise<void>((done) => { release = done })
  let starts = 0
  const applied: unknown[] = []
  applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble: async () => {
    starts++
    await gate
    return { reconfigure: async (config: unknown) => { applied.push(config) }, dispose: async () => {} } as never
  } })
  host.commit({ enabled: true, manual: ['http://127.0.0.1:7897'] })
  host.commit({ enabled: false })
  release()
  await tick()
  assert.equal(starts, 1)
  assert.ok(applied.length > 0)
  for (const config of applied as Array<{ ipPool: { enabled: boolean; manual: string[] } }>) {
    assert.equal(config.ipPool.enabled, false)
    assert.deepEqual(config.ipPool.manual, ['http://127.0.0.1:7897'])
  }
})

test('unloading while the pool starts disposes the late runtime', async () => {
  const host = makeVolatileHost({ enabled: true })
  const effects: Array<() => void> = []
  host.ctx.effect = (fn) => { effects.push(fn()) }
  let release = (): void => {}
  const gate = new Promise<void>((done) => { release = done })
  let disposed = false
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble: async () => {
    await gate
    return { reconfigure: async () => { assert.fail('a disposed plugin must not reconfigure') }, dispose: async () => { disposed = true } } as never
  } })
  for (const dispose of effects) dispose()
  release()
  await tick()
  assert.equal(disposed, true)
  assert.equal(controller.runtime, null)
})

test('the served namespace is the Loader entry id, not a hand-registered "ip-pool"', () => {
  assert.equal(IP_POOL_NAMESPACE, 'oc2dsh')
})

test('a failed assembly is recorded, logged at error level, and cleared by the next success', async () => {
  const host = makeVolatileHost({ enabled: false })
  const notices: Array<{ message: string; at: number }> = []
  const errorLines: string[] = []
  host.ctx.logger.error = (...args: unknown[]) => { errorLines.push(args.join(' ')) }
  let attempt = 0
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, {
    assemble: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('no undici here')
      return { reconfigure: async () => {}, dispose: async () => {} } as never
    },
    onAssemblyError: (error) => { notices.push(error) },
  })

  host.commit({ enabled: true })
  await tick()
  const failure = controller.lastAssemblyError()
  assert.equal(controller.runtime, null)
  assert.ok(failure !== null, 'the reason must outlive the rejected promise')
  assert.match(failure.message, /no undici here/)
  assert.equal(notices.length, 1, 'the status writer hears about it immediately')
  assert.ok(errorLines.some((line) => line.includes('ip pool start failed')), 'error, not warn')

  // A second commit retries (the failed attempt released `starting`), and the
  // successful one retires the record — otherwise a recovered pool keeps
  // reading as broken.
  host.commit({ enabled: true })
  await tick()
  assert.notEqual(controller.runtime, null)
  assert.equal(controller.lastAssemblyError(), null)
})

test('an assemble that returns null is recorded instead of leaving the switch silently on', async () => {
  const host = makeVolatileHost({ enabled: true })
  const notices: Array<{ message: string }> = []
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, {
    assemble: async () => null,
    onAssemblyError: (error) => { notices.push(error) },
  })
  await tick()
  assert.equal(controller.runtime, null)
  assert.match(controller.lastAssemblyError()?.message ?? '', /returned no runtime/)
  assert.equal(notices.length, 1)
})

test('disabled at boot: nothing assembles', async () => {
  resetCalls()
  const host = makeVolatileHost()
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  await tick(20)
  assert.equal(starts.length, 0)
  assert.equal(controller.runtime, null)
})

test('boot-enabled: runtime assembles once from the resolved volatile value', async () => {
  resetCalls()
  const host = makeVolatileHost({ enabled: true, manual: ['http://1.1.1.1:1'] })
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  await tick(30)
  assert.equal(starts.length, 1)
  assert.ok(controller.runtime !== null)
  const passed = starts[0]!.config as { ipPool?: { manual?: string[] } }
  assert.deepEqual(passed.ipPool?.manual, ['http://1.1.1.1:1'])
})

test('a persisted enabled:true assembles at boot even with a disabled entry config', async () => {
  // The volatile reference carries the persisted enabled fact; reading only
  // the entry config would strand the pool until the next save.
  resetCalls()
  const host = makeVolatileHost({ enabled: true })
  applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  await tick(30)
  assert.equal(starts.length, 1)
})

test('settings-page enable: volatile-update assembles, later commits reconfigure live', async () => {
  resetCalls()
  const host = makeVolatileHost()
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  await tick(10)
  assert.equal(starts.length, 0)

  host.commit({ enabled: true, manual: ['http://2.2.2.2:2'], maxConcurrentProbes: 5 })
  await tick(30)
  assert.equal(starts.length, 1, 'enable commit assembles the runtime')
  assert.ok(controller.runtime !== null)

  // A later commit (no enable flip) goes through reconfigure, never re-assembles.
  const before = starts.length
  host.commit({ pinnedExitId: 'http://127.0.0.1:7897', pinnedStrict: true })
  await tick(30)
  assert.equal(starts.length, before, 'no re-assembly without an enable flip')
  assert.equal(reconfigures.length, 2)
  const applied = reconfigures[1]!.ipPool as Record<string, unknown>
  assert.equal(applied.pinnedExitId, 'http://127.0.0.1:7897')
  assert.equal(applied.pinnedStrict, true)
})

test('every field the runtime reads survives the settings->config round trip', async () => {
  // Reconfigure consumes this shape, so a field dropped by toIpPoolConfig()
  // resets to its default on every commit — silently, and only in adapter
  // mode, which is the shipped default.
  resetCalls()
  const host = makeVolatileHost()
  applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  host.commit({
    enabled: true,
    maxConcurrentProbes: 7,
    localFallback: true,
    localIpFamily: 'ipv6',
    subscription: { urls: ['https://x/y'], refreshMs: 60_000 },
  })
  await tick(30)
  const applied = starts[0]!.config.ipPool as Record<string, unknown>
  assert.equal(applied.maxConcurrentProbes, 7, 'probe concurrency must reach the runtime')
  assert.equal(applied.localFallback, true, '本地出口兜底 must reach the runtime (it decides what a pool miss means)')
  assert.equal(applied.localIpFamily, 'ipv6', '本机出口协议族 must reach the runtime (it decides which family the local egress dials)')
  // The commit names no UA, so this is the schema DEFAULT reaching the runtime
  // (the literal ages with the airport's floor; see DEFAULT_SUBSCRIPTION_USER_AGENT).
  assert.deepEqual(applied.subscription, { refreshMs: 60_000, userAgent: 'clash-verge/v2.4.2' }, 'subscription interval + fetch UA must reach the runtime')
  assert.deepEqual(applied.subscriptions, ['https://x/y'])
})

test('subscription urls from the settings shape flow into the config assembly', async () => {
  resetCalls()
  const host = makeVolatileHost()
  applyIpPoolSettings(host.ctx, ordinary(), () => host.ref.get(), host.ctx.logger, { assemble })
  host.commit({ enabled: true, subscription: { urls: ['https://x/y'] } })
  await tick(30)
  assert.equal(starts.length, 1)
  const passed = starts[0]!.config as { ipPool?: { subscriptions?: string[] } }
  assert.deepEqual(passed.ipPool?.subscriptions, ['https://x/y'])
})

test('an absent volatile reference degrades to defaults instead of throwing', async () => {
  // A host predating the `Config` export hands over no reference at all.
  resetCalls()
  const host = makeVolatileHost()
  const controller = applyIpPoolSettings(host.ctx, ordinary(), () => undefined, host.ctx.logger, { assemble })
  await tick(20)
  assert.equal(controller.settings().enabled, false)
  assert.equal(starts.length, 0)
})

/** A host `connection` service that admits every request (cookie present). */
const admitAll = { requestRejection: () => undefined }

test('the settings page is claimed lazily and never gates the fiber', async () => {
  // `settings` stays out of `inject`: SettingsForms needs a profileContext and
  // ships disabled headless, so demanding it up front would keep the provider
  // route from ever activating. configure({ auto: false }) is requested on
  // demand.
  resetCalls()
  const configureCalls: Array<unknown> = []
  const injections: string[][] = []
  const host = makeVolatileHost()
  const ctx: PluginContext = {
    logger: { info() {}, warn() {}, error() {} },
    on: host.ctx.on,
    inject(services, callback) {
      injections.push([...services])
      if (services.includes('settings')) {
        callback({
          logger: { info() {}, warn() {}, error() {} },
          settings: { configure: (presentation: unknown) => { configureCalls.push(presentation); return () => {} } },
        })
      }
    },
  }
  applyIpPoolSettings(ctx, ordinary(), () => undefined, ctx.logger, { assemble })
  await tick(10)
  assert.ok(injections.some((list) => list.includes('settings')), 'settings is requested on demand')
  assert.equal(injections.some((list) => list.includes('webServer')), true, 'webServer is still requested for the bridge')
  assert.deepEqual(configureCalls, [{ auto: false }], 'the plugin serves its own IP 池 card')
})

test('the bridge wires the modal 固定 button into the plugin\'s own settings namespace', async () => {
  // The stats modal is mounted on the sidebar footer, outside any settings
  // form, so it has no ConfigForm to mutate through: its 固定 button rides the
  // bridge, and the host side of that route has to write `pinnedExitId` into
  // THIS plugin's namespace with the field-name-prefixed path the card uses.
  resetCalls()
  const mutations: Array<{ ns: string; ops: unknown }> = []
  const pinCalls: string[] = []
  const routes: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown, peer?: unknown) => Promise<void> }> = []
  const host = makeVolatileHost({ enabled: true })
  const runtimeAssemble: AssembleIpPool = async () => ({
    pool: {
      snapshot: () => ({ total: 2, pinned: '' }),
      list: () => [],
      has: () => true,
      // A row with measured facts: the pin path then skips the protocol probe
      // (it only examines rows nobody has verified yet).
      get: () => ({
        id: '127.0.0.1:30005',
        protocol: 'socks5',
        source: 'subscription',
        pinned: false,
        exitIP: '1.1.1.1',
        exitLocation: 'HK Central',
        latencyMs: 12,
        quality: 'S',
        addedAt: 0,
      }),
      pinnedId: '',
      pin: (id: string) => { pinCalls.push(id); return true },
      unpin: () => { pinCalls.push('') },
      pinLocal: () => { pinCalls.push('local') },
      demoteToTail: () => true,
    },
    installer: { enabled: true, install() {}, disable() {}, dispose() {} },
    prober: { stats: { queued: 0, inFlight: 0, enqueued: 0, completed: 0 }, setMaxConcurrent() {} },
    subscriptions: null,
    reconfigure: async () => {},
    probeAll: async () => 0,
    probeExit: async () => 1,
    refreshSubscriptions: async () => {},
    dispose: async () => {},
  }) as never
  const ctx: PluginContext = {
    logger: { info() {}, warn() {}, error() {} },
    on: host.ctx.on,
    inject(services, callback) {
      const logger = { info() {}, warn() {}, error() {} }
      if (services.includes('settings')) {
        callback({
          logger,
          settings: {
            configure: () => () => {},
            mutate: async (ns: string, ops: unknown) => { mutations.push({ ns, ops }) },
          },
        })
      }
      if (services.includes('webServer')) {
        callback({
          logger,
          webServer: { register: (route: never) => { routes.push(route); return () => {} } },
        })
      }
      if (services.includes('connection')) callback({ logger, connection: admitAll } as never)
    },
  }
  applyIpPoolSettings(ctx, ordinary(), () => host.ref.get(), ctx.logger, { assemble: runtimeAssemble })
  await tick(30)

  const exitRoute = routes.find((route) => route.path === `${IP_POOL_BRIDGE_PREFIX}/exit`)
  assert.ok(exitRoute, 'the /exit route is mounted with the rest of the bridge')

  let written: { status?: number; body?: unknown } = {}
  const res = {
    writeHead(status: number) { written.status = status },
    end(body: string) { written.body = JSON.parse(body) },
  }
  const post = (body: unknown): unknown => ({
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3080' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  })
  await exitRoute.handler(post({ action: 'pin', exitId: '127.0.0.1:30033' }), res)
  assert.equal(written.status, 200)
  assert.equal((written.body as { ok: boolean }).ok, true)
  assert.deepEqual(mutations, [
    { ns: IP_POOL_NAMESPACE, ops: [{ op: 'set', path: ['ipPool', 'pinnedExitId'], value: '127.0.0.1:30033' }] },
  ], 'the write lands in this entry, on the same path the settings card writes')
  assert.deepEqual(pinCalls, ['127.0.0.1:30033'], 'and the live pool is pinned in the same request')

  // Unpin is the unset spelling, so no stored empty string shadows the default.
  written = {}
  await exitRoute.handler(post({ action: 'unpin' }), res)
  assert.deepEqual(mutations[1], {
    ns: IP_POOL_NAMESPACE,
    ops: [{ op: 'unset', path: ['ipPool', 'pinnedExitId'] }],
  })
})

test('the bridge wires the 清空 button to the same ledger the adapter writes', async () => {
  // Totals age out after 90 days (USAGE_RETENTION_DAYS), so the 流量 tab ships
  // a 清空 button. The route has to reach the SAME store (index.ts owns the
  // singleton) and it must work with the pool OFF — the ledger records every
  // request regardless.
  resetCalls()
  const dir = mkdtempSync(join(tmpdir(), 'apply-usage-clear-'))
  const usagePath = join(dir, 'usage.json')
  const store = new UsageStore({ path: usagePath, flushMs: 0 })
  store.record('local', { inputTokens: 9, outputTokens: 4 }, { session: 'ses_hi', label: 'hi' })
  await store.flush()
  const routes: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown, peer?: unknown) => Promise<void> }> = []
  const host = makeVolatileHost({ enabled: false })
  const ctx: PluginContext = {
    logger: { info() {}, warn() {}, error() {} },
    on: host.ctx.on,
    inject(services, callback) {
      if (services.includes('webServer')) {
        callback({
          logger: { info() {}, warn() {}, error() {} },
          webServer: { register: (route: never) => { routes.push(route); return () => {} } },
        })
      }
      if (services.includes('connection')) callback({ logger: { info() {}, warn() {}, error() {} }, connection: admitAll } as never)
    },
  }
  try {
    applyIpPoolSettings(ctx, ordinary(), () => host.ref.get(), ctx.logger, { usage: store })
    await tick(30)

    const usageRoute = routes.find((route) => route.path === `${IP_POOL_BRIDGE_PREFIX}/usage`)
    assert.ok(usageRoute, 'the /usage route is mounted with the rest of the bridge')

    let written: { status?: number; body?: unknown } = {}
    const res = {
      writeHead(status: number) { written.status = status },
      end(body: string) { written.body = JSON.parse(body) },
    }
    const post = (body: unknown): unknown => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3080' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    })
    await usageRoute.handler(post({ action: 'reset' }), res)
    assert.equal(written.status, 200)
    assert.deepEqual(written.body, { ok: true, value: { cleared: true } })
    assert.equal(store.totals().requests, 0, 'the modal cleared the live ledger')
    assert.equal((JSON.parse(readFileSync(usagePath, 'utf8')) as { totals: { requests: number } }).totals.requests, 0, 'and the clear is on disk')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge routes answer with the host connection fence, and 403 without it', async () => {
  resetCalls()
  const routes: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown, peer?: unknown) => Promise<void> }> = []
  const host = makeVolatileHost({ enabled: false })
  let deliverConnection: ((service: unknown) => void) | undefined
  const logger = { info() {}, warn() {}, error() {} }
  const ctx: PluginContext = {
    logger,
    on: host.ctx.on,
    inject(services, callback) {
      if (services.includes('webServer')) {
        callback({ logger, webServer: { register: (route: never) => { routes.push(route); return () => {} } } })
      }
      if (services.includes('connection')) deliverConnection = (service) => callback({ logger, connection: service } as never)
    },
  }
  applyIpPoolSettings(ctx, ordinary(), () => host.ref.get(), ctx.logger, {})
  await tick(10)
  const status = routes.find((route) => route.path === `${IP_POOL_BRIDGE_PREFIX}/status`)!
  assert.ok(deliverConnection, 'the connection service is requested')
  const call = async (peer?: unknown): Promise<{ status?: number; body?: unknown }> => {
    const written: { status?: number; body?: unknown } = {}
    await status.handler(
      { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } },
      { writeHead(code: number) { written.status = code }, end(body: string) { written.body = JSON.parse(body) } },
      peer,
    )
    return written
  }
  assert.equal((await call()).status, 403, 'no connection service yet: fail closed')
  // The 0.2.3 webserver authenticates the route itself and hands the admitted
  // peer to the handler: that peer is the proof, no fence is consulted.
  assert.equal((await call({})).status, 200, 'the host-admitted peer is the proof')
  assert.equal((await call(undefined)).status, 403, 'without a peer and without a fence the request is refused')
  const seen: unknown[] = []
  deliverConnection!({ requestRejection: (req: unknown) => { seen.push(req); return 401 } })
  const refused = await call()
  assert.equal(refused.status, 401, 'a request without the login cookie is refused')
  assert.deepEqual(refused.body, { error: 'unauthorized' })
  assert.equal(seen.length, 1, 'the fence saw the raw request')
  deliverConnection!(admitAll)
  assert.equal((await call()).status, 200, 'an authenticated request reaches the handler')

  // 0.2.3 dropped `requestRejection` from the connection service; a fence that
  // only answers `admit` must still authenticate the caller.
  const admitted: unknown[] = []
  deliverConnection!({
    admit: (request: unknown) => { admitted.push(request); return { peer: {} } },
  })
  assert.equal((await call()).status, 200, 'the admit-only fence admits the cookie holder')
  assert.equal(admitted.length, 1, 'the current fence was asked')
  assert.deepEqual(
    (admitted[0] as { transport?: string }).transport,
    'http',
    'admit() gets the host request shape, not the raw node request',
  )
  deliverConnection!({ admit: () => ({ rejection: 401 }) })
  assert.equal((await call()).status, 401, 'the admit-only fence can refuse with 401')
  deliverConnection!({ admit: () => undefined })
  assert.equal((await call()).status, 403, 'an empty verdict fails closed')
})
