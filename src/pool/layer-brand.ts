/**
 * Identity of this plugin's routing layer across a plugin reload
 * (docs/ip-pool.md R1).
 *
 * A reload re-imports this module, so `instanceof` cannot span generations: the
 * brand and the dispatcher a layer displaced live on the layer object and on
 * `globalThis` (fetch), never in module state.
 */

const BRAND = 'oc2dshRoutingLayer'
const DISPLACED = 'oc2dshDisplaced'
/** Symbol key: survives module eviction, stays out of every enumeration. */
const DISPLACED_FETCH = Symbol.for('oc2dsh.displaced.fetch')

function define(layer: object, key: string, value: unknown): void {
  try {
    Object.defineProperty(layer, key, { value, configurable: true, enumerable: false, writable: true })
  } catch {
    // a frozen/opaque object simply stays unmarked: the slot is then classified
    // as before rather than throwing out of an install
  }
}

/** Mark a freshly built layer as ours (the dispatcher does this in its constructor). */
export function brandLayer(layer: object): void {
  define(layer, BRAND, true)
}

/** Whether `value` is a routing layer one of our generations installed. */
export function isOwnLayer(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<string, unknown>)[BRAND] === true
}

/**
 * Record what `layer` displaced, so the generation that replaces it restores
 * the ORIGINAL dispatcher on uninstall rather than the corpse in between.
 */
export function rememberDisplaced(layer: object, previous: unknown): void {
  if (previous === null || previous === undefined) return
  define(layer, DISPLACED, previous)
}

/** The dispatcher `layer` displaced, or null when it was never recorded. */
export function displacedBy(layer: unknown): unknown {
  if (typeof layer !== 'object' || layer === null) return null
  const value = (layer as Record<string, unknown>)[DISPLACED]
  return value === undefined ? null : value
}

/** Remember the built-in fetch a swap displaced (an adopted layer restores it). */
export function rememberDisplacedFetch(previous: unknown): void {
  ;(globalThis as Record<symbol, unknown>)[DISPLACED_FETCH] = previous
}

/** The built-in fetch an earlier generation swapped out, or null. */
export function readDisplacedFetch(): unknown {
  const value = (globalThis as Record<symbol, unknown>)[DISPLACED_FETCH]
  return typeof value === 'function' ? value : null
}
