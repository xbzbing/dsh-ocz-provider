/**
 * The client version the plugin impersonates, and the User-Agent string built
 * from it. SHARED by the Host and the browser half, so it stays
 * dependency-free (no node imports): the card validates a draft with
 * {@link parseZenClientVersion} and every request re-checks the stored value
 * with {@link sanitizeZenClientVersion}, so a hand-edited profile patch can
 * neither put a malformed segment on the wire nor fail a request.
 *
 * The lane fingerprints the client's 2.x shape `opencode/latest/<version>/cli`,
 * so only the VERSION segment is configurable: the channel and the `cli`
 * identity are what keeps one request inside a single generation, and a 1.x
 * string (`opencode/1.18.31 (darwin 27.0.0; arm64)`) belongs to a recipe this
 * plugin no longer sends.
 */

/** Channel segment of the client's User-Agent (constant for every 2.x build). */
export const ZEN_UA_CHANNEL = 'latest'

/** The only `x-opencode-client` value the wire ever carries. */
export const DEFAULT_ZEN_CLIENT = 'cli'

/**
 * The version shipped in this build — the client release whose fingerprint was
 * last measured (2026-12-05: Desktop 2.4.5). A settings save overrides it, so
 * following a client upgrade is a card edit, not a rebuild.
 */
export const DEFAULT_ZEN_CLIENT_VERSION = '2.4.5'

/** `2.4.5`, optionally with a pre-release or build tail (`3.0.0-beta.1`). */
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * Bound on the stored segment. A hand-edited profile patch is an input this
 * plugin tolerates, and an unbounded value would ride on every request as a
 * ~100 KB `user-agent` instead of falling back like any other bad segment.
 */
export const MAX_ZEN_CLIENT_VERSION_LENGTH = 64

/**
 * Strict boundary (the settings editor): trims, treats empty as "use the
 * built-in", and throws a user-facing message otherwise.
 */
export function parseZenClientVersion(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Client version must be a string')
  const value = input.trim()
  if (value === '') return ''
  if (value.length > MAX_ZEN_CLIENT_VERSION_LENGTH || !VERSION.test(value)) {
    throw new Error(`Invalid client version: ${value.slice(0, MAX_ZEN_CLIENT_VERSION_LENGTH)} (expected e.g. 2.4.5)`)
  }
  return value
}

/**
 * Lenient boundary (every request): an invalid or absent value falls back to
 * the built-in instead of failing a wire call.
 */
export function sanitizeZenClientVersion(input: unknown): string {
  if (typeof input !== 'string') return ''
  const value = input.trim()
  return value.length <= MAX_ZEN_CLIENT_VERSION_LENGTH && VERSION.test(value) ? value : ''
}

/** The User-Agent for a version segment (empty = the built-in release). */
export function zenUserAgentString(version?: string): string {
  const segment = sanitizeZenClientVersion(version) || DEFAULT_ZEN_CLIENT_VERSION
  return `opencode/${ZEN_UA_CHANNEL}/${segment}/${DEFAULT_ZEN_CLIENT}`
}
