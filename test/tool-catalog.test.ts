/**
 * The known-tools catalogue: the merge order that decides a tool's wire shape,
 * the upgrade diff, and what survives a restart. Driven through the real file
 * in a temp directory — the baseline only earns its keep if it outlives the
 * process it was recorded in.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  ToolCatalog,
  descriptionHash,
  diffToolSets,
  hostVersion,
  observedToolsFrom,
  resetHostVersionCache,
  resolveToolShape,
  toolAliases,
  toolFingerprint,
} from '../src/tool-catalog.ts'
import { DEFAULT_TOOL_DESCRIPTIONS } from '../src/adapter/messages.ts'
import { makeBridgeHandlers } from '../src/ip-pool-settings/handlers.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'tool-catalog-'))
}

const tool = (name: string, description: string): { name: string; description: string } => ({ name, description })

test('a built-in rename carries the client description under the WIRE name', () => {
  const shape = resolveToolShape('edit')
  assert.equal(shape.wire, 'file_edit')
  assert.equal(shape.wireSource, 'builtin')
  // The lane matched the text under the wire spelling, not the host name.
  assert.equal(shape.descriptionSource, 'client')
  assert.match(shape.description ?? '', /^Edit the contents of a file/)
})

test('the shipped baseline defaults carry the wire names the code tables used to', () => {
  // A fresh state directory rides these without any local edit.
  assert.equal(resolveToolShape('run_code').wire, 'execute')
  assert.equal(resolveToolShape('run_code').wireSource, 'builtin')
  assert.equal(resolveToolShape('cua_run_code').wire, 'cua_execute')
  assert.equal(resolveToolShape('subagent_fork').wire, 'fork_conversation')
  assert.equal(resolveToolShape('web_fetch').wire, 'webfetch')
  assert.equal(resolveToolShape('edit').wire, 'file_edit')
  assert.equal(resolveToolShape('ask_user_question').wire, 'ask_question')
  assert.equal(resolveToolShape('web_search').wire, 'websearch')
  assert.equal(resolveToolShape('timeline_tree').wire, 'task_timeline_tree')
})

test('a local default sits between the shipped default and the override', () => {
  const defaults = { run_code: { wire: 'local_execute', description: 'local wording' } }
  const local = resolveToolShape('run_code', {}, defaults)
  assert.equal(local.wire, 'local_execute')
  assert.equal(local.wireSource, 'default')
  assert.equal(local.description, 'local wording')
  assert.equal(local.descriptionSource, 'default')
  // The override still wins.
  const custom = resolveToolShape('run_code', { run_code: { wire: 'override_execute' } }, defaults)
  assert.equal(custom.wire, 'override_execute')
  assert.equal(custom.wireSource, 'custom')
  // An empty local field falls back to the shipped default.
  const cleared = resolveToolShape('run_code', {}, { run_code: { wire: '' } })
  assert.equal(cleared.wire, 'execute')
  assert.equal(cleared.wireSource, 'builtin')
})

test('saving a local default leaves the override in front, and reset clears both', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('run_code', 'run')])
    assert.deepEqual(catalog.saveDefault('run_code', { wire: 'local_execute' }), { ok: true })
    assert.equal(catalog.resolve('run_code').wire, 'local_execute')
    assert.equal(catalog.resolve('run_code').wireSource, 'default')
    assert.deepEqual(catalog.saveOverride('run_code', { wire: 'override_execute' }), { ok: true })
    assert.equal(catalog.resolve('run_code').wire, 'override_execute')
    assert.equal(catalog.aliases().local_execute, 'run_code')
    assert.equal(catalog.aliases().override_execute, 'run_code')
    catalog.resetOverride('run_code')
    assert.equal(catalog.resolve('run_code').wire, 'execute')
    assert.equal(catalog.resolve('run_code').wireSource, 'builtin')
    // The retired spellings still resolve for calls already in flight.
    assert.equal(catalog.aliases().local_execute, 'run_code')
    assert.equal(catalog.aliases().override_execute, 'run_code')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a tool the client never ships keeps its name and the host text', () => {
  const shape = resolveToolShape('create_goal')
  assert.equal(shape.wire, 'create_goal')
  assert.equal(shape.wireSource, 'identity')
  assert.equal(shape.description, undefined)
  assert.equal(shape.descriptionSource, 'host')
})

test('a shipped default spelling is a builtin, and its text ships with it', () => {
  // The defaults replaced per-machine 工具名录 overrides: a fresh state
  // directory must ride the same wire, so they live in the built-in tables.
  const search = resolveToolShape('web_search')
  assert.equal(search.wire, 'websearch')
  assert.equal(search.wireSource, 'builtin')
  assert.equal(search.description, undefined)
  assert.equal(search.descriptionSource, 'host')

  const tree = resolveToolShape('timeline_tree')
  assert.equal(tree.wire, 'task_timeline_tree')
  assert.equal(tree.wireSource, 'builtin')
  assert.equal(tree.descriptionSource, 'builtin')
  assert.equal(tree.description, DEFAULT_TOOL_DESCRIPTIONS.timeline_tree)
  // The text names the tool by the spelling that actually rides the wire.
  assert.match(tree.description ?? '', /task_timeline_tasks/)
  assert.equal(tree.description?.includes('with timeline_tasks'), false)

  // The operator still outranks the default.
  const custom = resolveToolShape('web_search', { web_search: { wire: 'zzz_search' } })
  assert.equal(custom.wire, 'zzz_search')
  assert.equal(custom.wireSource, 'custom')
})

test('an override outranks the built-in table, and an empty field restores it', () => {
  const overrides = { edit: { wire: 'zzz_edit', description: 'host-side wording' } }
  const custom = resolveToolShape('edit', overrides)
  assert.equal(custom.wire, 'zzz_edit')
  assert.equal(custom.wireSource, 'custom')
  assert.equal(custom.description, 'host-side wording')
  assert.equal(custom.descriptionSource, 'custom')

  // Empty strings mean "no override": the wire name still moves, the text does
  // not, so a cleared description falls back to the client's own wording.
  const cleared = resolveToolShape('edit', { edit: { wire: 'zzz_edit', description: '' } })
  assert.equal(cleared.wire, 'zzz_edit')
  assert.equal(cleared.descriptionSource, 'client')
})

test('the reply alias table carries live overrides and retired spellings', () => {
  const aliases = toolAliases({ working_directory: { wire: 'cwd2' } }, {}, { cwd: 'working_directory', zzz_old: 'edit' })
  assert.equal(aliases['cwd2'], 'working_directory')
  // A retired spelling still resolves: a call already on the wire must survive
  // an alias change mid-session.
  assert.equal(aliases.cwd, 'working_directory')
  assert.equal(aliases.zzz_old, 'edit')
  // Built-in mappings stay reachable.
  assert.equal(aliases.file_edit, 'edit')
})

test('the diff names a rename instead of an add plus a remove', () => {
  const baseline = {
    bash: { chars: 10, descHash: descriptionHash('run a command') },
    read: { chars: 10, descHash: descriptionHash('read a file') },
    gone: { chars: 10, descHash: descriptionHash('dropped entirely') },
  }
  const current = {
    shell: { descHash: descriptionHash('run a command') },
    read: { descHash: descriptionHash('read a file') },
    fresh: { descHash: descriptionHash('brand new') },
  }
  const diff = diffToolSets(baseline, current)
  assert.deepEqual(diff.renamed, [{ from: 'bash', to: 'shell' }])
  assert.deepEqual(diff.added, ['fresh'])
  assert.deepEqual(diff.removed, ['gone'])
  assert.deepEqual(diff.drifted, [])
})

test('a same-name description rewrite is drift, not a rename', () => {
  const baseline = { skill: { chars: 5, descHash: descriptionHash('old text') } }
  const current = { skill: { descHash: descriptionHash('new text') } }
  const diff = diffToolSets(baseline, current)
  assert.deepEqual(diff.drifted, ['skill'])
  assert.deepEqual(diff.renamed, [])
})

test('the fingerprint ignores order and moves with the set', () => {
  assert.equal(toolFingerprint(['b', 'a']), toolFingerprint(['a', 'b']))
  assert.notEqual(toolFingerprint(['a', 'b']), toolFingerprint(['a', 'b', 'c']))
})

test('both lane shapes parse into one observation list', () => {
  assert.deepEqual(observedToolsFrom([{ name: 'read', description: 'x' }], true), [tool('read', 'x')])
  assert.deepEqual(
    observedToolsFrom([{ type: 'function', function: { name: 'read', description: 'x' } }], false),
    [tool('read', 'x')],
  )
  // An entry without a name is not a tool; a missing description is empty text.
  assert.deepEqual(observedToolsFrom([{ description: 'x' }, { name: 'a' }], true), [tool('a', '')])
})

test('without a baseline nothing reads as added', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    // A fresh install knows today's set from the registry only: flagging all of
    // it as "new" would be noise, so the diff waits for a recorded baseline.
    const view = catalog.view([tool('read', 'r'), tool('write', 'w')])
    assert.equal(view.recorded, false)
    assert.equal(view.pending, 0)
    // Registry-only rows read 观测中; no baseline yet, so nothing is drift.
    assert.deepEqual(view.rows.map((row) => row.state), ['unseen', 'unseen'])
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an observation fills the current set; the baseline waits for 录入基线', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 1_000 })
    catalog.observe([tool('bash', 'run a command'), tool('read', 'read a file')])
    const first = catalog.view()
    // Freezing whichever request arrived first is how a single narrow request
    // once became the only reference the upgrade diff had.
    assert.equal(first.recorded, false)
    assert.equal(first.baselineCount, 0)
    assert.equal(first.observedCount, 2)
    assert.equal(first.pending, 0)

    const recorded = catalog.recordBaseline()
    assert.equal(recorded.ok, true)
    if (!recorded.ok) return
    assert.equal(recorded.view.recorded, true)
    assert.equal(recorded.view.baselineCount, 2)

    // A later observation only updates what was seen: the baseline stays put,
    // so the upgrade is still visible.
    catalog.observe([tool('shell', 'run a command'), tool('read', 'read a file')])
    const after = catalog.view()
    // A rename is ONE change: the new name is flagged, the dropped one only
    // shows (as `gone`) so its override can be cleared.
    assert.equal(after.pending, 1)
    assert.equal(after.rows.find((row) => row.name === 'shell')?.state, 'renamed')
    assert.equal(after.rows.find((row) => row.name === 'shell')?.renamedFrom, 'bash')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a narrowed set is refused unless the operator forces it', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 2_000 })
    catalog.observe([tool('read', 'r'), tool('write', 'w'), tool('edit', 'e')])
    assert.equal(catalog.recordBaseline().ok, true)

    // A program-execution request carries its entry tool alone: freezing it
    // would replace the only reference with a set that describes nothing.
    catalog.observe([tool('run_code', 'run a program')])
    assert.deepEqual(catalog.recordBaseline(), {
      ok: false,
      reason: 'baseline-degraded',
      observed: 1,
      baseline: 3,
      missing: ['read', 'write', 'edit'],
    })
    assert.equal(catalog.view().baselineCount, 3, 'a refusal leaves the baseline alone')

    const forced = catalog.recordBaseline({ force: true })
    assert.equal(forced.ok, true)
    if (forced.ok) assert.equal(forced.view.baselineCount, 1)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a baseline needs an observation; registry rows are not evidence', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    assert.deepEqual(catalog.recordBaseline(), { ok: false, reason: 'baseline-empty', observed: 0, baseline: 0, missing: [] })
    // The registry may name tools this preset never sends, so freezing it would
    // invent a reference the wire cannot produce.
    catalog.observeRegistered([tool('apply_patch', 'patch files'), tool('read', 'read a file')])
    assert.equal(catalog.recordBaseline().ok, false)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a registry-only tool is never drift, so recording clears the count', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 6_000 })
    catalog.observe([tool('read', 'read a file'), tool('write', 'write a file')])
    assert.equal(catalog.recordBaseline().ok, true)
    // The host can ALSO offer these; this preset never sends them, and the
    // baseline only holds observed names, so they cannot be "added" against it.
    catalog.observeRegistered([tool('msa_decide', 'decide'), tool('team_task_list', 'list tasks')])
    const view = catalog.view()
    assert.equal(view.rows.find((row) => row.name === 'msa_decide')?.state, 'unseen')
    assert.equal(view.pending, 0, 'the recorded set matches, so nothing differs')
    // Recording is a no-op in that state and still reports the same numbers.
    const recorded = catalog.recordBaseline()
    assert.equal(recorded.ok, true)
    if (recorded.ok) {
      assert.equal(recorded.view.pending, 0)
      assert.equal(recorded.view.baselineCount, 2)
    }
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a baseline name the registry still lists reads as gone, not twice', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 7_000 })
    catalog.observe([tool('read', 'read a file'), tool('write', 'write a file')])
    assert.equal(catalog.recordBaseline().ok, true)
    // The next request carries one tool and the host drops the other: nothing
    // on this machine can offer it any more, so the baseline records a loss.
    catalog.observe([tool('read', 'read a file')])
    const view = catalog.view()
    const rows = view.rows.filter((row) => row.name === 'write')
    assert.equal(rows.length, 1, 'no duplicate row for a baseline name')
    assert.equal(rows[0]?.state, 'gone')
    assert.equal(view.pending, 1)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a registry row without text is not a rewrite', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 4_000 })
    catalog.observe([tool('read', 'read a file'), tool('write', 'write a file')])
    assert.equal(catalog.recordBaseline().ok, true)
    // The next request is the program entry only, and the registry can report
    // the other two NAMES but no text: neither is drift.
    catalog.observe([tool('run_code', 'run a program')])
    catalog.observeRegistered([tool('read', ''), tool('write', '')])
    const view = catalog.view()
    // The registry can name them but not describe them, and it carries tools
    // this preset never sends: not on the wire is `unseen`, never drift.
    assert.equal(view.rows.find((row) => row.name === 'read')?.state, 'unseen')
    assert.equal(view.rows.find((row) => row.name === 'write')?.state, 'unseen')
    assert.equal(view.rows.find((row) => row.name === 'run_code')?.state, 'added')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a names-only refresh keeps text the catalogue already has', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    // A host whose registry carries text, still with no observation.
    catalog.observeRegistered([tool('read', 'read a file')])
    const view = catalog.view([tool('read', ''), tool('write', '')])
    // The names-only pass may add rows, never blank a description the document
    // already knows — the editor would prefill an empty box.
    assert.equal(view.rows.find((row) => row.name === 'read')?.description, 'read a file')
    assert.equal(view.rows.find((row) => row.name === 'write')?.description, '')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a names-only registry fills an empty table, never an observed one', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    const fresh = catalog.view([tool('read', ''), tool('office_render', '')])
    // Nothing observed yet: the host's names are still worth showing, though
    // they carry no text and are not persisted.
    assert.deepEqual(fresh.rows.map((row) => row.name).sort(), ['office_render', 'read'])
    assert.equal(fresh.observedCount, 0)
    assert.equal(Object.keys(catalog.document().seen).length, 0, 'a names-only view is not an observation')

    catalog.observe([tool('read', 'read a file')])
    const after = catalog.view([tool('read', ''), tool('office_render', '')])
    // Beside an observation the list would be every tool the host CAN offer,
    // preset or not, which reads as drift nobody asked for.
    assert.deepEqual(after.rows.map((row) => row.name), ['read'])
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the row carries the text that rode the wire, so the editor can prefill it', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 5_000 })
    const text = 'Edit an existing UTF-8 text file by replacing literal text.'
    catalog.observe([tool('edit', text)])
    const row = catalog.view().rows.find((entry) => entry.name === 'edit')!
    // The built-in client wording wins on the wire, and the row shows exactly
    // that — an editor that prefilled an empty box would hide it.
    assert.equal(row.descriptionSource, 'client')
    assert.match(row.description, /^Edit the contents of a file/)
    // A tool with no built-in text keeps the observation's own wording.
    catalog.observe([tool('create_goal', 'Goal text'), tool('edit', text)])
    const plain = catalog.view().rows.find((entry) => entry.name === 'create_goal')!
    assert.equal(plain.descriptionSource, 'host')
    assert.equal(plain.description, 'Goal text')
    await catalog.flush()
    const onDisk = JSON.parse(readFileSync(join(dir, 'tool-catalog.json'), 'utf8')) as {
      seen: Record<string, { description?: string }>
    }
    assert.equal(onDisk.seen.create_goal?.description, 'Goal text')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a shipped text row prefills what rides the wire, not the host wording', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('timeline_tree', 'Start a tree; add tasks with timeline_tasks.')])
    const row = catalog.view().rows.find((entry) => entry.name === 'timeline_tree')!
    assert.equal(row.wire, 'task_timeline_tree')
    assert.equal(row.descriptionSource, 'builtin')
    // What the editor opens AND what "恢复内建" restores: the cross-reference
    // has to read as the wire vocabulary in both.
    assert.equal(row.description, DEFAULT_TOOL_DESCRIPTIONS.timeline_tree)
    assert.equal(row.builtinDescription, DEFAULT_TOOL_DESCRIPTIONS.timeline_tree)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a document that kept only digests borrows the registry text', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('cache_search', 'host wording')])
    // Simulate the older document: drop the stored text.
    ;(catalog.document().seen.cache_search as { description?: string }).description = undefined
    const row = catalog.view([tool('cache_search', 'host wording')]).rows.find((entry) => entry.name === 'cache_search')!
    assert.equal(row.description, 'host wording')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the registry view is an early warning, never a replacement for an observation', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('read', 'read a file'), tool('write', 'write a file')])
    assert.equal(catalog.recordBaseline().ok, true)
    catalog.observeRegistered([tool('read', 'registry wording'), tool('apply_patch', 'patch files')])
    const view = catalog.view()
    const read = view.rows.find((row) => row.name === 'read')
    // The observed entry keeps its own wording: only a real request is evidence.
    assert.equal(read?.source, 'observed')
    // The registry-only tool still shows, but as a may-offer row: counting it
    // as a change left a "N differ" that recording could never clear.
    assert.equal(view.rows.find((row) => row.name === 'apply_patch')?.state, 'unseen')
    assert.equal(view.pending, 0)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a wire name another tool already uses is refused', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('read', 'r'), tool('write', 'w'), tool('edit', 'e')])
    // `file_edit` is the built-in wire name of `edit`.
    assert.deepEqual(catalog.saveOverride('write', { wire: 'file_edit' }), { ok: false, reason: 'wire-taken' })
    assert.deepEqual(catalog.saveDefault('write', { wire: 'file_edit' }), { ok: false, reason: 'wire-taken' })
    // Another host tool's own name is its effective wire too.
    assert.deepEqual(catalog.saveOverride('write', { wire: 'read' }), { ok: false, reason: 'wire-taken' })
    assert.deepEqual(catalog.saveOverride('write', { wire: 'bad name!' }), { ok: false, reason: 'wire-invalid' })
    assert.deepEqual(catalog.saveOverride('nope', { wire: 'x' }), { ok: false, reason: 'tool-unknown' })
    assert.deepEqual(catalog.saveOverride('write', { wire: 'write_file' }), { ok: true })
    assert.equal(catalog.resolve('write').wire, 'write_file')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('changing a wire name retires the old spelling for the reply path', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('working_directory', 'cwd tool')])
    assert.equal(catalog.aliases().cwd, 'working_directory')
    assert.deepEqual(catalog.saveOverride('working_directory', { wire: 'pwd' }), { ok: true })
    const aliases = catalog.aliases()
    assert.equal(aliases.pwd, 'working_directory')
    // The name that already rode the wire still resolves.
    assert.equal(aliases.cwd, 'working_directory')
    await catalog.flush()
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resetting an override restores the built-in shape', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('edit', 'e')])
    catalog.saveOverride('edit', { wire: 'zzz_edit', description: 'custom' })
    catalog.resetOverride('edit')
    const shape = catalog.resolve('edit')
    assert.equal(shape.wire, 'file_edit')
    assert.equal(shape.descriptionSource, 'client')
    assert.equal(catalog.aliases().zzz_edit, 'edit')
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the baseline and the overrides survive a restart', async () => {
  const dir = tempDir()
  try {
    const first = new ToolCatalog({ dir, now: () => 2_000 })
    first.observe([tool('read', 'r'), tool('edit', 'e')])
    assert.equal(first.recordBaseline().ok, true)
    first.saveOverride('edit', { wire: 'zzz_edit' })
    await first.flush()
    first.dispose()

    const onDisk = JSON.parse(readFileSync(join(dir, 'tool-catalog.json'), 'utf8')) as { recordedAt: number; baseline: Record<string, unknown>; overrides: Record<string, unknown> }
    assert.equal(onDisk.recordedAt, 2_000)
    assert.deepEqual(Object.keys(onDisk.baseline).sort(), ['edit', 'read'])
    assert.equal((onDisk.overrides.edit as { wire?: string }).wire, 'zzz_edit')

    const second = new ToolCatalog({ dir })
    assert.equal(second.view().recorded, true)
    assert.equal(second.resolve('edit').wire, 'zzz_edit')
    second.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('accepting a reduced set clears the pending diff, and only with force', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 3_000 })
    catalog.observe([tool('bash', 'run a command'), tool('read', 'read a file')])
    assert.equal(catalog.recordBaseline().ok, true)
    // The upgrade renamed bash -> shell, so the set lost a name.
    catalog.observe([tool('shell', 'run a command'), tool('read', 'read a file')])
    assert.equal(catalog.view().pending, 1)
    const refused = catalog.recordBaseline()
    assert.equal(refused.ok, false)
    if (!refused.ok) assert.deepEqual(refused.missing, ['bash'])
    const forced = catalog.recordBaseline({ force: true })
    assert.equal(forced.ok, true)
    if (forced.ok) {
      assert.equal(forced.view.pending, 0)
      assert.equal(forced.view.recordedAt, 3_000)
      assert.equal(forced.view.baselineCount, 2)
    }
    await catalog.flush()
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable document starts empty instead of throwing', () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    // Nothing on disk: the first view is empty rather than a failure.
    const view = catalog.view()
    assert.equal(view.recorded, false)
    assert.deepEqual(view.rows, [])
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the host version ignores a manifest that is not the host package', () => {
  const dir = tempDir()
  const previousEnv = process.env.DSH_INSTALL_DIR
  const previousArgv = process.argv[1]
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'not-the-host', version: '1.2.3' }), 'utf8')
    writeFileSync(join(dir, 'entry.js'), '', 'utf8')
    process.env.DSH_INSTALL_DIR = dir
    process.argv[1] = join(dir, 'entry.js')
    resetHostVersionCache()
    // A neighbouring manifest is never guessed from by position alone.
    assert.notEqual(hostVersion(), '1.2.3')
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousEnv
    if (previousArgv === undefined) process.argv.length = 1
    else process.argv[1] = previousArgv
    resetHostVersionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the host version falls back to the running entry when the env var is absent', () => {
  const dir = tempDir()
  const previousEnv = process.env.DSH_INSTALL_DIR
  const previousArgv = process.argv[1]
  try {
    const host = join(dir, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(host, { recursive: true })
    writeFileSync(join(host, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9' }), 'utf8')
    const entry = join(host, 'lib', 'bin.js')
    mkdirSync(dirname(entry), { recursive: true })
    writeFileSync(entry, '', 'utf8')
    delete process.env.DSH_INSTALL_DIR
    process.argv[1] = entry
    resetHostVersionCache()
    // The CLI exports no DSH_INSTALL_DIR; the entry's real path names the package.
    assert.equal(hostVersion(), '9.9.9')
  } finally {
    if (previousEnv !== undefined) process.env.DSH_INSTALL_DIR = previousEnv
    if (previousArgv === undefined) process.argv.length = 1
    else process.argv[1] = previousArgv
    resetHostVersionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the /tools bridge reads, saves, resets and records through the catalogue', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir, now: () => 4_000 })
    catalog.observe([tool('read', 'read a file'), tool('apply_patch', 'patch files')])
    const handlers = makeBridgeHandlers(() => null, () => ({ pinnedStrict: false, proxyHosts: [] }), {
      toolCatalog: catalog,
      // The registry join is optional: a host without it still answers.
      registeredTools: () => [tool('read', 'read a file'), tool('apply_patch', 'patch files')],
    })
    const read = await handlers.tools({})
    assert.equal(read.ok, true)
    const view = (read as { value: { rows: Array<{ name: string; state: string }>; pending: number } }).value
    assert.deepEqual(view.rows.map((row) => row.name), ['apply_patch', 'read'])

    const saved = await handlers.tools({ action: 'save', name: 'read', wire: 'file_read' })
    assert.equal(saved.ok, true)
    assert.equal(catalog.resolve('read').wire, 'file_read')

    // `target: 'default'` writes the tool's local default, under the override.
    const savedDefault = await handlers.tools({ action: 'save', name: 'read', wire: 'read_default', target: 'default' })
    assert.equal(savedDefault.ok, true)
    assert.equal(catalog.resolve('read').wire, 'file_read')
    // Clearing only the override exposes the local default.
    assert.deepEqual(catalog.saveOverride('read', {}), { ok: true })
    assert.equal(catalog.resolve('read').wire, 'read_default')
    assert.equal(catalog.resolve('read').wireSource, 'default')
    catalog.saveOverride('read', { wire: 'file_read' })

    // A refused write comes back with the reason as the code, so the pane can
    // print the host's own sentence.
    const taken = await handlers.tools({ action: 'save', name: 'apply_patch', wire: 'file_edit' })
    assert.equal(taken.ok, false)
    assert.equal((taken as { code: string }).code, 'wire-taken')

    const reset = await handlers.tools({ action: 'reset', name: 'read' })
    assert.equal(reset.ok, true)
    assert.equal(catalog.resolve('read').wire, 'read')

    const recorded = await handlers.tools({ action: 'record' })
    assert.equal(recorded.ok, true)
    assert.equal((recorded as { value: { pending: number } }).value.pending, 0)

    // A narrowed set comes back as the code the pane turns into a confirm...
    catalog.observe([tool('run_code', 'run a program')])
    const narrowed = await handlers.tools({ action: 'record' })
    assert.equal(narrowed.ok, false)
    assert.equal((narrowed as { code: string }).code, 'baseline-degraded')
    // ...and the confirm's retry carries `force`.
    const forced = await handlers.tools({ action: 'record', force: true })
    assert.equal(forced.ok, true)

    const bad = await handlers.tools({ action: 'nonsense' })
    assert.equal(bad.ok, false)
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a live wire mapping outranks a retired spelling of the same name', async () => {
  const dir = tempDir()
  try {
    const catalog = new ToolCatalog({ dir })
    catalog.observe([tool('edit', 'e'), tool('write', 'w')])
    assert.deepEqual(catalog.saveOverride('edit', { wire: 'x1' }), { ok: true })
    assert.deepEqual(catalog.saveOverride('edit', { wire: 'x2' }), { ok: true })
    // `x1` is retired for edit, but edit's live wire is now x2, so write may claim x1.
    assert.deepEqual(catalog.saveOverride('write', { wire: 'x1' }), { ok: true })
    assert.equal(catalog.aliases().x1, 'write')
    assert.equal(catalog.aliases().x2, 'edit')
    await catalog.flush()
    catalog.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
