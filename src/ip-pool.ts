/**
 * ip-pool assembly — builds the ExitPool + RoutingInstaller from plugin
 * config and owns their lifecycle (docs/ip-pool.md §1.2).
 *
 * `undici` is imported lazily: this module loads only when ipPool.enabled is
 * true, so the default install keeps its dependency surface (pi-ai only).
 *
 * The runtime also exposes reconfigure(), so the settings namespace hot-applies
 * committed values (docs §5.1) — no restart for any knob, including enabled.
 */

import type { Opencode2dshConfig } from './config.ts'

import { join } from 'node:path'

import { ExitPool, gradeOf, type ExitNode } from './pool/pool.ts'
import { LOCAL_EXIT_ID } from './pool/usage.ts'
import { NO_EXIT_MESSAGE, exitProxyUri, type UndiciSeam } from './pool/dispatcher.ts'
import { mayEgressLocally, settleStatus, settleTransport } from './pool/outcome.ts'
import { parseManualProxy } from './proxy-entry.ts'
import { directEgressDirective, setRelayEgressSeams, type RelayEgressDecision } from './relay/egress.ts'
import { detectProxyProtocol, type ProxyProtocol } from './pool/protocol.ts'
import { TransportVerdicts } from './pool/transport.ts'
import { relayDirectFamily, resolveLocalIpFamily, type LocalIpFamily } from './pool/local-family.ts'
import type { AdmissionDeps, AdmissionResult } from './pool/admission.ts'
import type { InstallerDeps } from './pool/installer.ts'
import { Prober } from './pool/prober.ts'
import { SubscriptionFetcher } from './pool/subscription-fetcher.ts'
import { SingBoxSupervisor } from './pool/singbox.ts'
import { createRotateDelegate, setRotateDelegate } from './pool/rotate.ts'
import { pickSmokeContent } from './pool/smoke-content.ts'
import { stateDir } from './paths.ts'
import { closeLease, offerSlot, takeSlot, SLOT_GRACE_MS, type SlotLease } from './pool/slot-lease.ts'
import { offerRows, takeRows } from './pool/rows-lease.ts'
import { needsVerification } from './pool/row-state.ts'
import { loadPoolHealth, restorePoolHealth, startPoolHealthWriter } from './pool/pool-health.ts'

/** Data dir shared with the catalog cache (config.ts convention). */
function dataDir(): string {
  return stateDir()
}

/**
 * Liveness is judged by real requests, not by a timer (docs/ip-pool.md §4.3):
 * the routing layer's passive verdicts (pool.recordPassive / pool/transport.ts)
 * write the two-tier health directly, and a transport cut goes to
 * pool/transport.ts for diagnosis (relabel + revive, or strike) before it counts.
 */

/** The shared manual-entry parser (src/proxy-entry.ts), re-exported for callers of this module. */
export { parseManualProxy }

/**
 * Which health mark one probe verdict earns: a verified pass marks the exit
 * ok, a 429 marks it limited, and the trusted-source fallback — `admitted: true`
 * without having reached the exit — must NOT claim health (markUnverified,
 * docs/ip-pool.md §3.2). Exported so the mapping is testable without a network.
 */
export function applyProbeVerdict(
  pool: ExitPool,
  id: string,
  verdict: AdmissionResult,
  model: string,
): void {
  if (verdict.limited) pool.markLimited(id)
  else if (verdict.unverified) pool.markUnverified(id)
  else pool.markOk(id, model)
}

/** One manual/pinned row: unknown facts until the prober measures them. */
function manualNode(id: string, protocol: 'http' | 'socks5'): ExitNode {
  return {
    id,
    protocol,
    source: 'manual',
    pinned: false,
    exitIP: '',
    exitLocation: '',
    latencyMs: 0,
    quality: gradeOf(0),
    addedAt: Date.now(),
  }
}

/**
 * Make the pool's manual rows and its pin match `ipPool` exactly: add what the
 * config names, drop what it no longer names, then pin/unpin.
 *
 * Idempotent, and scoped to `source === 'manual'` rows (subscription rows are
 * never touched). Runs at assembly AND on every live commit, so a
 * 手填/固定主力 edit takes effect without a restart (docs §5.1).
 *
 * A pinned address that is not in the pool is admitted as a manual row (the
 * user vouches for it, docs 3.1/4.5); an id that is already in the pool keeps
 * its row and source and is merely pinned.
 */
export function syncManualExits(pool: ExitPool, ipPool: Opencode2dshConfig['ipPool'] = {}): void {
  const desired = new Set<string>()
  for (const entry of ipPool?.manual ?? []) {
    const parsed = parseManualProxy(entry)
    if (!parsed) continue
    desired.add(parsed.id)
    if (!pool.has(parsed.id)) {
      pool.add(manualNode(parsed.id, parsed.protocol))
      pool.markOk(parsed.id)
    }
  }

  const requested = (ipPool?.pinnedExitId ?? '').trim()
  /**
   * `local` is the 本机 sentinel (the stats modal's 固定 button on the local
   * row): every request egresses from this machine. It is not an address, so
   * it must be answered before the manual-row path — parseManualProxy would
   * reject it and the pin would silently read as "nothing pinned".
   */
  const pinnedLocal = requested === LOCAL_EXIT_ID
  let pinned = ''
  if (requested !== '' && !pinnedLocal) {
    if (pool.has(requested)) {
      pinned = requested
    } else {
      // Not in the pool yet: a manual address is vouched in; anything else
      // (garbage, or a subscription exit that has not been admitted yet)
      // simply pins nothing.
      const parsed = parseManualProxy(requested)
      if (parsed) {
        pool.add(manualNode(parsed.id, parsed.protocol))
        pool.markOk(parsed.id)
        pinned = parsed.id
      }
    }
    if (pinned !== '') desired.add(pinned)
  }

  for (const node of pool.list()) {
    if (node.source === 'manual' && !desired.has(node.id)) pool.remove(node.id)
  }

  if (pinnedLocal) pool.pinLocal()
  else if (pinned === '') pool.unpin()
  else pool.pin(pinned)
}

/** Build the ExitPool from config (manual proxies + pinned). Manual rows are
 *  vouched in as ok — the user asserts them (docs/ip-pool.md 3.1/4.5); every
 *  other source's rows arrive later, filled in by real-request verdicts and
 *  the card's probe actions. */
export function buildPoolFromConfig(config: Opencode2dshConfig): ExitPool {
  const pool = new ExitPool()
  syncManualExits(pool, config.ipPool)
  return pool
}

export interface IpPoolRuntime {
  pool: ExitPool
  installer: {
    install(): void
    disable(): void
    dispose(): void
    readonly enabled: boolean
    /** R1 coexistence: why the routing layer deferred (null when active). */
    readonly deferredReason: string | null
    /** The composing dispatcher this layer sits below (masking gateway), or
     *  null when the slot is ours. Optional for the same test-seam reason. */
    readonly composedUnder?: string | null
    /**
     * Whether the routing that is enabled is still the routing in force: false
     * means another layer replaced us or chained a later one above us. Optional
     * so a test seam can stand in without modelling the slot; absent = trusted.
     */
    routingInForce?(): boolean
    /** The host list actually in force (router's own default applied).
     *  Optional so a test seam can stand in without the running router. */
    readonly proxyHosts?: readonly string[]
    /** Live re-apply of the proxied-host list; optional so a test seam can
     *  stand in without implementing the running router's forwarding. */
    setProxyHosts?(hosts?: string[]): void
    /** The path scope in force on those hosts (default `/inference/v1`). */
    readonly proxyPathPrefixes?: readonly string[]
    /** Live re-apply of the path scope; optional for the same reason. */
    setProxyPathPrefixes?(prefixes?: string[]): void
    /** 本地出口兜底 in force on the running router (docs §3.3). */
    readonly localFallback?: boolean
    /** Live re-apply of 本地出口兜底. */
    setLocalFallback?(value: boolean): void
    /** 本机出口协议族 in force on the running router (local-family.ts). */
    readonly localIpFamily?: LocalIpFamily
    /** Live re-apply of 本机出口协议族. */
    setLocalIpFamily?(value: unknown): void
  }
  /** Shared probe scheduler (admission + UI-triggered probes). */
  prober: Prober
  /**
   * sing-box child state for the encrypted (subscription) nodes, or null when
   * no binary is configured — the two differ: a configured-but-dead child is a
   * fault, an unconfigured one is a choice.
   */
  singboxState(): { running: boolean } | null
  /** Subscription layer (null when no URLs configured). */
  subscriptions: SubscriptionFetcher | null
  /** Hot-apply one committed settings value onto the live runtime (docs §5.1).
   *  Every knob lands without restart; enabled toggles the dispatcher. */
  reconfigure(next: Opencode2dshConfig): Promise<void>
  /** Enqueue a probe of every pool exit against the probe models (bridge
   *  /probe scope 'all', docs §5.3). Returns the queue depth after enqueue. */
  probeAll(): Promise<number>
  /** Enqueue a probe of ONLY the rows without a live claim (bridge /probe
   *  scope 'unproven', the card's 立即验证). Returns the queue depth. */
  probeUnproven(): Promise<number>
  /** Enqueue one exit's probe (bridge /probe scope 'exit'). */
  probeExit(exitId: string): Promise<number>
  /** One subscription refresh round (bridge 立即刷新, docs §5.2). */
  refreshSubscriptions(): Promise<void>
  dispose(): Promise<void>
}

export interface IpPoolAssemblyDeps {
  /**
   * Installer factory seam. Production leaves it unset and gets the real
   * RoutingInstaller (imported lazily so undici stays out of the default
   * install's module graph); tests inject a fake so the engage-routing wiring
   * can be asserted without installing a global dispatcher into the process.
   */
  makeInstaller?: (deps: InstallerDeps) => IpPoolRuntime['installer']
  /**
   * Transport seam. Production leaves it unset and gets the real undici
   * (imported lazily so it stays out of the default install's module graph);
   * a test injects a fake so probe traffic — the ip echo, the models list and
   * the smoke — can be captured without a network.
   */
  undici?: UndiciSeam
  /**
   * The Bun relay's base URL, read at probe time. The admission smoke is a real
   * chat call, so it faces the connection-stack gate: through the relay it can
   * answer 200 and grade an exit honestly, while a direct probe always 429s and
   * cools healthy exits (admission.ts).
   */
  relayBaseUrl?: () => string | null
  /**
   * Which protocol a listener actually speaks (pool/protocol.ts). Injected so
   * the transport-failure heal (see `healProtocol`) is unit-testable without
   * opening sockets.
   */
  detectProtocol?: (address: string) => Promise<ProxyProtocol | null>
  /**
   * Whether this runtime joins the reload handoff (pool/slot-lease.ts): it
   * claims an offered layer on start and offers its own on dispose. Defaults
   * to the production installer — an injected fake installer neither offers
   * nor claims, so tests stay isolated.
   */
  slotLease?: boolean
  /**
   * Whether this runtime joins the exit-table handoff (pool/rows-lease.ts): it
   * claims the previous generation's admitted rows on start and offers its own
   * on dispose. Defaults to the production assembly — a test that injects its
   * own installer gets an isolated pool unless it opts in, so one test's
   * dispose cannot hand its table to the next test's assembly.
   */
  rowsLease?: boolean
  /**
   * Whether the pool keeps what it learned on disk (pool/pool-health.ts):
   * cooldowns, bans, counters and measured facts are restored on the next
   * start, so a reload or a host restart does not re-burn exits this machine
   * already found out about. Defaults to the production path, like the lease.
   */
  persistPoolHealth?: boolean
  /** Where that store lives; the default is `<stateDir>/pool-health.json`. */
  poolHealthPath?: string
}

/**
 * Assemble the routing stack. Returns null (with a logged reason) only when
 * the host has no undici.
 *
 * The undici seam is imported once here and threaded to every layer. An empty
 * pool does not stop the runtime from existing: the dispatcher is installed
 * anyway, and 本地出口兜底 decides whether that empty pool means "fail" (the
 * default) or "egress locally" (docs §3.3).
 */
export async function startIpPool(
  config: Opencode2dshConfig,
  logger: { info(message: string): void; warn(message: string): void },
  deps: IpPoolAssemblyDeps = {},
): Promise<IpPoolRuntime | null> {
  const ipPool = config.ipPool ?? {}
  const pool = buildPoolFromConfig(config)

  /**
   * The table the previous generation offered on dispose (pool/rows-lease.ts).
   * Another plugin's install recomposes the profile and this generation starts
   * from CONFIG, which carries the manual rows and nothing else — the admitted
   * subscription rows would vanish from the table until the next subscription
   * round re-admits them (and the panel would read "no exits" for that whole
   * window while sing-box still listens on every port). Claimed BEFORE the
   * health store seeds, so each row returns with the verdicts it had; the
   * dispatch guard still refuses any row whose listener is gone.
   */
  const rowsLease = deps.rowsLease ?? deps.makeInstaller === undefined
  if (rowsLease && config.ipPool?.enabled !== false) {
    const inherited = takeRows(dataDir())
    if (inherited !== null) {
      let kept = 0
      for (const row of inherited) if (pool.add(row)) kept += 1
      if (kept > 0) logger.info(`oc2dsh: pool kept ${kept} exit(s) across the plugin reload`)
    }
  }

  /**
   * Carried-over health (pool/pool-health.ts): a reload or a restart must not
   * forget a 429 cooldown or an (exit, model) ban the lane just handed out.
   * Subscription rows land after assembly, so the store seeds ids instead of
   * writing rows: the row takes its record the moment it appears.
   */
  const persistPoolHealth = deps.persistPoolHealth ?? deps.makeInstaller === undefined
  const poolHealthPath = deps.poolHealthPath ?? join(dataDir(), 'pool-health.json')
  let healthWriter: ReturnType<typeof startPoolHealthWriter> | null = null
  if (persistPoolHealth) {
    const stored = await loadPoolHealth(poolHealthPath)
    if (stored !== null) {
      const seeded = restorePoolHealth(pool, stored)
      if (seeded > 0) logger.info(`oc2dsh: pool health restored for ${seeded} exit(s) from ${poolHealthPath}`)
    }
    healthWriter = startPoolHealthWriter({
      pool,
      path: poolHealthPath,
      onError: (err) => { logger.warn(`oc2dsh: pool health store not written (${err instanceof Error ? err.message : String(err)})`) },
    })
  }

  let undici: UndiciSeam
  if (deps.undici !== undefined) {
    undici = deps.undici
  } else {
    try {
      undici = (await import('undici')) as UndiciSeam
    } catch (err) {
      logger.warn(`oc2dsh: undici unavailable; exit routing disabled (${err instanceof Error ? err.message : String(err)})`)
      return null
    }
  }

  /**
   * The one judge of a transport cut, shared by both routing seams below (the
   * dispatcher's observer and the relay's settle callback). `cut` is
   * synchronous and answers later through the pool, so a teardown never waits
   * on a socket probe; see pool/transport.ts for what the four verdicts mean.
   */
  const transportVerdicts = new TransportVerdicts({
    pool,
    detect: deps.detectProtocol ?? detectProxyProtocol,
    logger,
  })

  const installerDeps: InstallerDeps = {
    pool,
    undici,
    proxyHosts: ipPool.proxyHosts,
    proxyPathPrefixes: ipPool.proxyPathPrefixes,
    // 本地出口兜底 defaults OFF: an exit pool exists to keep this machine's
    // IP off the wire, so an empty pool means "fail", not "egress locally".
    localFallback: ipPool.localFallback === true,
    // 本机出口协议族 defaults to 'auto' (IPv6 where this machine has one):
    // the free lane refuses this host's IPv4 and accepts its IPv6.
    localIpFamily: resolveLocalIpFamily(ipPool.localIpFamily),
    // Both routing seams judge a cut the same way (pool/transport.ts): the
    // dispatcher carries requests the pool routes, the relay carries the rest.
    onTransportCut: (exitId) => { transportVerdicts.cut(exitId) },
    logger,
  }
  /**
   * Reload handoff (pool/slot-lease.ts). Another plugin's install recomposes
   * the profile and HMR re-applies this one in the same process; claiming the
   * layer the previous generation offered keeps the slot installed and only
   * swaps the pool under it. A layer that cannot be re-pointed (or is no
   * longer the routing in force) is closed and a fresh one built below.
   */
  const slotLease = deps.slotLease ?? deps.makeInstaller === undefined
  const cutJudge = (exitId: string): void => { transportVerdicts.cut(exitId) }
  let adoptedLease: SlotLease | null = null
  if (slotLease) {
    const offered = takeSlot()
    if (offered !== null) {
      const retarget = (offered.installer as { retarget?: (pool: ExitPool, hooks: { onTransportCut?: (id: string) => void; logger?: typeof logger }) => boolean }).retarget
      if (typeof retarget === 'function' && retarget.call(offered.installer, pool, { onTransportCut: cutJudge, logger })) {
        adoptedLease = offered
      } else {
        closeLease(offered)
      }
    }
  }
  const installer: IpPoolRuntime['installer'] = adoptedLease !== null
    ? adoptedLease.installer as IpPoolRuntime['installer']
    : deps.makeInstaller !== undefined
      ? deps.makeInstaller(installerDeps)
      : new (await import('./pool/installer.ts')).RoutingInstaller(installerDeps)

  const admissionDeps: AdmissionDeps = {
    pool,
    undici: undici as unknown as AdmissionDeps['undici'],
    logger,
    smokeModel: (ipPool.probeModels ?? [])[0],
    smokeContents: ipPool.probeContents ?? [],
    ...(deps.relayBaseUrl !== undefined ? { relayBaseUrl: deps.relayBaseUrl } : {}),
  }
  const probeModels = ipPool.probeModels ?? []
  /** The probe-model list in force: the configured set, or the S3 default. */
  const probeModelsOrDefault = (): string[] => (probeModels.length > 0 ? probeModels : ['big-pickle'])
  // Same in-place-mutated list as probeModels: reconfigure() splices the new
  // setting in and the admission deps keep pointing at this array.
  const probeContents = ipPool.probeContents ?? []
  const prober = new Prober({ pool, maxConcurrentProbes: ipPool.maxConcurrentProbes ?? 3 })

  // Subscriptions (docs 1.2 source 3): pull + parse + trusted
  // smoke; encrypted nodes convert via sing-box when a binary is configured.
  let subscriptions: SubscriptionFetcher | null = null
  let supervisor: SingBoxSupervisor | undefined

  const ensureSupervisor = (): SingBoxSupervisor | undefined => {
    const singboxPath = config.ipPool?.singbox?.path
    if (typeof singboxPath !== 'string' || singboxPath.length === 0) return undefined
    if (supervisor === undefined) {
      supervisor = new SingBoxSupervisor({
        binPath: singboxPath,
        dataDir: join(dataDir(), 'singbox'),
        logger,
      })
    } else {
      supervisor.setBinPath(singboxPath)
    }
    return supervisor
  }

  /**
   * A rotation must never dial a local port whose listener is between
   * processes. Every reload stops the child before spawning the next one, and
   * a port the new selection dropped closes for good: either way the connect is
   * a guaranteed ECONNREFUSED — which the relay reports as a 502
   * `relay_error` — not a verdict about the exit, and it used to strike the row
   * dead on every rebuild. The guard answers only for ports this supervisor
   * owns; a manual proxy or a plaintext subscription row is untouched.
   */
  pool.setLocalPortGuard((port) => supervisor === undefined || !supervisor.owns(port) || supervisor.serves(port))

  /**
   * Tear the subscription layer down (no URLs left, or the pool switched off):
   * no more fetches, sing-box stopped, and the rows it fed leave the table,
   * because nothing serves their listeners any more. Enabling again (or adding
   * a URL) builds a fresh fetcher.
   */
  const stopSubscriptions = (): void => {
    if (subscriptions === null) return
    subscriptions.stop()
    subscriptions = null
    fetcherActive = false
    for (const node of pool.list()) {
      if (node.source === 'subscription') pool.remove(node.id)
    }
  }

  const ensureSubscriptions = (urls: string[]): SubscriptionFetcher | null => {
    if (urls.length === 0 || config.ipPool?.enabled === false) {
      stopSubscriptions()
      return null
    }
    if (subscriptions === null) {
      subscriptions = new SubscriptionFetcher(
        { ...admissionDeps, prober, supervisor: ensureSupervisor() },
        { logger, onboardCachePath: join(dataDir(), 'singbox', 'onboarding.json') },
      )
    }
    subscriptions.setUrls(urls)
    return subscriptions
  }

  /** What relay traffic carries when this machine egresses (本机出口协议族). */
  let localDecision: RelayEgressDecision = null

  /** Apply the config to the live objects (initial start + reconfigure). */
  const applyConfig = (): void => {
    const current = config.ipPool ?? {}
    // Manual rows and the pin FIRST: they are table membership, and the
    // subscription layer below must see the post-edit table (docs §5.1).
    syncManualExits(pool, current)
    // Whole-pool capacity (settings `poolSize`; the settings schema defaults it
    // to 10): the onboarding keeps the fastest N and shrinks the sing-box config
    // to them.
    pool.setPoolSize(current.poolSize ?? 20)
    admissionDeps.smokeModel = probeModels[0]
    admissionDeps.smokeContents = probeContents
    prober.setMaxConcurrent(current.maxConcurrentProbes ?? 3)
    installer.setProxyHosts?.(current.proxyHosts)
    installer.setProxyPathPrefixes?.(current.proxyPathPrefixes)
    // 本地出口兜底 is a routing policy, not table membership: one call moves the
    // running router between "fail when the pool is out" and "egress locally".
    installer.setLocalFallback?.(current.localFallback === true)
    // 本机出口协议族 is the same kind of policy: it decides which family the
    // local-egress socket dials with, live, without touching the exit table.
    installer.setLocalIpFamily?.(resolveLocalIpFamily(current.localIpFamily))
    const relayFamily = relayDirectFamily(resolveLocalIpFamily(current.localIpFamily))
    localDecision = relayFamily === null ? null : { directive: directEgressDirective(relayFamily) }

    // Subscription layer: (re)create on URL change, keep the fetcher across
    // refresh-interval edits.
    const urls = current.subscriptions ?? []
    const fetcher = ensureSubscriptions(urls)
    if (fetcher !== null) {
      // Attach/replace the conversion core on every commit: `singbox.path` is
      // editable while the pool runs, so filling it after the fetcher exists
      // must still take effect (docs §5.1 promises live).
      fetcher.setSupervisor(ensureSupervisor())
      fetcher.setIntervalMs(current.subscription?.refreshMs ?? 30 * 60_000)
      // Applied before start() so the very first refresh already carries the
      // configured UA (airports gate on it — an unlisted one answers 502).
      fetcher.setUserAgent(current.subscription?.userAgent)
      if (fetcher === subscriptions && !fetcherActive) {
        fetcher.start()
        fetcherActive = true
      }
      // Lowering poolSize must converge the LIVE pool, not just the next
      // onboarding: drop the worst exits and close their listeners with them
      // (docs §4.7). Serialized with the other config rebuilds inside the
      // fetcher, and a no-op when the pool is at or under capacity.
      if (pool.snapshot().total > pool.poolSize) {
        void fetcher.enforceCapacity().catch(() => {})
      }
    }
  }

  let fetcherActive = false

  /**
   * Engage routing while the pool is enabled.
   *
   * The dispatcher is installed even with an EMPTY pool: 本地出口兜底 decides
   * what an empty pool means (fail closed by default, direct when the
   * operator switched the fallback on), and an uninstalled dispatcher would
   * always mean "direct" — this machine's IP on the wire during exactly the
   * window the pool has nothing to offer. Each admission re-attempts install,
   * so a foreign dispatcher's unload (R1 deferral) is picked up without a
   * restart.
   */
  const engageRouting = (): void => {
    if (config.ipPool?.enabled === false) return
    // An engaged layer is normally trusted — asking on every admission would be
    // churn. It is asked only when the seam can prove it is still in force: a
    // composer may have chained a later layer above us, or another dispatcher
    // plugin may have replaced the slot, and an admission is the regular moment
    // that becomes visible without a timer.
    if (installer.enabled && installer.routingInForce?.() !== false) return
    const wasEnabled = installer.enabled
    installer.install()
    if (!wasEnabled && installer.enabled) logger.info('oc2dsh: exit routing engaged (live)')
  }
  pool.onAdmitted(engageRouting)

  /**
   * A dead exit must not just sit in the table: the subscription layer swaps
   * it for the next-fastest reserve and, when the reserve is exhausted, parks
   * it at the pool tail — the pool holds its size either way (docs §4.7).
   * A rebuild holding the lock queues the swap instead of dropping it, so the
   * row is still exchanged once the lock frees.
   * Only subscription exits rotate: manual/pinned rows are explicit user
   * config.
   */
  pool.onDead((id) => {
    if (config.ipPool?.enabled === false) return
    if (pool.get(id)?.source !== 'subscription') return
    void subscriptions?.replaceExit(id, { defer: true }).catch(() => {})
  })

  installer.install()
  if (pool.snapshot().total === 0) {
    // Say what an empty pool means, because the two switch positions differ
    // completely and only one of them is "nothing to see here".
    logger.warn(ipPool.localFallback === true
      ? 'oc2dsh: ipPool enabled but the pool is empty; staying direct until exits land (本地出口兜底 on)'
      : 'oc2dsh: ipPool enabled but the pool is empty; requests fail until an exit is admitted (本地出口兜底 off)')
  }
  applyConfig()

  /**
   * One exit's probe pass, shared by every trigger (manual 批量探活 / 单出口 /
   * the enable-flip kick below) so the paths can never drift apart.
   */
  const probeOne = async (entry: ReturnType<ExitPool['list']>[number], models: string[]): Promise<void> => {
    const { admitTrusted } = await import('./pool/admission.ts')
    // ONE probe content per exit pass: the models of a single pass are the
    // SAME exit, so they all send the same sentence, and the next exit draws
    // its own (docs §4.2). The copy keeps that draw out of the shared deps
    // the onboarding/subscription smokes also read.
    const deps: AdmissionDeps = { ...admissionDeps, smokeContent: pickSmokeContent(probeContents) }
    for (const model of models) {
      // Point the smoke's model at the current probe-model before each pass
      // (per-exit serial, §4.1).
      deps.smokeModel = model
      // Every exit is a trusted source and runs the trusted path (docs §4.5):
      // a failed probe marks the row instead of evicting it.
      const verdict = await admitTrusted(deps, {
        address: entry.id,
        protocol: entry.protocol,
        source: entry.source === 'manual' ? 'manual' : 'subscription',
      }, { pinned: entry.pinned, previous: { exitIP: entry.exitIP, exitLocation: entry.exitLocation, latencyMs: entry.latencyMs, quality: entry.quality } })
      if (verdict.admitted && verdict.node) {
        // Refresh the facts on a row that is STILL in the table. `add()` is an
        // upsert and this probe holds a snapshot from before it ran, so writing
        // it back would resurrect an exit a rotation (or an operator's 删除)
        // removed meanwhile — a row with no local listener, still pickable as
        // the last resort (docs §4.7).
        const refreshed = pool.refresh(entry.id, {
          protocol: verdict.node.protocol,
          exitIP: verdict.node.exitIP,
          exitLocation: verdict.node.exitLocation,
          latencyMs: verdict.node.latencyMs,
          quality: verdict.node.quality,
        })
        if (!refreshed) break
        applyProbeVerdict(pool, entry.id, verdict, model)
        // The upstream lane refused this exit (a failed smoke / 401/403 — a 429
        // arrives as `limited`, never here): swap in the next-fastest reserve,
        // or move it to the pool tail when the reserve is empty. Routed
        // through the subscription layer, which owns the candidate list and the
        // reserve; it demotes the exit itself when it has nothing to promote.
        if (verdict.unverified === true && entry.source === 'subscription') {
          void subscriptions?.replaceExit(entry.id, { defer: true }).catch(() => {})
        }
      } else {
        pool.markDeadStrike(entry.id)
        break
      }
    }
  }

  /** Queue one probe pass over exactly these rows; the count is what was queued. */
  const probeRows = async (entries: ReturnType<ExitPool['list']>): Promise<number> => {
    const models = probeModelsOrDefault()
    const tasks = entries.map((entry): import('./pool/prober.ts').ProbeTask => ({
      exitId: entry.id,
      kind: 'probe-all',
      run: () => probeOne(entry, models),
    }))
    if (tasks.length === 0) return 0
    void prober.enqueueAll(tasks).catch(() => {})
    return tasks.length
  }

  const probeAll = async (): Promise<number> => probeRows(pool.list())

  /**
   * 立即验证 (bridge /probe scope 'unproven'): the rows the 状态 column calls
   * 待验证 — measured, but without a live claim — and nothing else. The filter
   * is `needsVerification` (pool/row-state.ts), the same rule both tables name
   * their states with, so the button can never disagree with what it shows.
   */
  const probeUnproven = async (): Promise<number> => {
    const now = Date.now()
    return probeRows(pool.list().filter((entry) => needsVerification({
      state: entry.health.state,
      cooling: entry.health.cooldownUntil > now,
      exitIP: entry.exitIP,
      demoted: pool.demoted(entry.id),
    })))
  }

  const probeExitTask = (exitId: string, entry: ReturnType<ExitPool['list']>[number]): import('./pool/prober.ts').ProbeTask => ({
    exitId,
    kind: 'probe-exit',
    run: () => probeOne(entry, [...probeModelsOrDefault()]),
  })

  const probeExit = async (exitId: string): Promise<number> => {
    const entry = pool.list().find((node) => node.id === exitId)
    if (!entry) return 0
    await prober.enqueue(probeExitTask(exitId, entry))
    return 1
  }

  // No periodic probe: liveness comes from real requests (recordPassive /
  // recordPassiveTransport at the routing layer). probeAll/probeExit above stay
  // for the settings card's manual actions and the enable-flip kick below.

  // Adapter-layer rotate delegate (docs §3.4/§8.1): lets zen-adapter
  // restart a pre-content stream on a fresh exit instead of surfacing the
  // intermediate error to the host's retry budget.
  setRotateDelegate(createRotateDelegate(pool, { maxAttempts: config.ipPool?.maxRotateAttempts ?? 3 }))

  /**
   * A pin the rotation had to skip, said out loud — once per outage.
   *
   * Falling through is CORRECT (a pin is a preference: `pinnedStrict` is the
   * card's promise about rotating on failure, and this is that failure), so
   * this only adds the missing visibility: one line per outage, carrying the
   * row's own reason, so the log answers "why is my pin not being used".
   */
  const pinSkips = new Set<string>()
  pool.onPinnedSkip((pinned, used) => {
    if (pinSkips.has(pinned)) return
    const row = pool.list().find((entry) => entry.id === pinned)
    if (row === undefined) return
    const health = row.health
    const waitMs = Math.max(0, health.cooldownUntil - Date.now())
    const why = health.state === 'dead'
      ? '已判 dead'
      : waitMs > 0
        ? `冷却中（还有 ${Math.ceil(waitMs / 1000)}s）`
        : health.note === 'abusive'
          ? `被上游按 IP 拒绝（${health.note}）`
          : '当前不可用'
    pinSkips.add(pinned)
    logger.warn(`oc2dsh: 固定出口 ${pinned} ${why}；本次请求改走 ${used}（修好或重新固定后自动回到它）`)
  })

  /**
   * Relay-traffic egress seams (src/relay/egress.ts).
   *
   * While the Bun relay carries chat requests no dispatch reaches the routing
   * dispatcher — the request is addressed at loopback and the relay opens the
   * upstream connection — so these two callbacks keep the pool's two jobs,
   * instead of everything silently egressing locally:
   *
   *   pick  -> the same pool.pick(session, model) the dispatcher calls, so
   *            pinning, stickiness and two-tier health still decide; the
   *            answer travels to the relay in a header it strips before the
   *            upstream sees anything.
   *   settle-> the verdict table the dispatcher's observer applies to a real
   *            status code: a bad status degrades the exit and breaks the
   *            session binding, a transport cut goes to pool/transport.ts,
   *            which can tell a mislabelled listener from a dead line.
   *
   * An empty pool keeps its documented meaning: 本地出口兜底 decides between a
   * direct egress and a refusal, and a refusal is returned as `fail` so the
   * adapter can surface it (the dispatcher's #failClosed parity) rather than
   * quietly putting this machine's address on the wire.
   */
  setRelayEgressSeams({
    pick: ({ model, session }) => {
      if (config.ipPool?.enabled === false) return null
      const exitId = pool.pick(session, model)
      const exit = exitId === null ? undefined : pool.get(exitId)
      if (exitId === null || exit === undefined) {
        return mayEgressLocally(pool, config.ipPool?.localFallback === true) ? localDecision : { fail: NO_EXIT_MESSAGE }
      }
      // The pin is serving again: re-arm the warning for the NEXT outage.
      pinSkips.delete(exitId)
      pool.beginRequest(exitId)
      return { exitId, model, session, url: exitProxyUri(exit.id, exit.protocol) }
    },
    settle: (pick, outcome) => {
      try {
        if (outcome.transport === true) {
          settleTransport(pool, pick, (exitId) => { transportVerdicts.cut(exitId) })
        } else if (outcome.status !== undefined) {
          settleStatus(pool, pick, outcome.status)
        }
      } finally {
        pool.endRequest(pick.exitId)
      }
    },
  })

  return {
    pool,
    installer,
    prober,
    singboxState: () => (supervisor === undefined ? null : { running: supervisor.running }),
    get subscriptions() { return subscriptions },
    async reconfigure(next: Opencode2dshConfig) {
      const wasEnabled = config.ipPool?.enabled !== false
      // splice the new ipPool section into the config object the runtime closes over
      config.ipPool = next.ipPool
      probeModels.length = 0
      probeModels.push(...(next.ipPool?.probeModels ?? []))
      probeContents.length = 0
      probeContents.push(...(next.ipPool?.probeContents ?? []))
      const enable = next.ipPool?.enabled !== false
      applyConfig()
      // rotate ceiling is live-tunable (settings page) — rebuild the delegate
      setRotateDelegate(createRotateDelegate(pool, { maxAttempts: next.ipPool?.maxRotateAttempts ?? 3 }))
      // Dispatcher install state follows enabled (never pool occupancy):
      // 本地出口兜底 decides what an empty pool means, so the layer has to be
      // installed for the switch to have any effect. install() is idempotent
      // while our layer is in force and re-decides after a takeover, so an
      // enable flip is also the moment an unloaded foreign dispatcher (R1) or a
      // replaced slot is picked up without a restart.
      if (enable) {
        const recovered = !installer.enabled
        installer.install()
        if (recovered && installer.enabled) {
          logger.info('oc2dsh: exit routing recovered — the dispatcher slot is usable again (R1)')
        }
      } else if (installer.enabled) {
        installer.disable()
      }
      if (wasEnabled !== enable) {
        logger.info(`oc2dsh: ip pool ${enable ? 'enabled' : 'disabled'} via settings (live)`)
        // Switching on has to mean something within seconds: a pool that was
        // switched off has no traffic to judge liveness with, so this one-shot
        // kick re-verifies every row before pick() hands out entries whose
        // upstream may have died meanwhile.
        if (enable) void probeAll().catch(() => {})
      }
    },
    probeAll,
    probeUnproven,
    probeExit,
    async refreshSubscriptions() {
      await subscriptions?.refreshNow()
    },
    async dispose() {
      // Hand the layer over BEFORE any await: the next generation asks for the
      // slot exactly once, as it assembles, so a late offer is a missed offer —
      // and the live layer it did not get reads as another plugin's
      // (docs/ip-pool.md R1). An unclaimed lease closes on its own timer.
      if (slotLease) offerSlot(installer, SLOT_GRACE_MS)
      else installer.dispose()
      setRotateDelegate(null)
      // Relay traffic must stop being routed through a pool that is going away
      // (the adapter then sends direct, which the lane answers 429 — the same
      // surface as a profile with no pool at all).
      setRelayEgressSeams(null)
      // Offer the TABLE with the child: the next generation rebuilds its exit
      // table from config, so without this a reload empties the panel and
      // leaves pick() with the manual rows only, for as long as the next
      // subscription round takes. Only rows whose listeners this generation
      // still holds are offered — a dead child means those rows describe
      // nothing (pool/rows-lease.ts).
      if (rowsLease && config.ipPool?.enabled !== false && (supervisor === undefined || supervisor.running)) {
        const rows = pool.list()
          .filter((row) => row.source === 'subscription')
          .map((row) => ({
            id: row.id,
            protocol: row.protocol,
            source: row.source,
            pinned: row.pinned,
            exitIP: row.exitIP,
            exitLocation: row.exitLocation,
            latencyMs: row.latencyMs,
            quality: row.quality,
            addedAt: row.addedAt,
          }))
        if (rows.length > 0) offerRows(dataDir(), rows)
      }
      // Offer the sing-box child before the subscription layer stops it: a
      // reload keeps the converted exits bound on their ports instead of
      // dropping every listener for the length of a respawn. A real uninstall
      // leaves it unclaimed and its lease timer ends it.
      supervisor?.handOff()
      subscriptions?.stop()
      if (healthWriter !== null) {
        await healthWriter.flush()
        healthWriter.stop()
      }
    },
  }
}
