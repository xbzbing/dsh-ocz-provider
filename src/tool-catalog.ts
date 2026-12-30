/**
 * The known-tools catalogue behind the wire's tool shaping: what dsh shipped,
 * what the host carries today, and the operator's per-tool overrides.
 *
 * A lane refuses on tool NAME, PARAMETER SHAPE and DESCRIPTION
 * (docs/wire-fingerprint.md), so a dsh upgrade that adds or renames a tool is a
 * wire change nobody can see from the settings card. This module keeps a
 * BASELINE — the tool set recorded while the lane was answering — beside what
 * the plugin sees NOW, and turns the difference into rows the modal can show.
 *
 * State lives in `<stateDir>/tool-catalog.json`, not in the settings schema:
 * one description runs to ~1 KB and the settings form re-serializes its whole
 * document twice per read.
 *
 * Two views feed the comparison and they are NOT equivalent: `observed` is the
 * `tools` array a real request carried, i.e. the truth for this preset;
 * `registered` is the host's registry before the preset narrows it
 * (`apply_patch` off, `office_*` only after its skill loads), read through
 * `schemas()` -> `getAll()` -> `names()` because a 0.2.3 service only answers
 * the last one outside a turn. The baseline is recorded by 录入基线 ALONE and
 * from observed entries alone: freezing it from a request turned one narrowed
 * set into a permanent reference.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  CLIENT_TOOL_DESCRIPTIONS,
  DEFAULT_TOOL_DESCRIPTIONS,
  TOOL_NAME_ALIASES,
} from './adapter/messages.ts'
import { stateDir } from './paths.ts'
import { SHIPPED_TOOL_BASELINE } from './tool-baseline.ts'

/** One tool entry as a request or the host registry spells it. An EMPTY
 *  description is not "no text": it marks a registry row that could only report
 *  the name (see `registeredToolList`), so it never counts as drift. */
export interface ObservedTool {
  name: string
  description: string
}

/** Where a tool was last seen. `observed` outranks `registered` (see module note). */
export type ToolSource = 'observed' | 'registered'

/** One baseline entry: enough to notice a rewrite without storing the text. */
interface BaselineEntry {
  chars: number
  descHash: string
}

/** What the operator changed for one tool; an empty field means "built-in". */
export interface ToolOverride {
  wire?: string
  description?: string
}

/** The on-disk document. Every field is plain JSON; no schema lives here. */
export interface ToolCatalogDocument {
  version: 1
  /** Host version the baseline was recorded under ('' when unreadable). */
  dshVersion: string
  /** Epoch ms of 录入基线. */
  recordedAt: number
  /** sha256 over the baseline's sorted names — cheap "did the set move". */
  fingerprint: string
  baseline: Record<string, BaselineEntry>
  /** What is on the wire today, per name. `description` is the text the tool
   *  actually rode with: the editor's 原文, and the only way to show it for a
   *  tool the host registry does not carry. */
  seen: Record<string, { chars: number; descHash: string; seenAt: number; source: ToolSource; description?: string }>
  overrides: Record<string, ToolOverride>
  /** The operator's default values for a tool, layered over the shipped
   *  baseline defaults and under the per-machine override. */
  defaults: Record<string, ToolOverride>
  /** Wire spellings that no longer apply but must still resolve in a reply —
   *  an alias change mid-session would otherwise break the tool call already
   *  in flight (`TOOL_NAME_ALIASES` extension). */
  retired: Record<string, string>
}

/**
 * The state a row's tool is in, relative to the baseline.
 *
 * `unseen` is the registry's own claim: the host CAN offer a tool this preset
 * never sent. The baseline only ever holds observed names, so such a row is not
 * drift — counting it as `added` left a permanent "N differ" that recording
 * could never clear.
 */
export type ToolRowState = 'ok' | 'added' | 'drifted' | 'renamed' | 'gone' | 'unseen'

/** One row of the modal's 工具名录 table. */
export interface ToolCatalogRow {
  name: string
  /** The name that rides the wire. */
  wire: string
  /** `custom` = the per-machine override, `default` = a local default,
   *  `builtin` = the shipped baseline default, `identity` = unchanged. */
  wireSource: 'custom' | 'default' | 'builtin' | 'identity'
  /** The description text that would ride the wire. */
  description: string
  /** `client` = the official client's own wording, `custom` = operator,
   *  `default` = local default, `builtin` = the text this plugin ships,
   *  `host` = dsh's. */
  descriptionSource: 'client' | 'custom' | 'default' | 'builtin' | 'host'
  chars: number
  state: ToolRowState
  /** The shipped baseline default wire: the editor's "no local edits" value. */
  builtinWire: string
  /** Undefined = the host's own text (nothing built in to restore). */
  builtinDescription?: string
  /** The wire with local defaults but no per-machine override. */
  defaultWire: string
  /** The description with local defaults but no per-machine override. */
  defaultDescription?: string
  /** The host's own text, when the catalogue has it, so the editor can tell
   *  "clear the local default" from "save the host text as the default". */
  hostDescription?: string
  /** For `renamed`: the baseline name this one took over. */
  renamedFrom?: string
  seenAt: number
  source: ToolSource
}

/** The /tools view. */
export interface ToolCatalogView {
  /** Host version the baseline was recorded under; '' when it could not be read. */
  dshVersion: string
  recordedAt: number
  /** Host version readable right now ('' when unavailable). */
  currentDshVersion: string
  /** Tools the recorded baseline holds (0 when not recorded). */
  baselineCount: number
  /** Tools the last real request carried (the set a new baseline would freeze). */
  observedCount: number
  /** Rows that differ from the baseline, in the order the table shows them. */
  pending: number
  /** The baseline exists; false means the table only shows today's set. */
  recorded: boolean
  rows: ToolCatalogRow[]
}

/** How a name would ride the wire, merge order: override > local default >
 *  shipped baseline default > as-is. */
export interface ResolvedToolShape {
  wire: string
  wireSource: 'custom' | 'default' | 'builtin' | 'identity'
  /** Undefined means "keep the host text" (still runs rewriteToolText). */
  description?: string
  descriptionSource: 'client' | 'custom' | 'default' | 'builtin' | 'host'
}

/** sha256 of the client name's description, truncated — a rewrite detector. */
export function descriptionHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * The digest stored for one seen entry: '' when the registry could only report
 * a name. An empty digest means "unknown text", so it never reads as a rewrite.
 */
function entryDigest(description: string, source: ToolSource): string {
  return source === 'registered' && description === '' ? '' : descriptionHash(description)
}

/** sha256 over the sorted name list; the set-level "did it move" answer. */
export function toolFingerprint(names: readonly string[]): string {
  return createHash('sha256').update([...names].sort().join('\n'), 'utf8').digest('hex').slice(0, 16)
}

/** A tool wire name the lane and the client both accept. */
const WIRE_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** Why a proposed override was refused, or undefined when it is usable. */
export type OverrideRejection = 'tool-unknown' | 'wire-invalid' | 'wire-taken'

/** Why 录入基线 was refused: nothing observed yet, or a narrowed set. */
export type BaselineRejection = 'baseline-empty' | 'baseline-degraded'

/** The outcome of 录入基线; a refusal carries the numbers the confirm needs. */
export type BaselineRecordResult =
  | { ok: true; view: ToolCatalogView }
  | { ok: false; reason: BaselineRejection; observed: number; baseline: number; missing: string[] }

const EMPTY: ToolCatalogDocument = {
  version: 1,
  dshVersion: '',
  recordedAt: 0,
  fingerprint: '',
  baseline: {},
  seen: {},
  overrides: {},
  defaults: {},
  retired: {},
}

/** A non-empty string field, or undefined (an empty field means "unset"). */
function present(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

/**
 * Resolve one tool's wire shape from a document.
 * @param name - the host's tool name.
 * @param overrides - the per-machine override table.
 * @param defaults - the per-machine default table (under the override).
 * @returns the wire name, where it came from, and the description to send.
 */
export function resolveToolShape(
  name: string,
  overrides: Readonly<Record<string, ToolOverride>> = {},
  defaults: Readonly<Record<string, ToolOverride>> = {},
): ResolvedToolShape {
  const custom = overrides[name]
  const local = defaults[name]
  const shipped = SHIPPED_TOOL_BASELINE[name]
  const customWire = present(custom?.wire)
  const localWire = present(local?.wire)
  const shippedWire = present(shipped?.wire)
  const wire = customWire ?? localWire ?? shippedWire ?? name
  const wireSource = customWire !== undefined
    ? 'custom'
    : localWire !== undefined
      ? 'default'
      : shippedWire !== undefined
        ? 'builtin'
        : 'identity'
  const customText = present(custom?.description)
  if (customText !== undefined) {
    return { wire, wireSource, description: customText, descriptionSource: 'custom' }
  }
  const localText = present(local?.description)
  if (localText !== undefined) {
    return { wire, wireSource, description: localText, descriptionSource: 'default' }
  }
  // Keyed by the HOST name: the client's wording travels with the capability,
  // not with the wire spelling we happen to give it (`edit` ships as
  // `file_edit`, and the lane refused the host text under that name).
  const clientText = CLIENT_TOOL_DESCRIPTIONS[name]
  if (clientText !== undefined) {
    return { wire, wireSource, description: clientText, descriptionSource: 'client' }
  }
  const shippedText = present(shipped?.description)
  if (shippedText !== undefined) {
    return { wire, wireSource, description: shippedText, descriptionSource: 'builtin' }
  }
  const conventionText = DEFAULT_TOOL_DESCRIPTIONS[name]
  if (conventionText !== undefined) {
    return { wire, wireSource, description: conventionText, descriptionSource: 'builtin' }
  }
  return { wire, wireSource, descriptionSource: 'host' }
}

/**
 * The reply-side alias table: retired spellings first, then the shipped wire
 * names, local defaults and overrides. Later entries win, so a live mapping
 * always outranks a spelling that merely used to apply.
 * @param overrides - the per-machine override table.
 * @param defaults - the per-machine default table.
 * @param retired - wire spellings that stopped applying.
 */
export function toolAliases(
  overrides: Readonly<Record<string, ToolOverride>> = {},
  defaults: Readonly<Record<string, ToolOverride>> = {},
  retired: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const table: Record<string, string> = { ...retired }
  for (const [wire, host] of Object.entries(TOOL_NAME_ALIASES)) table[wire] = host
  for (const [host, entry] of Object.entries(defaults)) {
    if (entry.wire !== undefined && entry.wire !== '') table[entry.wire] = host
  }
  for (const [host, override] of Object.entries(overrides)) {
    if (override.wire !== undefined && override.wire !== '') table[override.wire] = host
  }
  return table
}

/**
 * Compare the current set against the baseline.
 * @param baseline - the recorded names with their description digests.
 * @param current - what is seen now (observed outranks registered).
 * @returns added / removed / renamed / drifted buckets, all name-keyed.
 */
export function diffToolSets(
  baseline: Readonly<Record<string, BaselineEntry>>,
  current: Readonly<Record<string, { descHash: string }>>,
): {
  added: string[]
  removed: string[]
  renamed: Array<{ from: string; to: string }>
  drifted: string[]
} {
  const added = Object.keys(current).filter((name) => baseline[name] === undefined).sort()
  const removed = Object.keys(baseline).filter((name) => current[name] === undefined).sort()
  const drifted = Object.keys(current)
    .filter((name) => {
      const before = baseline[name]
      const now = current[name]
      // '' = the text is unknown on that side (a names-only registry row), which
      // is not evidence that the wording moved.
      return before !== undefined && now !== undefined && before.descHash !== '' && now.descHash !== '' && before.descHash !== now.descHash
    })
    .sort()
  // A rename keeps the description digest, so it is visible even though the
  // names differ — the cheapest upgrade to explain (`bash` -> `shell`).
  const renamed: Array<{ from: string; to: string }> = []
  const taken = new Set<string>()
  for (const from of removed) {
    const digest = baseline[from]!.descHash
    const to = digest === ''
      ? undefined
      : added.find((candidate) => !taken.has(candidate) && current[candidate]!.descHash === digest)
    if (to !== undefined) {
      taken.add(to)
      renamed.push({ from, to })
    }
  }
  const renamedTo = new Set(renamed.map((pair) => pair.to))
  const renamedFrom = new Set(renamed.map((pair) => pair.from))
  return {
    added: added.filter((name) => !renamedTo.has(name)),
    removed: removed.filter((name) => !renamedFrom.has(name)),
    renamed,
    drifted,
  }
}

/** Read a name/description pair out of either lane's tool entry shape. */
export function observedToolsFrom(entries: unknown, flat: boolean): ObservedTool[] {
  if (!Array.isArray(entries)) return []
  const out: ObservedTool[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { name?: unknown; description?: unknown; function?: { name?: unknown; description?: unknown } }
    const name = flat ? record.name : record.function?.name
    const description = flat ? record.description : record.function?.description
    if (typeof name !== 'string' || name === '') continue
    out.push({ name, description: typeof description === 'string' ? description : '' })
  }
  return out
}

/** The package whose manifest carries the running host's version. */
const HOST_PACKAGE = '@deepseek-ai/dsh'

/** The version in `dir`'s own manifest, or in the nested install one level
 *  below it (a bundled runtime keeps the package under `node_modules`). */
function readHostVersion(dir: string): string {
  for (const candidate of [dir, join(dir, 'node_modules', '@deepseek-ai', 'dsh')]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'))
      const record = parsed as { name?: unknown; version?: unknown }
      if (record.name === HOST_PACKAGE && typeof record.version === 'string' && record.version !== '') return record.version
    } catch {
      // Try the next candidate; an unreadable manifest just yields ''.
    }
  }
  return ''
}

/** Walk up from a path until a manifest names the host package. */
function walkUpHostVersion(start: string): string {
  let dir = start
  for (let depth = 0; depth < 5; depth++) {
    const version = readHostVersion(dir)
    if (version !== '') return version
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}

/**
 * The installed host version, read once.
 *
 * `DSH_INSTALL_DIR` is the host's own declaration, but the host process does
 * not always export it (the CLI does not), so the fallbacks walk the real path
 * of the running entry and then the node binary's directory — a bundled
 * runtime keeps the host beside its interpreter.
 */
let hostVersionCache: string | undefined
export function hostVersion(): string {
  if (hostVersionCache !== undefined) return hostVersionCache
  const declared = process.env.DSH_INSTALL_DIR?.trim()
  hostVersionCache = declared === undefined || declared === '' ? '' : readHostVersion(declared)
  if (hostVersionCache === '') {
    const entry = process.argv[1]
    if (entry !== undefined) {
      try {
        hostVersionCache = walkUpHostVersion(dirname(realpathSync(entry)))
      } catch {
        // A host launched without a resolvable script path keeps the fallback.
      }
    }
  }
  if (hostVersionCache === '') hostVersionCache = walkUpHostVersion(dirname(process.execPath))
  return hostVersionCache
}

/** Test seam: forget the cached host version. */
export function resetHostVersionCache(): void {
  hostVersionCache = undefined
}

/** Debounce window for the observation write (one request per chat turn). */
const FLUSH_MS = 30_000

export interface ToolCatalogOptions {
  /** State root; defaults to `stateDir()`. */
  dir?: string
  now?: () => number
  logger?: { warn(message: string): void; info(message: string): void }
}

/**
 * The catalogue: one document, loaded once, written atomically.
 *
 * `observe()` is called on every shaped request, so it never throws and never
 * blocks: a bad state file costs the table, not the chat.
 */
export class ToolCatalog {
  readonly path: string
  readonly #now: () => number
  readonly #logger: ToolCatalogOptions['logger']
  #doc: ToolCatalogDocument | undefined
  #dirty = false
  #timer: ReturnType<typeof setTimeout> | null = null
  #lastFlush = 0

  constructor(options: ToolCatalogOptions = {}) {
    this.path = join(options.dir ?? stateDir(), 'tool-catalog.json')
    this.#now = options.now ?? Date.now
    this.#logger = options.logger
  }

  /** The current document (loaded on first use; a bad file reads as empty). */
  document(): ToolCatalogDocument {
    this.#doc ??= this.#load()
    return this.#doc
  }

  #load(): ToolCatalogDocument {
    try {
      if (!existsSync(this.path)) return { ...EMPTY, baseline: {}, seen: {}, overrides: {}, defaults: {}, retired: {} }
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { ...EMPTY, baseline: {}, seen: {}, overrides: {}, defaults: {}, retired: {} }
      const record = parsed as Partial<ToolCatalogDocument>
      return {
        version: 1,
        dshVersion: typeof record.dshVersion === 'string' ? record.dshVersion : '',
        recordedAt: typeof record.recordedAt === 'number' ? record.recordedAt : 0,
        fingerprint: typeof record.fingerprint === 'string' ? record.fingerprint : '',
        baseline: isRecord(record.baseline) ? (record.baseline as Record<string, BaselineEntry>) : {},
        seen: isRecord(record.seen) ? (record.seen as ToolCatalogDocument['seen']) : {},
        overrides: isRecord(record.overrides) ? (record.overrides as Record<string, ToolOverride>) : {},
        defaults: isRecord(record.defaults) ? (record.defaults as Record<string, ToolOverride>) : {},
        retired: isRecord(record.retired) ? (record.retired as Record<string, string>) : {},
      }
    } catch (err) {
      this.#logger?.warn(
        `oc2dsh: tool-catalog unreadable (${err instanceof Error ? err.message : String(err)}); starting empty`,
      )
      return { ...EMPTY, baseline: {}, seen: {}, overrides: {}, defaults: {}, retired: {} }
    }
  }

  /** The shape one host tool rides the wire with, overrides and defaults applied. */
  resolve(name: string): ResolvedToolShape {
    const doc = this.document()
    return resolveToolShape(name, doc.overrides, doc.defaults)
  }

  /** The reply-side alias table for this process. */
  aliases(): Record<string, string> {
    const doc = this.document()
    return toolAliases(doc.overrides, doc.defaults, doc.retired)
  }

  /**
   * Record what a request actually carried. This only moves `seen`: the
   * baseline is the one reference an upgrade is measured against, so it is
   * written by 录入基线 alone. Freezing it automatically from whichever request
   * happened to arrive first froze a narrowed set once (a program-execution
   * request carries `run_code` alone) and cost the only history there was.
   */
  observe(tools: readonly ObservedTool[]): void {
    if (tools.length === 0) return
    if (this.#replaceSeen(this.document(), tools, 'observed', this.#now())) this.#schedule()
  }

  /**
   * The `seen` table holds the CURRENT set, not a history: a name that a newer
   * observation no longer carries is dropped, which is what lets the diff name
   * a rename instead of reporting an add beside a stale entry. The baseline is
   * the history.
   * @returns whether anything moved.
   */
  #replaceSeen(doc: ToolCatalogDocument, tools: readonly ObservedTool[], source: ToolSource, at: number): boolean {
    let changed = false
    const incoming = new Map(tools.map((tool) => [tool.name, entryDigest(tool.description, source)]))
    for (const [name, entry] of Object.entries(doc.seen)) {
      if (entry.source !== source) continue
      if (incoming.has(name)) continue
      delete doc.seen[name]
      changed = true
    }
    for (const tool of tools) {
      const digest = incoming.get(tool.name)!
      const prior = doc.seen[tool.name]
      // An observation outranks a registry entry for the same name.
      if (prior !== undefined && prior.source === 'observed' && source === 'registered') continue
      // A registry row that could only report a name must not erase text this
      // document already knows: the description digest is what the diff reads.
      if (prior !== undefined && digest === '' && prior.descHash !== '') continue
      if (prior !== undefined && prior.descHash === digest && prior.source === source) {
        prior.seenAt = at
        if (prior.description === undefined) {
          // An older document kept only the digest; backfill the text so the
          // editor has something to prefill.
          prior.description = tool.description
          changed = true
        }
        continue
      }
      doc.seen[tool.name] = { chars: tool.description.length, descHash: digest, seenAt: at, source, description: tool.description }
      changed = true
    }
    return changed
  }

  /** Record the host registry's view (early warning only — see the module note). */
  observeRegistered(tools: readonly ObservedTool[]): void {
    if (tools.length === 0) return
    const doc = this.document()
    // The registry carries tools this preset never sends, and an observation
    // outranks it for any name both know.
    if (this.#replaceSeen(doc, tools, 'registered', this.#now())) this.#schedule()
  }

  /**
   * 录入基线: freeze what real requests carried as the reference for future
   * upgrades.
   *
   * Only OBSERVED entries qualify — a registry row is a tool the preset may
   * never send, so freezing it would invent drift. A set that looks narrowed is
   * refused unless the operator forces it: one tool is a program-execution
   * shape, and a set that lost names is also what a genuine upgrade looks like,
   * so neither may overwrite the only reference silently.
   * @param options - `force` accepts a narrowed set.
   */
  recordBaseline(options: { force?: boolean } = {}): BaselineRecordResult {
    const doc = this.document()
    const observed = Object.entries(doc.seen).filter(([, entry]) => entry.source === 'observed')
    const names = observed.map(([name]) => name)
    const baselineCount = Object.keys(doc.baseline).length
    if (names.length === 0) {
      return { ok: false, reason: 'baseline-empty', observed: 0, baseline: baselineCount, missing: [] }
    }
    const missing = Object.keys(doc.baseline).filter((name) => doc.seen[name]?.source !== 'observed')
    const degraded = names.length < 2 || missing.length > 0
    if (degraded && options.force !== true) {
      return { ok: false, reason: 'baseline-degraded', observed: names.length, baseline: baselineCount, missing }
    }
    doc.recordedAt = this.#now()
    doc.fingerprint = toolFingerprint(names)
    doc.dshVersion = hostVersion()
    doc.baseline = Object.fromEntries(
      observed.map(([name, entry]) => [name, { chars: entry.chars, descHash: entry.descHash }]),
    )
    this.#dirty = true
    void this.flush()
    return { ok: true, view: this.view() }
  }

  /**
   * Write one override. An empty `wire`/`description` clears that field back to
   * the tool's default; a wire that another live tool already uses is refused,
   * because two tools on one wire name cannot be told apart in a reply.
   */
  saveOverride(name: string, override: ToolOverride): { ok: true } | { ok: false; reason: OverrideRejection } {
    return this.#save(name, override, 'override')
  }

  /** Write one tool's local default value (under the override, over the shipped default). */
  saveDefault(name: string, override: ToolOverride): { ok: true } | { ok: false; reason: OverrideRejection } {
    return this.#save(name, override, 'default')
  }

  #save(name: string, override: ToolOverride, target: 'override' | 'default'): { ok: true } | { ok: false; reason: OverrideRejection } {
    const doc = this.document()
    if (doc.seen[name] === undefined && SHIPPED_TOOL_BASELINE[name] === undefined) return { ok: false, reason: 'tool-unknown' }
    const wire = override.wire?.trim() ?? ''
    if (wire !== '' && !WIRE_NAME.test(wire)) return { ok: false, reason: 'wire-invalid' }
    if (wire !== '' && wire !== name) {
      // Every other tool's EFFECTIVE wire, identity included: a wire equal to
      // another host tool's own name would make the reply alias ambiguous.
      const otherNames = new Set([
        ...Object.keys(doc.seen),
        ...Object.keys(doc.overrides),
        ...Object.keys(doc.defaults),
        ...Object.keys(SHIPPED_TOOL_BASELINE),
      ])
      for (const otherName of otherNames) {
        if (otherName === name) continue
        const effective = present(doc.overrides[otherName]?.wire)
          ?? present(doc.defaults[otherName]?.wire)
          ?? present(SHIPPED_TOOL_BASELINE[otherName]?.wire)
          ?? otherName
        if (effective === wire) return { ok: false, reason: 'wire-taken' }
      }
    }
    const table = target === 'override' ? doc.overrides : doc.defaults
    const previous = table[name]
    // The alias that was on the wire until now has to keep resolving: a rename
    // between two requests of one turn would otherwise strand the tool call.
    if (previous?.wire !== undefined && previous.wire !== '' && previous.wire !== wire) {
      doc.retired[previous.wire] = name
    }
    const next: ToolOverride = {}
    if (wire !== '') next.wire = wire
    const description = override.description ?? ''
    if (description !== '') next.description = description
    if (next.wire === undefined && next.description === undefined) delete table[name]
    else table[name] = next
    this.#dirty = true
    void this.flush()
    return { ok: true }
  }

  /** Drop one tool's local edits: its shipped baseline default comes back. */
  resetOverride(name: string): void {
    const doc = this.document()
    const previous = doc.overrides[name]
    if (previous?.wire !== undefined && previous.wire !== '') doc.retired[previous.wire] = name
    const previousDefault = doc.defaults[name]
    if (previousDefault?.wire !== undefined && previousDefault.wire !== '') doc.retired[previousDefault.wire] = name
    delete doc.overrides[name]
    delete doc.defaults[name]
    this.#dirty = true
    void this.flush()
  }

  /**
   * The modal's table: today's set (registered + observed) diffed against the
   * baseline, one row per name either may carry.
   * @param registered - the host registry's current view; omitted = observed only.
   */
  view(registered: readonly ObservedTool[] = []): ToolCatalogView {
    const doc = this.document()
    // A text-less row means the registry could only name the tool (the
    // `names()` rung), and that list is every name the host CAN offer, preset
    // or not. Beside real observations it would read as drift nobody asked
    // for, so it only fills a table that has nothing else to show; a row with
    // text is preset-accurate and always merges.
    const observedNow = Object.values(doc.seen).some((entry) => entry.source === 'observed')
    const textRows = registered.filter((tool) => tool.description !== '')
    if (textRows.length > 0) this.observeRegistered(textRows)
    const shown = observedNow ? textRows : registered
    const current: Record<string, { descHash: string; chars: number; seenAt: number; source: ToolSource; description?: string }> = {}
    for (const [name, entry] of Object.entries(doc.seen)) current[name] = { ...entry }
    // A registry entry for a name an observation already covers carries the
    // CURRENT text; it is not evidence, but it is the best prefill when the
    // stored observation predates the text being kept.
    for (const tool of shown) {
      const existing = current[tool.name]
      if (existing !== undefined && existing.source === 'observed') {
        // The observation stays the authority for WHAT rode the wire; the
        // registry only lends its text, and only when nothing was stored.
        if (existing.description === undefined) existing.description = tool.description
        continue
      }
      // A names-only refresh must not blank text this document already has.
      if (existing !== undefined && tool.description === '' && existing.description !== '') continue
      current[tool.name] = {
        chars: tool.description.length,
        descHash: entryDigest(tool.description, 'registered'),
        seenAt: doc.seen[tool.name]?.seenAt ?? this.#now(),
        source: 'registered',
        description: tool.description,
      }
    }
    // The diff is observed-vs-baseline: the baseline holds observed names only,
    // and the registry's own list is a MAY-offer set, so a registry-only row is
    // `unseen` rather than a change nobody can clear by recording.
    const observed: Record<string, { descHash: string }> = {}
    for (const [name, entry] of Object.entries(current)) {
      if (entry.source === 'observed') observed[name] = { descHash: entry.descHash }
    }
    // No baseline = nothing to compare against: every row would read "added",
    // which is noise on a fresh install. The header says the baseline is unset.
    const diff = doc.recordedAt === 0
      ? { added: [] as string[], removed: [] as string[], renamed: [] as Array<{ from: string; to: string }>, drifted: [] as string[] }
      : diffToolSets(doc.baseline, observed)
    const addedSet = new Set(diff.added)
    const driftedSet = new Set(diff.drifted)
    const renamedFrom = new Map(diff.renamed.map((pair) => [pair.to, pair.from]))
    const renamedFromSet = new Set(diff.renamed.map((pair) => pair.from))

    const rows: ToolCatalogRow[] = []
    const names = Object.keys(current).sort()
    for (const name of names) {
      const entry = current[name]!
      const shape = this.resolve(name)
      const builtin = resolveToolShape(name)
      const localDefault = resolveToolShape(name, {}, doc.defaults)
      const state: ToolRowState = addedSet.has(name)
        ? 'added'
        : renamedFrom.has(name)
          ? 'renamed'
          : driftedSet.has(name)
            ? 'drifted'
            : entry.source === 'registered' && doc.recordedAt !== 0
              // The registry's own list is a MAY-offer set: this preset never
              // sent it, so it is not drift and recording must not be the only
              // way to clear it.
              ? 'unseen'
              : 'ok'
      rows.push({
        name,
        wire: shape.wire,
        wireSource: shape.wireSource,
        description: shape.description ?? entry.description ?? '',
        descriptionSource: shape.descriptionSource,
        chars: shape.description?.length ?? entry.chars,
        state,
        builtinWire: builtin.wire,
        ...(builtin.description === undefined ? {} : { builtinDescription: builtin.description }),
        defaultWire: localDefault.wire,
        ...(localDefault.description === undefined ? {} : { defaultDescription: localDefault.description }),
        ...(entry.description === undefined ? {} : { hostDescription: entry.description }),
        ...(renamedFrom.has(name) ? { renamedFrom: renamedFrom.get(name)! } : {}),
        seenAt: entry.seenAt,
        source: entry.source,
      })
    }
    // Baseline names nothing on this host lists any more: the operator needs to
    // see them to drop an override that would otherwise map a tool nobody sends.
    for (const name of diff.removed) {
      // A name the registry still lists was emitted above: it is `unseen`
      // (present on this host, not on the wire), not a removal.
      if (current[name] !== undefined) continue
      const shape = this.resolve(name)
      const builtin = resolveToolShape(name)
      const localDefault = resolveToolShape(name, {}, doc.defaults)
      const hostDescription = doc.seen[name]?.description
      rows.push({
        name,
        wire: shape.wire,
        wireSource: shape.wireSource,
        description: shape.description ?? '',
        descriptionSource: shape.descriptionSource,
        chars: shape.description?.length ?? 0,
        state: 'gone',
        builtinWire: builtin.wire,
        ...(builtin.description === undefined ? {} : { builtinDescription: builtin.description }),
        defaultWire: localDefault.wire,
        ...(localDefault.description === undefined ? {} : { defaultDescription: localDefault.description }),
        ...(hostDescription === undefined ? {} : { hostDescription }),
        seenAt: doc.seen[name]?.seenAt ?? 0,
        source: doc.seen[name]?.source ?? 'registered',
      })
    }
    const pending = rows.filter((row) =>
      (row.state === 'added' || row.state === 'drifted' || row.state === 'renamed' || row.state === 'gone')
      && !(row.state === 'gone' && renamedFromSet.has(row.name)),
    ).length
    return {
      dshVersion: doc.dshVersion,
      recordedAt: doc.recordedAt,
      currentDshVersion: hostVersion(),
      baselineCount: Object.keys(doc.baseline).length,
      observedCount: Object.values(doc.seen).filter((entry) => entry.source === 'observed').length,
      pending,
      recorded: doc.recordedAt !== 0,
      rows,
    }
  }

  #schedule(): void {
    this.#dirty = true
    if (this.#timer !== null) return
    const wait = Math.max(0, FLUSH_MS - (this.#now() - this.#lastFlush))
    this.#timer = setTimeout(() => {
      this.#timer = null
      void this.flush()
    }, wait)
    this.#timer.unref?.()
  }

  /** Write the document atomically; a failure costs the table, not the chat. */
  async flush(): Promise<void> {
    if (!this.#dirty) return
    this.#dirty = false
    this.#lastFlush = this.#now()
    const temp = `${this.path}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(temp, JSON.stringify(this.document(), null, 2), 'utf8')
      renameSync(temp, this.path)
    } catch (err) {
      this.#dirty = true
      this.#logger?.warn(
        `oc2dsh: could not persist the tool-catalog (${err instanceof Error ? err.message : String(err)}); the modal's baseline will be stale`,
      )
    }
  }

  /** Drop the debounce timer (tests and plugin disposal). */
  dispose(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
