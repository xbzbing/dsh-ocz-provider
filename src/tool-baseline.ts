/**
 * The shipped tool-baseline defaults: the per-tool wire spellings (and
 * optional description text) the tool catalogue applies when neither the
 * operator's override nor a local default names one. The data lives in
 * `defaults/tool-baseline.json`, so a wire fix is a baseline edit rather than
 * a source table; `src/tool-catalog.ts` layers the operator's edits over it.
 *
 * Reading the file once at import keeps the wire path synchronous. A missing or
 * unreadable file reads as "no shipped defaults": the resolver then keeps the
 * host name and the request still shapes.
 */
import { readFileSync } from 'node:fs'

export interface ToolBaselineDefault {
  wire?: string
  description?: string
}

const EMPTY: Readonly<Record<string, ToolBaselineDefault>> = Object.freeze({})

function load(): Readonly<Record<string, ToolBaselineDefault>> {
  try {
    const url = new URL('../defaults/tool-baseline.json', import.meta.url)
    const parsed: unknown = JSON.parse(readFileSync(url, 'utf8'))
    const tools = (parsed as { tools?: unknown }).tools
    if (typeof tools !== 'object' || tools === null || Array.isArray(tools)) return EMPTY
    const out: Record<string, ToolBaselineDefault> = {}
    for (const [name, value] of Object.entries(tools as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const record = value as { wire?: unknown; description?: unknown }
      const entry: ToolBaselineDefault = {}
      if (typeof record.wire === 'string' && record.wire !== '') entry.wire = record.wire
      if (typeof record.description === 'string' && record.description !== '') entry.description = record.description
      if (entry.wire !== undefined || entry.description !== undefined) out[name] = entry
    }
    return out
  } catch {
    return EMPTY
  }
}

/** Host tool name -> the shipped default shape. */
export const SHIPPED_TOOL_BASELINE: Readonly<Record<string, ToolBaselineDefault>> = load()

/** The shipped default wire spelling for a host tool, if any. */
export function shippedWireOf(name: string): string | undefined {
  return SHIPPED_TOOL_BASELINE[name]?.wire
}

/** The shipped default description for a host tool, if any. */
export function shippedDescriptionOf(name: string): string | undefined {
  return SHIPPED_TOOL_BASELINE[name]?.description
}

/** Wire name -> host name, for the reply path's built-in alias table. */
export const SHIPPED_TOOL_ALIASES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SHIPPED_TOOL_BASELINE).flatMap(([host, shape]) =>
    shape.wire === undefined ? [] : [[shape.wire, host] as const],
  ),
)
