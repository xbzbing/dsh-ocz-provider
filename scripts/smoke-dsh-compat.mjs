#!/usr/bin/env node
// Usage: node scripts/smoke-dsh-compat.mjs <installed @deepseek-ai/dsh directory>
// Uses the installed host's real module loader, Cordis fibers and SlotCore.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const host = resolve(process.argv[2] ?? '')
const hostRequire = createRequire(join(host, 'package.json'))
const hostImport = async (name) => import(pathToFileURL(hostRequire.resolve(name)).href)
const { Context, Service } = await hostImport('@deepseek-ai/cordis')
const pluginRequireEarly = createRequire(new URL('../package.json', import.meta.url))
// Hosts from 0.2.2 ship browser packages as bundles only; their slot core is
// then taken from this checkout's dev dependency and reported as such.
let slotsSource = 'host'
const { SlotCore } = await hostImport('@deepseek-ai/dsh-client-ui-slots').then((module) => {
  if (typeof module.SlotCore !== 'function') throw new Error('host ships no Node SlotCore export')
  return module
}).catch(async () => {
  slotsSource = 'plugin devDependency (host ships no dsh-client-ui-slots)'
  return import(pathToFileURL(pluginRequireEarly.resolve('@deepseek-ai/dsh-client-ui-slots')).href)
})
const { default: HostSchema } = await hostImport('@deepseek-ai/schemastery')
const { createVolatile, updateVolatile } = await hostImport('@deepseek-ai/cosmokit')
const { LlmRuntime } = await hostImport('@deepseek-ai/dsh-llm')
const pluginRoot = new URL('../', import.meta.url)
const pluginRequire = createRequire(new URL('package.json', pluginRoot))
const pkg = JSON.parse(readFileSync(new URL('package.json', pluginRoot), 'utf8'))
// lib/ is gitignored: the smoke test drives a real bundle, so it needs the build.
if (!existsSync(new URL('lib/index.js', pluginRoot))) {
  console.error('lib/ is not built — run `pnpm build` first')
  process.exit(2)
}
const bundle = readFileSync(new URL('lib/client.js', pluginRoot), 'utf8')
const loaderPath = hostRequire.resolve('@deepseek-ai/dsh-client-modules/client')
let modulesExports
runInNewContext(readFileSync(loaderPath, 'utf8'), {
  window: { __ModuleLoader__: { load: ({ factory }) => {
    modulesExports = factory(() => { throw new Error('unexpected loader external') })
  } } },
})
const target = { mode: 'queue', pendingQueue: [], load(row) { this.pendingQueue.push(row) } }
const ui = '@deepseek-ai/dsh-client-ui-primitives'
const declarations = [{ id: pkg.name, inject: pkg.dsh.client.inject, external: pkg.dsh.client.external },
  ...pkg.dsh.client.inject.map((id) => ({ id }))]
const manifest = {
  rev: 'smoke', plugins: [],
  modules: declarations.map((row) => ({ ...row, rev: 'smoke', url: row.id, initialUrl: row.id, inject: row.inject ?? [], external: row.external ?? [], isolation: { script: false, style: false } })),
}
// 0.2.3 hosts take `staticModules` as bundle registrations ({id, factory}); the
// 0.2.2 shape was a bare id→exports map.
const modules = new modulesExports.ClientModuleSystem({
  manifest, registrationTarget: target, bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: modulesExports },
  staticModules: [
    { id: 'react', factory: () => pluginRequire('react') },
    { id: 'react/jsx-runtime', factory: () => pluginRequire('react/jsx-runtime') },
    { id: ui, factory: () => ({ IconChevronDownOutline14: () => null }) },
  ],
  loadBundle: async (id) => {
    if (id === pkg.name) runInNewContext(bundle, { window: { __ModuleLoader__: target }, console })
    else target.load({ id, factory: () => ({}) })
  },
})
const client = await modules.import(pkg.name)
assert.deepEqual(Array.from(client.inject), ['slots', 'locale'])
const ctx = new Context()
const core = new SlotCore()
core.register({ name: 'root', children: {
  'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
  'settings.section': { kind: 'list', scope: 'root' },
  'settings.section.icon': { kind: 'list', scope: 'root' },
} }, () => null)
class Slots extends Service {
  constructor(ctx, core) { super(ctx, 'slots'); this.core = core }
  spec(name) { return this.core.specDynamic(name) }
  register(options, component) { return this.core.register(options, component) }
  inject(name, callback) {
    if (this.core.specDynamic(name) === undefined) return () => {}
    return this.ctx.effect(callback)
  }
}
new Slots(ctx, core)
ctx.reflect.provide('locale', { register: () => () => {}, bind: () => (key) => key })
class ConfigForms extends Service {
  constructor(ctx) { super(ctx, 'configForms') }
  // the bundle-config card binds this controller itself (the slot's render
  // site supplies no form), so the read face is part of the fixture contract.
  get(ns) { return { settings: () => ({ enabled: false }) } }
  whileServed(names, register) {
    assert.deepEqual(Array.from(names), ['oc2dsh'])
    return register(new Set(names))
  }
}
new ConfigForms(ctx)
// A plugin injecting the absent `settingsScope` service must stay PENDING —
// that is the boot blocker this check pins down.
const old = ctx.plugin({ inject: ['slots', 'locale', 'settingsScope'], apply() {} })
await old.await()
assert.equal(old.state, 0, 'old client must remain PENDING without settingsScope')
const current = ctx.plugin(client)
await current.await()
assert.equal(current.state, 2, 'adapted client must become ACTIVE')
assert.equal(core.entriesOfSlot('plugins.bundle.config').length, 2)
assert.equal(core.entriesOfSlot('settings.section').length, 1)
assert.equal(core.entriesOfSlot('settings.section.icon').length, 1)

const withoutForms = new Context()
new Slots(withoutForms, core)
withoutForms.reflect.provide('locale', { register: () => () => {}, bind: () => (key) => key })
const ungated = withoutForms.plugin(client)
await ungated.await()
assert.equal(ungated.state, 2, 'an absent optional configForms service must not block the client')
await withoutForms.fiber.dispose()

// The dev dependency is the actual 0.1.7 SlotCore, whose plugin page uses
// a list entry rather than 0.2's keyed installed-bundle row.
const { SlotCore: LegacySlotCore } = await import(pathToFileURL(pluginRequire.resolve('@deepseek-ai/dsh-client-ui-slots')).href)
const legacyCore = new LegacySlotCore()
legacyCore.register({ name: 'root', children: { 'plugins.item': { kind: 'list', scope: 'root' } } }, () => null)
const legacyContext = new Context()
new Slots(legacyContext, legacyCore)
new ConfigForms(legacyContext)
legacyContext.reflect.provide('locale', { register: () => () => {}, bind: () => (key) => key })
const legacy = legacyContext.plugin(client)
await legacy.await()
assert.equal(legacy.state, 2)
assert.equal(legacyCore.entriesOfSlot('plugins.item').length, 1)
await legacyContext.fiber.dispose()
assert.equal(legacyCore.entriesOfSlot('plugins.item').length, 0)

const entry = await import(new URL('lib/index.js', pluginRoot))
const schema = new HostSchema(JSON.parse(JSON.stringify(entry.Config.toJSON())))
// The settings FORM path, against the real host: dsh-settings' volatileForm()
// rebuilds the form schema from Config.toJSON(), and the browser rehydrates that
// second serialization before validating a draft. A `.transform()` in Config
// keeps its callback through the first toJSON() but loses it on the rebuild, so
// the rehydrated node throws "callback is not a function", decode() returns
// undefined and the configuration card stays loading forever.
// Guard: the host must derive a form, and the rehydrated form must validate.
const settingsSchema = await import(pathToFileURL(join(dirname(hostRequire.resolve('@deepseek-ai/dsh-settings')), 'types/schema.js')).href)
const form = settingsSchema.volatileForm(schema)
assert.ok(form !== undefined, 'the host derives a live settings form for this entry')
const rehydrated = new HostSchema(JSON.parse(JSON.stringify(form.toJSON())))
for (const draft of [
  { requestHeaders: {}, modelContextWindows: {}, ipPool: { enabled: false } },
  {
    requestHeaders: { 'User-Agent': 'host-form-test' },
    modelContextWindows: { 'big-pickle': 1048576 },
    ipPool: { enabled: false, manual: ['http://127.0.0.1:7897'] },
  },
]) {
  assert.doesNotThrow(() => rehydrated(settingsSchema.projectForm(form, draft)), 'the browser form must decode the stored value')
}
// The schema is a plain dict, so the wire boundary is what filters managed and
// malformed headers out of a hand-edited profile patch.
const { sanitizeRequestHeaders } = await import(new URL('src/request-headers.ts', pluginRoot))
assert.deepEqual(sanitizeRequestHeaders({ Host: 'elsewhere', Authorization: 'x', 'User-Agent': ' kept ' }), { 'user-agent': 'kept' })
const { sanitizeModelContextWindows } = await import(new URL('src/model-context.ts', pluginRoot))
assert.deepEqual(
  sanitizeModelContextWindows({ 'big-pickle': 1048576, 'bad id': 1048576, 'too-small': 10 }),
  { 'big-pickle': 1048576 },
  'a hand-edited context-window dict is filtered at the catalog boundary',
)
const config = entry.Config({ ipPool: { enabled: false } })
assert.equal(typeof schema({}).ipPool.get, 'function')
assert.equal(typeof config.ipPool.get, 'function', 'new Host schema wraps the live pool field')
assert.equal(typeof config.modelContextWindows.get, 'function', 'new Host schema wraps the live context-window field')
// These helpers are not the plugin's public exports; import sources for the
// registry contract and lifecycle checks, using the same local build inputs.
const { ZenAdapter: Adapter } = await import(new URL('src/adapter/zen-adapter.ts', pluginRoot))
const { ModelCatalog } = await import(new URL('src/adapter/catalog.ts', pluginRoot))
const { applyIpPoolSettings: applyPool } = await import(new URL('src/ip-pool-settings/apply.ts', pluginRoot))
const adapter = new Adapter(new ModelCatalog())
const registry = { adapters: new Map() }
const routes = LlmRuntime.prototype.prepareRoutes.call(registry, ['oc2dsh'], adapter, new Set())
assert.equal(routes[0].provider.id, 'oc2dsh')
registry.adapters.set('oc2dsh', { adapter })
assert.equal(LlmRuntime.prototype.imageRequestPricing.call(registry, 'oc2dsh', 'big-pickle'), undefined)

// Load the actual server artifact in a real Cordis fiber, without touching
// the user's DSH profile or making a request to the external Zen service.
const scratch = mkdtempSync(join(os.tmpdir(), 'opencode2dsh-smoke-'))
const savedHomedir = os.homedir
const savedFetch = globalThis.fetch
os.homedir = () => scratch
syncBuiltinESMExports()
globalThis.fetch = async (url) => Response.json(String(url).includes('models.dev')
  ? { opencode: { models: { 'big-pickle': { cost: { input: 0, output: 0 } } } } }
  : { data: [{ id: 'big-pickle' }] })
const serverContext = new Context()
let serverAdapter
class Llm extends Service {
  constructor(ctx) { super(ctx, 'llm') }
  registerAdapter(_providers, adapter) { serverAdapter = adapter }
}
new Llm(serverContext)
try {
  const server = serverContext.plugin(entry, { ipPool: { enabled: false } })
  await server.await()
  assert.equal(server.state, 2, 'server artifact must become ACTIVE without settings or credentials')
  assert.equal(typeof serverAdapter.imageRequestPricing, 'function')
  await new Promise((done) => setTimeout(done, 100))
  await serverContext.fiber.dispose()
} finally {
  globalThis.fetch = savedFetch
  os.homedir = savedHomedir
  syncBuiltinESMExports()
  assert.ok(scratch.startsWith(join(os.tmpdir(), 'opencode2dsh-smoke-')))
  rmSync(scratch, { recursive: true, force: true })
}

const poolContext = new Context()
// The bridge must read the host `connection` service through a real Cordis
// inject: no service = 403, the service's verdict otherwise (guard.ts).
const bridgeRoutes = new Map()
poolContext.reflect.provide('webServer', { register: (route) => { bridgeRoutes.set(route.path, route); return () => bridgeRoutes.delete(route.path) } })
let fenceVerdict = 401
// /models: the fake runtime below has no pool, and /status would read it.
const callStatusOn = async (routes, peer) => {
  const written = {}
  await routes.get('/api/oc2dsh/ip-pool/models').handler(
    { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } },
    { writeHead(status) { written.status = status }, end() {} },
    peer,
  )
  return written.status
}
const callStatus = (peer) => callStatusOn(bridgeRoutes, peer)
const logs = { info() {}, warn() {}, error() {} }
let disposed = false
let starts = 0
const reconfigured = []
const live = createVolatile({ enabled: false })
const controller = applyPool(poolContext, {}, () => live.get(), logs, { assemble: async () => {
  starts++
  return { reconfigure: async (value) => { reconfigured.push(value) }, dispose: async () => { disposed = true } }
} })
updateVolatile(live, createVolatile({ enabled: true, manual: ['http://127.0.0.1:7897'] }))
poolContext.emit('loader/volatile-update')
await new Promise((done) => setImmediate(done))
assert.equal(starts, 1)
assert.equal(controller.settings().enabled, true)
assert.equal(reconfigured[0].ipPool.manual[0], 'http://127.0.0.1:7897')
await new Promise((done) => setTimeout(done, 20))
assert.ok(bridgeRoutes.has('/api/oc2dsh/ip-pool/models'), 'the bridge mounts on the webServer service')
assert.equal(await callStatus(), 403, 'without a connection service the bridge fails closed')
poolContext.reflect.provide('connection', { requestRejection: () => fenceVerdict })
await new Promise((done) => setTimeout(done, 20))
assert.equal(await callStatus(), 401, 'an unauthenticated request gets the connection verdict')
fenceVerdict = undefined
assert.equal(await callStatus(), 200, 'an authenticated loopback request is served')
await poolContext.fiber.dispose()

// 0.2.3 removed `requestRejection`: the same admission is `admit()`, and the
// webserver authenticates the route itself and hands the admitted peer to the
// handler. A fence shape this build cannot read used to turn every bridge tab
// into a 403 (the 0.2.3-alpha.2 regression), so both are part of the gate.
const modernContext = new Context()
const modernRoutes = new Map()
modernContext.reflect.provide('webServer', { register: (route) => { modernRoutes.set(route.path, route); return () => modernRoutes.delete(route.path) } })
let admitVerdict = { peer: {} }
modernContext.reflect.provide('connection', { admit: () => admitVerdict })
const modernController = applyPool(modernContext, {}, () => createVolatile({ enabled: false }).get(), logs, { assemble: async () => ({ reconfigure: async () => {}, dispose: async () => {} }) })
await new Promise((done) => setImmediate(done))
await new Promise((done) => setTimeout(done, 20))
assert.ok(modernRoutes.has('/api/oc2dsh/ip-pool/models'), 'the bridge mounts on a 0.2.3-style host')
assert.equal(await callStatusOn(modernRoutes), 200, 'an admit-only connection service still admits')
admitVerdict = { rejection: 401 }
assert.equal(await callStatusOn(modernRoutes), 401, 'an admit rejection maps to its status')
admitVerdict = { rejection: 401 }
assert.equal(await callStatusOn(modernRoutes, {}), 200, 'a host-admitted peer admits without consulting the fence')
await modernContext.fiber.dispose()
void modernController
assert.equal(disposed, true)
await ctx.fiber.dispose()
assert.equal(core.entriesOfSlot('plugins.bundle.config').length, 0)
assert.equal(core.entriesOfSlot('settings.section').length, 0)
assert.equal(core.entriesOfSlot('settings.section.icon').length, 0)
console.log(JSON.stringify({ host: JSON.parse(readFileSync(join(host, 'package.json'), 'utf8')).version, client: 'ACTIVE (also without optional forms)', slots: slotsSource, bridge: 'fails closed without connection; honours requestRejection, admit and a host-admitted peer', server: 'ACTIVE', oldClient: 'PENDING (missing settingsScope)', rowSettings: 'registered and disposed', legacyListSettings: 'registered and disposed using 0.1.7 SlotCore', adapter: 'registered', livePool: 'applied and disposed' }, null, 2))
