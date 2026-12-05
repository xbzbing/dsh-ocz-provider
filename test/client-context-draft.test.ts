import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { JsxEmit, ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import type { SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigPageForm, ConfigPathOp } from '../src/client/types.ts'

interface HookSlot { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: () => void }
interface Frame { slots: HookSlot[]; index: number; effects: Array<() => void>; changed: boolean; disposed: boolean }
let frame: Frame
const sameDeps = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

/** Only the hook scheduler and browser presentation are replaced; draft/write logic is real. */
const hooks = {
  useState(initial: unknown) {
    const index = frame.index++
    const slot = frame.slots[index] ??= { value: typeof initial === 'function' ? initial() : initial }
    const owner = frame
    return [slot.value, (update: unknown) => {
      if (owner.disposed) return
      const next = typeof update === 'function' ? update(slot.value) : update
      if (!Object.is(next, slot.value)) { slot.value = next; owner.changed = true }
    }]
  },
  useRef(initial: unknown) { return frame.slots[frame.index++] ??= { current: initial } },
  useId() { return (frame.slots[frame.index++] ??= { current: `card-${frame.index}` }).current },
  useMemo(factory: () => unknown, deps: readonly unknown[]) {
    const index = frame.index++
    if (!sameDeps(frame.slots[index]?.deps, deps)) frame.slots[index] = { deps, value: factory() }
    return frame.slots[index]!.value
  },
  useCallback(callback: unknown, deps: readonly unknown[]) { return hooks.useMemo(() => callback, deps) },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const index = frame.index++
    const slot = frame.slots[index] ??= {}
    if (sameDeps(slot.deps, deps)) return
    slot.deps = deps
    frame.effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() ?? undefined })
  },
  useSyncExternalStore() { assert.fail('this harness renders CardBody, not the controller wrapper') },
}

const moduleUrl = (source: string): string => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
const reactUrl = moduleUrl([
  'let hooks;',
  'export function bind(value) { hooks = value }',
  ...Object.keys(hooks).map(name => `export const ${name} = (...args) => hooks.${name}(...args);`),
].join('\n'))
;(await import(reactUrl)).bind(hooks)
const components = moduleUrl([
  'SettingsForm', 'Switch', 'IconChevronDownOutlineRegular', 'ExitTable', 'LocalFamilyPicker',
  'ProbeGroup', 'SchedulingGroup', 'SourcesGroup', 'UsageGroup', 'ModelContextEditor',
  'OverviewBar', 'RequestHeadersEditor', 'SettingsTabs',
].map(name => `export function ${name}() {}`).join('\n'))
const stylesUrl = moduleUrl('export default {}')
const imports = new Map([
  ['react', reactUrl],
  ['react/jsx-runtime', import.meta.resolve('react/jsx-runtime')],
  ['@deepseek-ai/dsh-client-ui-primitives', components],
  ['./bridge-client.ts', moduleUrl('export const postBridge = async () => ({ ok: false }); export function bridgeErrorText() {} export function exitAction() {} export function probeAction() {}')],
  ['./usePoolStatus.ts', moduleUrl('export function usePoolStatus() { return { status: null, error: null, refresh: async () => {} } }')],
])
for (const path of ['./ExitTable.tsx', './fields/LocalFamilyPicker.tsx', './groups/ProbeGroup.tsx', './groups/SchedulingGroup.tsx', './groups/SourcesGroup.tsx', './groups/UsageGroup.tsx', './ModelContextEditor.tsx', './OverviewBar.tsx', './RequestHeadersEditor.tsx', './SettingsTabs.tsx']) {
  imports.set(path, components)
}
const cardUrl = new URL('../src/client/IpPoolCard.tsx', import.meta.url)
for (const path of ['./form-model.ts', './settings-navigation.ts', './settings-writes.ts', './ProviderIcon.ts', '../model-context.ts', '../request-headers.ts']) {
  imports.set(path, new URL(path, cardUrl).href)
}
function compile(source: string): string {
  return moduleUrl(transpileModule(source, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022, jsx: JsxEmit.ReactJSX },
  }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_match, _quote: string, specifier: string) => {
    const target = specifier.endsWith('.css') ? stylesUrl : imports.get(specifier)
    assert.ok(target, `unexpected runtime import: ${specifier}`)
    return `from ${JSON.stringify(target)}`
  }))
}
imports.set('./fields/Group.tsx', compile(readFileSync(new URL('../src/client/fields/Group.tsx', import.meta.url), 'utf8')))
const { CardBody } = await import(compile(readFileSync(cardUrl, 'utf8') + '\nexport { CardBody }'))

interface EditorProps { text: string; onChange: (text: string) => void }
interface FormProps { state: SettingsFormShell; onSave: () => void; onDiscard: () => void }
function harness(t: TestContext) {
  const owner: Frame = { slots: [], index: 0, effects: [], changed: false, disposed: false }
  let tree: ReactNode
  let state: ConfigPageForm['state'] = {
    status: 'ready', writable: true, revision: 1, base: {}, user: {},
    value: { modelContextWindows: { 'big-pickle': 131072 } },
  }
  const mutations: Array<{ ops: readonly ConfigPathOp[]; revision?: number }> = []
  const settings: ConfigPageForm = {
    get state() { return state },
    async mutate(ops, revision) {
      assert.equal(revision, state.revision)
      mutations.push({ ops: structuredClone(ops), revision })
      const value = structuredClone(state.value!)
      for (const op of ops) {
        let at = value
        for (const key of op.path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>
        const key = op.path.at(-1)!
        if (op.op === 'unset') delete at[key]
        else at[key] = op.value
      }
      state = { ...state, value, revision: state.revision! + 1 }
      return true
    },
  }
  const dispose = () => {
    owner.disposed = true
    for (const slot of owner.slots) slot.cleanup?.()
  }
  t.after(dispose)
  function render(): void {
    frame = owner
    for (let pass = 0; pass < 12; pass++) {
      owner.index = 0; owner.changed = false; owner.effects = []
      tree = CardBody({ settings, t: (key: string) => key })
      for (const effect of owner.effects) effect()
      if (!owner.changed) return
    }
    assert.fail('effects did not settle')
  }
  function component<P>(name: string, predicate: (props: P) => boolean = () => true): ReactElement<P> {
    function visit(node: ReactNode): ReactElement<P> | undefined {
      if (Array.isArray(node)) {
        for (const child of node) { const match = visit(child); if (match) return match }
      } else if (isValidElement<P & { children?: ReactNode }>(node)) {
        if (typeof node.type === 'function' && node.type.name === name && predicate(node.props)) return node
        return visit(node.props.children)
      }
    }
    const found = visit(tree)
    assert.ok(found, `missing component: ${name}`)
    return found
  }
  render()
  return {
    mutations, render, dispose, component,
    text: () => component<EditorProps>('ModelContextEditor').props.text,
    shell: () => component<FormProps>('SettingsForm').props.state,
    edit(text: string) { component<EditorProps>('ModelContextEditor').props.onChange(text); render() },
    external(patch: Record<string, unknown>) { state = { ...state, value: { ...state.value, ...patch }, revision: state.revision! + 1 }; render() },
    context(tokens: number) { this.external({ modelContextWindows: { 'big-pickle': tokens } }) },
    tab(active: string) { component<{ onChange: (tab: string) => void }>('SettingsTabs').props.onChange(active); render() },
    async save() { component<FormProps>('SettingsForm').props.onSave(); await Promise.resolve(); render() },
    discard() { component<FormProps>('SettingsForm').props.onDiscard(); render() },
    remount() { dispose(); owner.slots = []; owner.disposed = false; render() },
  }
}

test('the page header uses the shared provider icon rather than a letter mark', t => {
  const card = harness(t)
  assert.equal(card.component<{ size: number }>('ProviderIcon').props.size, 24)
})

test('pristine context follows external saves and an unrelated save never writes it back', async t => {
  const card = harness(t)
  card.context(1048576)
  card.component<{ label: string; onChange: (value: boolean) => void }>('Switch', props => props.label === 'enabled').props.onChange(true)
  card.render()
  await card.save()
  assert.deepEqual(card.mutations, [{ ops: [{ op: 'set', path: ['ipPool', 'enabled'], value: true }], revision: 2 }])
  assert.equal(card.text(), 'big-pickle = 1048576')
})

test('dirty context survives tab changes and unrelated external pool updates', t => {
  const card = harness(t)
  card.edit('big-pickle = 262144')
  card.tab('usage'); card.tab('advanced')
  card.external({ ipPool: { poolSize: 15 } })
  assert.equal(card.text(), 'big-pickle = 262144')
  assert.equal(card.shell().invalid, false)
  assert.equal(card.shell().dirty, true)
})

test('a competing context save preserves the dirty draft, reveals it and blocks mutation', async t => {
  const card = harness(t)
  card.edit('big-pickle = 262144')
  card.context(524288)
  assert.equal(card.text(), 'big-pickle = 262144')
  assert.equal(card.shell().invalid, true)
  assert.equal(card.component<{ active: string }>('SettingsTabs').props.active, 'advanced')
  assert.equal(card.component<{ id: string; open: boolean }>('Group', props => props.id === 'models').props.open, true)
  await card.save()
  assert.deepEqual(card.mutations, [])
})

test('discard loads the latest context and clears conflict, draft and save failure', async t => {
  const card = harness(t)
  card.edit('big-pickle = 262144'); card.context(524288)
  await card.save()
  assert.equal(card.shell().failed, true)
  card.discard()
  assert.equal(card.text(), 'big-pickle = 524288')
  assert.equal(card.shell().invalid, false)
  assert.equal(card.shell().dirty, false)
  assert.equal(card.shell().failed, false)
})

test('an external context matching the draft is accepted without a conflict', t => {
  const card = harness(t)
  card.edit('big-pickle: 262144'); card.context(262144)
  assert.equal(card.text(), 'big-pickle = 262144')
  assert.equal(card.shell().invalid, false)
  assert.equal(card.shell().dirty, false)
})

test('invalid context text stays editable through unrelated external updates', t => {
  const card = harness(t)
  card.edit('big-pickle = invalid')
  card.external({ ipPool: { poolSize: 20 } })
  assert.equal(card.text(), 'big-pickle = invalid')
  assert.equal(card.shell().invalid, true)
})

test('remount loads latest accepted context without keeping the abandoned draft or conflict', t => {
  const card = harness(t)
  card.edit('big-pickle = 262144'); card.context(524288)
  card.remount()
  assert.equal(card.text(), 'big-pickle = 524288')
  assert.equal(card.shell().invalid, false)
  assert.equal(card.shell().dirty, false)
})
