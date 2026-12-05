import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isValidElement } from 'react'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { ProviderIcon } from '../src/client/ProviderIcon.ts'

/** Execute the real registration source without loading browser-only card dependencies. */
const moduleUrl = (source: string): string => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
const imports = new Map([
  ['react', import.meta.resolve('react')],
  ['./ProviderIcon.ts', import.meta.resolve('../src/client/ProviderIcon.ts')],
  ['./ExitStatsEntry.tsx', moduleUrl('export function ExitStatsEntry() {}')],
  ['./IpPoolCard.tsx', moduleUrl([
    'export function IpPoolCard() {}',
    'export function bundleConfigCard(controller) {',
    '  return Object.assign(function BoundCard(props) { return { controller, ...props } }, { controller })',
    '}',
  ].join('\n'))],
  ['./locales.ts', moduleUrl([
    'export const zh = { title: "IP 池", settingsTitle: "OpenCode 设置" }',
    'export const en = { title: "IP pool", settingsTitle: "OpenCode settings" }',
  ].join('\n'))],
])
const compiled = transpileModule(readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
}).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_match, _quote: string, specifier: string) => {
  const target = imports.get(specifier)
  assert.ok(target, `unexpected runtime import: ${specifier}`)
  return `from ${JSON.stringify(target)}`
})
const client = await import(moduleUrl(compiled)) as typeof import('../src/client/index.ts')

interface Registration {
  options: Record<string, unknown>
  component: (props: Record<string, unknown>) => unknown
  disposals: number
}

const MODERN_SLOTS = ['settings.section', 'settings.section.icon', 'plugins.bundle.config', 'plugins.item', 'sidebar.footer.action']

/** Minimal slot/service lifetimes: missing declarations defer injection, unserved settings withdraw it. */
function harness(available = MODERN_SLOTS, hasConfigForms = true) {
  const declarations = new Set(available)
  const active = new Set<Registration>()
  const history: Registration[] = []
  const effects: Array<() => void> = []
  const watchers = new Set<() => void>()
  const getCalls: string[] = []
  const controller = { dispose() { assert.fail('a consumer must not dispose the shared controller') } }
  let served = new Set<string>()
  let language = 'zh'
  let dictionaries: Record<string, Record<string, string>> = {}
  const slots = {
    spec: (name: string) => declarations.has(name) ? {} : undefined,
    inject(name: string, register: () => () => void) {
      const off = declarations.has(name) ? register() : undefined
      return () => { off?.() }
    },
    register(options: Record<string, unknown>, component: Registration['component']) {
      const entry = { options, component, disposals: 0 }
      active.add(entry)
      history.push(entry)
      return () => { entry.disposals++; active.delete(entry) }
    },
  }
  const ctx = {
    slots,
    locale: {
      bind: () => (key: string) => dictionaries[language]?.[key] ?? key,
      register: (_ns: string, value: typeof dictionaries) => {
        dictionaries = value
        return () => { dictionaries = {} }
      },
    },
    effect(register: () => () => void) { effects.push(register()) },
    inject(names: string[], register: (context: unknown) => void) {
      assert.deepEqual(names, ['configForms'])
      if (hasConfigForms) register(ctx)
    },
    configForms: {
      get(namespace: string) { getCalls.push(namespace); return controller },
      whileServed(namespaces: string[], register: (names: Set<string>) => () => void) {
        assert.deepEqual(namespaces, ['oc2dsh'])
        let off: (() => void) | undefined
        const sync = () => {
          if (served.has('oc2dsh') && off === undefined) off = register(served)
          else if (!served.has('oc2dsh') && off !== undefined) { off(); off = undefined }
        }
        watchers.add(sync)
        sync()
        return () => { watchers.delete(sync); off?.(); off = undefined }
      },
    },
  }
  client.apply(ctx as unknown as Parameters<typeof client.apply>[0])
  return {
    active, history, getCalls, controller,
    language(value: string) { language = value },
    serve(...namespaces: string[]) { served = new Set(namespaces); for (const sync of watchers) sync() },
    dispose() { for (const off of effects.reverse()) off() },
    entries(name: string) { return [...active].filter(entry => entry.options.name === name) },
  }
}

test('system settings stays absent unless the Host serves this namespace', () => {
  const host = harness()
  assert.deepEqual(client.inject, ['slots', 'locale'], 'optional configForms must not gate the main fiber')
  assert.equal(host.active.size, 0)
  host.serve('another-plugin')
  assert.equal(host.active.size, 0)
  assert.deepEqual(host.getCalls, [])
  host.dispose()
})

test('system settings uses its own localized entry and the bundle shared controller', () => {
  const host = harness()
  host.serve('oc2dsh')
  const [section] = host.entries('settings.section')
  assert.ok(section)
  assert.equal(section.options.id, 'oc2dsh')
  assert.equal(section.options.order, 22)
  assert.equal(section.options.locale, client.NS)
  const label = section.options.label as () => string
  assert.equal(label(), 'OpenCode 设置')
  host.language('en')
  assert.equal(label(), 'OpenCode settings', 'locale change does not require a new registration')
  const t = () => 'registrant locale'
  const element = section.component({ close: () => {}, t })
  assert.ok(isValidElement<Record<string, unknown>>(element))
  assert.equal(element.props.view, 'page', 'the shell supplies neither view nor form')
  assert.equal(element.props.t, t)
  assert.equal('close' in element.props, false, 'shell affordances are not invented as card props')
  const boundCard = element.type as unknown as { controller: unknown }
  assert.equal(boundCard.controller, host.controller)
  const bundle = host.entries('plugins.bundle.config')
  assert.deepEqual(bundle.map(entry => entry.options.key), ['dsh-opencode2free-provider', 'oc2dsh'])
  for (const entry of bundle) assert.equal((entry.component as unknown as { controller: unknown }).controller, boundCard.controller)
  assert.ok(host.getCalls.every(namespace => namespace === 'oc2dsh'))
  assert.equal(host.entries('plugins.item').length, 0, 'modern bundle slot still suppresses legacy fallback')
  host.dispose()
})

test('the settings icon matches the section id and honours navigation presentation', () => {
  const host = harness()
  host.serve('oc2dsh')
  const [icon] = host.entries('settings.section.icon')
  assert.ok(icon)
  assert.equal(icon.options.id, 'oc2dsh')
  assert.equal(icon.component, ProviderIcon, 'navigation reuses the provider mark component')
  for (const active of [false, true]) {
    const element: unknown = icon.component({ size: 19, active })
    assert.ok(isValidElement<Record<string, unknown>>(element))
    assert.equal(element.type, 'svg')
    assert.equal(element.props.width, 19)
    assert.equal(element.props.height, 19)
    assert.equal(element.props.stroke, 'currentColor')
    assert.equal(element.props['aria-hidden'], true)
    assert.equal(element.props.focusable, false)
  }
  host.dispose()
})

test('withdrawing the namespace disposes every contribution and serving it again registers once', () => {
  const host = harness()
  host.serve('oc2dsh')
  assert.equal(host.active.size, 5, 'section, icon, two bundle aliases, footer')
  host.serve('oc2dsh', 'another-plugin')
  assert.equal(host.history.length, 5, 'unrelated describe changes do not duplicate contributions')
  host.serve('another-plugin')
  assert.equal(host.active.size, 0)
  assert.ok(host.history.every(entry => entry.disposals === 1))
  host.serve('oc2dsh')
  assert.equal(host.active.size, 5)
  assert.equal(host.history.length, 10)
  host.dispose()
  assert.equal(host.active.size, 0)
  assert.ok(host.history.every(entry => entry.disposals === 1))
  host.serve('oc2dsh')
  assert.equal(host.active.size, 0, 'plugin disposal cancels the namespace watch')
})

test('an older Host retains the legacy item and footer without system settings slots', () => {
  const host = harness(['plugins.item', 'sidebar.footer.action'])
  host.serve('oc2dsh')
  assert.equal(host.entries('settings.section').length, 0)
  assert.equal(host.entries('settings.section.icon').length, 0)
  assert.equal(host.entries('plugins.bundle.config').length, 0)
  const [legacy] = host.entries('plugins.item')
  assert.ok(legacy)
  assert.equal(legacy.options.id, 'oc2dsh')
  assert.equal(legacy.options.order, 20)
  assert.equal(legacy.options.locale, client.NS)
  assert.equal((legacy.options.label as () => string)(), 'IP 池')
  const [footer] = host.entries('sidebar.footer.action')
  assert.ok(footer)
  assert.equal(footer.options.id, 'ip-pool-exits')
  assert.equal(footer.options.order, 10)
  assert.deepEqual(host.getCalls, [], 'legacy slot keeps its page-supplied form')
  host.dispose()
  assert.equal(host.active.size, 0)
  assert.ok(host.history.every(entry => entry.disposals === 1))
})

test('a Host without configForms activates the main fiber without registering settings', () => {
  const host = harness(MODERN_SLOTS, false)
  host.serve('oc2dsh')
  assert.equal(host.active.size, 0)
  assert.deepEqual(host.getCalls, [])
  host.dispose()
})

test('the settings page does not require an icon declaration', () => {
  const host = harness(MODERN_SLOTS.filter(name => name !== 'settings.section.icon'))
  host.serve('oc2dsh')
  assert.equal(host.entries('settings.section').length, 1)
  assert.equal(host.entries('settings.section.icon').length, 0)
  assert.equal(host.entries('plugins.bundle.config').length, 2)
  assert.equal(host.entries('plugins.item').length, 0)
  host.dispose()
  assert.equal(host.active.size, 0)
})
