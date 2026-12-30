/**
 * Sidebar footer entry (bottom-left) + exit-stats modal: a headline number
 * (usable exits) with a request-count subline, click to open a centered modal
 * that lists every pool exit GROUPED BY ROW STATE (a 冷却中 row sits at the
 * bottom) and, inside a group, sorted BY REQUEST COUNT — per-exit tokens,
 * latency, in-flight markers and last-used stamps, plus pool-wide totals and
 * the 本机 row. Data rides the shared /status poller (usePoolStatus), so the
 * entry works whether or not the settings card is mounted. The footer subline
 * reports TODAY (the ledger's day bucket: requests, tokens, then the
 * recent-window speed); the table's per-exit counts are process-lifetime and
 * its tokens follow the card's usage scope (default: the persisted ledger).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Modal, SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the sidebar's SlotMap merge (the 'sidebar.footer.action' entry).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { bridgeErrorText, exitAction, postBridge, probeAction, toolCatalogAction, type ExitAction, type ToolCatalogAction } from './bridge-client.ts'
import { exitRowState, exitRowStateRank } from './exit-state.ts'
import { poolOffNotice } from './pool-notice.ts'
import type { ExitRowView, TokenTotalsView, ToolCatalogView } from './types.ts'
import { ToolCatalogPanel } from './ToolCatalogPanel.tsx'
import { PinIcon, ProbeIcon, RotateIcon, UnpinIcon } from './icons.tsx'
import { regionCode } from './region.ts'
import { UsagePanel } from './UsagePanel.tsx'
import { compact, grandTotal } from './usage-format.ts'
import { dayKey } from './usage-window.ts'
import { usePoolStatus } from './usePoolStatus.ts'
import shared from './shared.module.css'
import footer from './footer.module.css'
import styles from './stats-modal.module.css'

/** Cache share of one bucket, for the per-row note (0 hides the note). */
function cacheTotal(tokens: TokenTotalsView): number {
  return tokens.cacheReadTokens + tokens.cacheWriteTokens
}

export type ExitStatsEntryProps =
  PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'settings.ip-pool'>

/**
 * The outcome toast's two clocks: HOLD is full-opacity reading time;
 * FADE matches the stylesheet's dismiss animation so the element unmounts
 * exactly when it stops being visible.
 */
const TOAST_HOLD_MS = 3_000
const TOAST_FADE_MS = 300

/** Clock label for a last-used stamp; 0 reads the never placeholder. */
function timeLabel(epoch: number, never: string): string {
  if (epoch <= 0) return never
  return new Date(epoch).toLocaleTimeString()
}

/** The sortable columns: request count, the three token buckets, latency. */
type SortKey = 'requests' | 'input' | 'output' | 'cache' | 'latency'

/** One exit's value under a sort key. */
function sortMetric(exit: ExitRowView, key: SortKey): number {
  if (key === 'input') return exit.tokens.inputTokens
  if (key === 'output') return exit.tokens.outputTokens
  if (key === 'cache') return cacheTotal(exit.tokens)
  return exit.requests
}

/**
 * The footer entry: one register()-mounted button plus its modal.
 * @param props - sidebar column state, locale-bound `t`, standard seats.
 * @returns the button and (when open) the portaled stats dialog.
 */
export function ExitStatsEntry({ wide, t }: ExitStatsEntryProps) {
  const [open, setOpen] = useState(false)
  // Gentle while closed (the button carries live numbers too), tighter while open.
  const { status, error, updatedAt, refresh } = usePoolStatus(open ? 2_000 : 10_000)
  const stale = error !== null && status !== null
  /** Headline ordering contract: newest click wins, request count is home. */
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'requests', dir: 'desc' })
  /** Which pane the modal shows: the exit table, the traffic breakdown, or the tool catalogue. */
  const [tab, setTab] = useState<'exits' | 'usage' | 'tools'>('exits')
  /**
   * The last action's outcome, shown as a toast DOCKED at the modal's
   * bottom-right corner and dismissed on its own clock. `seq` restarts the
   * show cycle when the same text fires twice in a row.
   */
  const [note, setNote] = useState<{ text: string; warn: boolean; seq: number } | null>(null)
  const noteSeq = useRef(0)

  /** Show one outcome toast; every success/failure line funnels through here. */
  const showNote = useCallback((text: string, warn: boolean): void => {
    noteSeq.current += 1
    setNote({ text, warn, seq: noteSeq.current })
  }, [])

  /**
   * The 工具名录 pane's data: loaded when the tab is first opened and again
   * after every write, never polled — it only moves when dsh or the operator
   * moves it. The message is the host's own when one came back, so a refused
   * wire name explains itself.
   */
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogView | null>(null)
  const [toolBusy, setToolBusy] = useState(false)
  const [toolError, setToolError] = useState('')
  /** A narrowed baseline needs the operator's yes before it replaces the only reference. */
  const [recordAsk, setRecordAsk] = useState(false)
  const readTools = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const reply = await toolCatalogAction<ToolCatalogView>({}, signal === undefined ? {} : { signal })
    if (reply.ok) {
      setToolCatalog(reply.value)
      setToolError('')
      return
    }
    if (reply.code === 'client-aborted') return
    setToolError(reply.message)
  }, [])
  const writeTools = useCallback(async (body: ToolCatalogAction): Promise<void> => {
    setToolBusy(true)
    const reply = await toolCatalogAction<ToolCatalogView>(body)
    setToolBusy(false)
    if (reply.ok) {
      setToolCatalog(reply.value)
      setToolError('')
      setRecordAsk(false)
      // A recording can legitimately change nothing on screen (the set already
      // matched), so the outcome needs its own confirmation.
      if (body.action === 'record') showNote(t('toolsRecordDone', { count: String(reply.value.baselineCount) }), false)
      return
    }
    // A narrowed set is a question, not a failure: refresh the counts the
    // confirm quotes, then retry with `force` when the operator accepts.
    if (reply.code === 'baseline-degraded') {
      await readTools()
      setRecordAsk(true)
      setToolError('')
      return
    }
    if (reply.code === 'baseline-empty') {
      setRecordAsk(false)
      setToolError(t('toolsRecordEmpty'))
      return
    }
    setToolError(reply.message)
  }, [readTools, showNote, t])
  useEffect(() => {
    if (!open || tab !== 'tools') return
    const controller = new AbortController()
    void readTools(controller.signal)
    return () => controller.abort()
  }, [open, tab, readTools])
  /** The pane's own scroll container; a pane switch resets its offset. */
  const paneRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (paneRef.current !== null) paneRef.current.scrollTop = 0
  }, [tab])
  /** The row action in flight (its key), so every button disables together. */
  const [busy, setBusy] = useState('')
  useEffect(() => {
    if (note === null) return
    const timer = window.setTimeout(() => setNote(null), TOAST_HOLD_MS + TOAST_FADE_MS)
    return () => window.clearTimeout(timer)
  }, [note])

  /** 清空: drop the usage ledger, then re-read so every figure drops together. */
  const clearUsage = useCallback(async (): Promise<boolean> => {
    setNote(null)
    const reply = await postBridge<{ cleared?: boolean }>('/usage', { action: 'reset' })
    if (!reply.ok || reply.value?.cleared !== true) {
      showNote(reply.ok ? t('statsActionFailed') : bridgeErrorText(reply, t('statsActionFailed')), true)
      return false
    }
    showNote(t('usageCleared'), false)
    await refresh()
    return true
  }, [refresh, showNote, t])

  /**
   * 订阅「立即刷新」: the same /probe scope the settings card sends. The POST
   * answers only when the refresh round ends, so the busy flag covers the whole
   * pull; the follow-up /status read shows the converted rows.
   */
  const refreshSubscriptions = useCallback(async (): Promise<void> => {
    setBusy('refresh-subscriptions')
    setNote(null)
    try {
      const reply = await probeAction({ scope: 'subscription' })
      showNote(reply.ok ? t('statsSubscriptionRefreshed') : bridgeErrorText(reply, t('statsActionFailed')), !reply.ok)
    } finally {
      setBusy('')
      await refresh()
    }
  }, [refresh, showNote, t])

  /**
   * 立即验证: probe ONLY the rows the 状态 column calls 待验证 — measured, but
   * never settled against the lane. The HOST filters them (the same
   * `needsVerification` rule the table renders with), so this button cannot
   * drift from what it claims to fix; an already-proven row is skipped rather
   * than re-probing on that exit's own quota.
   */
  const verifyUnproven = useCallback(async (): Promise<void> => {
    setBusy('verify-unproven')
    setNote(null)
    try {
      const reply = await probeAction<{ queued?: number }>({ scope: 'unproven' })
      if (!reply.ok) {
        showNote(bridgeErrorText(reply, t('statsActionFailed')), true)
      } else {
        const queued = reply.value?.queued ?? 0
        showNote(queued > 0 ? t('statsVerifiedQueued', { count: String(queued) }) : t('statsVerifiedNone'), false)
      }
    } finally {
      setBusy('')
      await refresh()
    }
  }, [refresh, showNote, t])

  /**
   * One row action (固定 / 取消固定 / 轮换) over the bridge, which owns the
   * listener check, the settings write and the live pin. The toast reports what
   * actually happened, including the host's refusal text (e.g. an unreachable
   * exit) and a rotation's two outcomes.
   */
  const runExitAction = useCallback(async (action: ExitAction, exitId?: string): Promise<void> => {
    setBusy(`${action}:${exitId ?? ''}`)
    setNote(null)
    try {
      const reply = await exitAction(action, exitId)
      if (!reply.ok || reply.value == null) {
        showNote(reply.ok ? t('statsActionFailed') : bridgeErrorText(reply, t('statsActionFailed')), true)
        return
      }
      const value = reply.value
      // A 轮换 that met a running round changed nothing.
      if (action === 'rotate' && value.busy === true) {
        showNote(t('statsActionBusy'), true)
        return
      }
      const text = action === 'rotate'
        ? (value.promoted === true ? t('statsActionReplaced') : t('statsActionDemoted'))
        : action === 'unpin'
          ? t('statsActionUnpinned')
          : action === 'pin-local'
            ? t('statsActionPinnedLocal')
            : t('statsActionPinned')
      // A read-only profile still pins live, but the pin is lost on restart.
      showNote(value.persisted === false
        ? `${text} · ${t('statsActionVolatile')}`
        : text, value.persisted === false)
    } finally {
      setBusy('')
      await refresh()
    }
  }, [refresh, showNote, t])

  /**
   * 探活 one row: the bridge runs the full admission (listener → exit IP →
   * Zen model list → free-lane smoke) and its POST answers only when the probe
   * has fully run, so the re-read shows the verdict the probe just wrote. The
   * outcome is never reported as success/failure here — the probe's own verdict
   * IS the answer, and it lands in the State column.
   */
  const runProbe = useCallback(async (exitId: string): Promise<void> => {
    setBusy(`probe:${exitId}`)
    setNote(null)
    try {
      const reply = await probeAction({ scope: 'exit', exitId })
      showNote(reply.ok ? t('statsProbed') : bridgeErrorText(reply, t('statsActionFailed')), !reply.ok)
    } finally {
      setBusy('')
      await refresh()
    }
  }, [refresh, showNote, t])

  const totals = useMemo(() => {
    const localRequests = status?.local?.requests ?? 0
    const localTokens = status?.local?.tokens
    const exits = status?.exits ?? []
    const requests = exits.reduce((sum, exit) => sum + exit.requests, 0) + localRequests
    const tokens = exits.reduce((sum, exit) => sum + grandTotal(exit.tokens), 0) + (localTokens === undefined ? 0 : grandTotal(localTokens))
    const inFlight = exits.reduce((sum, exit) => sum + exit.inFlight, 0)
    // Pool-wide recent (3-min window) output speed, computed host-side.
    const speed = status?.recentSpeed ?? 0
    return { requests, tokens, inFlight, speed }
  }, [status])

  /**
   * The footer's own numbers, all in ONE window: TODAY's requests and token
   * spend (`todayRequests`/`todayTokens`, never the card's scope) plus the
   * recent-window speed. Falls back to the live totals when the host serves no
   * ledger.
   *
   * The host's pair wins because "today" is the HOST's calendar day — the day
   * the ledger buckets by — while a browser can sit in another timezone. A
   * host that predates those fields still ships the ledger's day buckets, so
   * the same row stands in; the lifetime total is the last resort (it is what
   * this line showed before the window was unified, never a fake 0).
   */
  const overview = useMemo(() => {
    if (status === null) return totals
    const ledger = status.usage
    if (ledger === null || ledger === undefined) return totals
    const today = ledger.days.find((row) => row.day === dayKey(new Date()))
    return {
      requests: status.todayRequests ?? today?.requests ?? ledger.total.requests,
      tokens: status.todayTokens ?? today?.tokens ?? 0,
      inFlight: totals.inFlight,
      speed: status.recentSpeed ?? 0,
    }
  }, [status, totals])

  const usable = status?.availableTotal ?? 0
  const total = status?.total ?? 0
  /** Pool off = no traffic goes through an exit: the table shows the 本机 row alone. */
  const poolOff = status !== null && status.enabled === false
  /** The 订阅 refresh button exists only while subscriptions are configured. */
  const hasSubscriptions = (status?.subscription?.urlCount ?? 0) > 0

  // Grouped by row state first (`exitRowStateRank`: 冷却中 sinks to the bottom
  // whatever the column), then sorted by the clicked column — request count
  // descending is the home position. An unprobed exit (latency 0) sinks below
  // its group under every latency direction: "unknown" is not "fastest".
  const rows = useMemo(() => {
    if (poolOff) return []
    const unknown = Number.POSITIVE_INFINITY
    return [...(status?.exits ?? [])].sort((left, right) => {
      const rank = exitRowStateRank(left) - exitRowStateRank(right)
      if (rank !== 0) return rank
      if (sort.key === 'latency') {
        const a = left.latencyMs > 0 ? left.latencyMs : unknown
        const b = right.latencyMs > 0 ? right.latencyMs : unknown
        if (a === b) return right.requests - left.requests || left.id.localeCompare(right.id)
        if (a === unknown) return 1
        if (b === unknown) return -1
        return sort.dir === 'asc' ? a - b : b - a
      }
      const directed = sortMetric(left, sort.key) - sortMetric(right, sort.key)
      return (sort.dir === 'asc' ? directed : -directed)
        || right.requests - left.requests
        || left.id.localeCompare(right.id)
    })
  }, [status, poolOff, sort])

  /** One sortable column header: click once for that column descending, again to flip. */
  const sortableHeader = (key: SortKey, label: string): ReactNode => (
    <th aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={styles.statsSortButton}
        onClick={() => setSort((current) => ({ key, dir: current.key === key && current.dir === 'desc' ? 'asc' : 'desc' }))}
      >
        {label}
        <span className={styles.statsSortArrow} aria-hidden="true">
          {sort.key === key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
        </span>
      </button>
    </th>
  )

  /** The two panes as platform tabs, each linked to the panel rendered below. */
  const tabs: readonly [SegmentedTab<'exits' | 'usage' | 'tools'>, ...Array<SegmentedTab<'exits' | 'usage' | 'tools'>>] = [
    { value: 'exits', label: t('tabExits'), id: 'oc2dsh-stats-tab-exits', panelId: 'oc2dsh-stats-panel-exits' },
    { value: 'usage', label: t('tabUsage'), id: 'oc2dsh-stats-tab-usage', panelId: 'oc2dsh-stats-panel-usage' },
    { value: 'tools', label: t('tabTools'), id: 'oc2dsh-stats-tab-tools', panelId: 'oc2dsh-stats-panel-tools' },
  ]
  // Indexed explicitly: the tuple type keeps position 0 required, so a
  // computed index needs the non-null assertion TypeScript will not infer.
  const activeTab = tabs[tab === 'usage' ? 1 : tab === 'tools' ? 2 : 0]!
  const staleText = stale ? t('statsStale', { time: timeLabel(updatedAt, t('statsNever')) }) : ''
  const footerSummary = `${t('footerRequests', { count: overview.requests.toLocaleString() })} · ${compact(overview.tokens)} tok${overview.speed > 0 ? ` · ${t('footerSpeed', { count: overview.speed.toLocaleString() })}` : ''}`

  return (
    <>
      <button
        type="button"
        className={wide ? footer.footerEntry : `${footer.footerEntry} ${footer.footerEntryCompact}`}
        onClick={() => setOpen(true)}
        title={stale ? `${t('footerTitle')} · ${staleText}` : t('footerTitle')}
        aria-haspopup="dialog"
      >
        <span className={stale ? `${footer.footerIcon} ${footer.footerStale}` : footer.footerIcon} aria-hidden="true">◈</span>
        {wide && (
          <span className={footer.footerText}>
            <span className={footer.footerMain}>
              {status === null
                ? t('footerDisabled')
                : poolOff
                  // Pool off = every request leaves from this machine.
                  ? t('footerLocal')
                  : <>{usable}<span className={footer.footerUnit}> / {total} {t('footerLabel')}</span></>}
            </span>
            <span className={footer.footerSub}>
              {t('footerRequests', { count: overview.requests.toLocaleString() })}
              {' · '}
              {compact(overview.tokens)} tok
              {/* Hidden at 0: "0 tok/s" reads as a stall, not an empty counter. */}
              {overview.speed > 0 && <>{' · '}{t('footerSpeed', { count: overview.speed.toLocaleString() })}</>}
            </span>
          </span>
        )}
        {/*
          A second footer trigger can halve this button's width, so the wide
          variant switches to the compact label by the button's OWN width
          (container query, footer.module.css); the rail always takes the
          single-line span. Every variant renders today's tokens.
        */}
        {wide ? (
          <span className={footer.footerCompactOnNarrow} title={footerSummary}>
            <span className={footer.footerCompactLine}>
              {status === null ? '—' : `${compact(overview.tokens)} tok`}
            </span>
            {status !== null && overview.speed > 0 && (
              <span className={footer.footerCompactLine}>
                {t('footerSpeed', { count: overview.speed.toLocaleString() })}
              </span>
            )}
          </span>
        ) : (
          <span className={footer.footerCompact} title={footerSummary}>
            {status === null ? '—' : `${compact(overview.tokens)} tok`}
          </span>
        )}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('statsTitle')}
        closeLabel={t('statsClose')}
        description={tab === 'usage'
          ? t('statsDescriptionUsage', { days: String(status?.usage?.retentionDays ?? 90) })
          : tab === 'tools'
            ? t('statsDescriptionTools')
            : t('statsDescription')}
        className={styles.statsModal}
        contentClassName={styles.statsContent}
      >
        {/* The tab bar sits OUTSIDE the scrolling pane, so tall content cannot
            drag it out of the card; the description follows the active pane. */}
        <SegmentedTabs
          items={tabs}
          value={tab}
          onChange={setTab}
          label={t('statsTabsLabel')}
          className={styles.statsTabs}
        />
        <div
          ref={paneRef}
          className={styles.statsPane}
          role="tabpanel"
          id={activeTab.panelId}
          aria-labelledby={activeTab.id}
        >
        {/* A later refresh failed: the numbers below are the last good ones. */}
        {stale && <p className={shared.statusStale} role="status" data-testid="stats-stale">{staleText}</p>}
        {tab === 'usage' ? (
          status?.usage == null
            ? <p className={shared.status}>{error !== null && status === null ? t('statsError') : t('usageNoStore')}</p>
            : <UsagePanel usage={status.usage} t={t} onClear={clearUsage} />
        ) : tab === 'tools' ? (
          <ToolCatalogPanel
            view={toolCatalog}
            t={t}
            busy={toolBusy}
            error={toolError === '' ? '' : bridgeErrorText({ code: '', message: toolError }, t('toolsError'))}
            confirmRecord={recordAsk && toolCatalog !== null
              ? t('toolsRecordConfirm', {
                current: String(toolCatalog.observedCount),
                baseline: String(toolCatalog.baselineCount),
              })
              : ''}
            onConfirmRecord={() => { void writeTools({ action: 'record', force: true }) }}
            onDismissRecord={() => setRecordAsk(false)}
            onSave={(name, wire, description) => {
              // Only the fields the operator actually filled, so an untouched
              // description keeps the default text instead of being frozen.
              const body: ToolCatalogAction = { action: 'save', name }
              if (wire.trim() !== '') body.wire = wire.trim()
              if (description.trim() !== '') body.description = description
              void writeTools(body)
            }}
            onSaveDefault={(name, wire, description) => {
              const body: ToolCatalogAction = { action: 'save', name, target: 'default' }
              if (wire.trim() !== '') body.wire = wire.trim()
              if (description.trim() !== '') body.description = description
              void writeTools(body)
            }}
            onReset={(name) => { void writeTools({ action: 'reset', name }) }}
            onRecord={() => { void writeTools({ action: 'record' }) }}
          />
        ) : (
        <>
        <div className={shared.statsSummary}>
          <span className={shared.statsChip}>{poolOff ? t('footerDisabled') : t('footerUsable', { usable, total })}</span>
          <span className={shared.statsChip}>{t('statsSummaryRequests', { count: totals.requests.toLocaleString() })}</span>
          <span className={shared.statsChip}>{t('statsSummaryTokens', { count: compact(totals.tokens) })}</span>
          {totals.speed > 0 && (
            <span className={shared.statsChip}>{t('statsSummarySpeed', { count: totals.speed.toLocaleString() })}</span>
          )}
          <span className={shared.statsChip}>{t('statsSummaryInflight', { count: totals.inFlight })}</span>
          <span className={shared.statsChip}>{t('statsSummaryLocal', { count: (status?.local?.requests ?? 0).toLocaleString() })}</span>
          <span className={shared.statsChip}>{t('statsSummaryDirect', { count: status?.direct.requests ?? 0 })}</span>
          {/* The two pool-wide actions travel as ONE group at the row's trailing
              edge: they are the same kind of gesture (subscription refresh, a
              probe pass over the rows above), and as separate flex items each
              one's `margin-left: auto` claimed half the free space, so they
              drifted a field apart. */}
          {(hasSubscriptions || rows.length > 0) && (
            <span className={styles.statsSummaryActions}>
              {hasSubscriptions && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="stats-refresh-subscriptions"
                  disabled={busy !== ''}
                  title={t('statsRefreshSubscriptionsHint')}
                  onClick={() => { void refreshSubscriptions() }}
                >
                  {t('subscriptionRefreshNow')}
                </Button>
              )}
              {/* 立即验证 sits beside the refresh because both act on the rows
                  this table shows; it costs one probe per 待验证 row and
                  nothing for the rest. */}
              {rows.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="stats-verify-unproven"
                  disabled={busy !== '' || poolOff}
                  title={t('statsVerifiedHint')}
                  onClick={() => { void verifyUnproven() }}
                >
                  {t('verifyUnprovenNow')}
                </Button>
              )}
            </span>
          )}
        </div>
        {/* The settings card states the conversion numbers beside its own 立即刷新;
            this modal sends the SAME /probe scope, so it has to show the same
            numbers — otherwise a click looks like it did nothing. Counts come
            from /status, which the refresh re-reads when the round ends. */}
        {hasSubscriptions && status?.subscription != null && (
          <p className={shared.status} data-testid="stats-subscription-status">
            {busy === 'refresh-subscriptions'
              ? t('statsSubscriptionRefreshing')
              : (
                <>
                  {t('subscriptionStatus', {
                    label: t('sectionSubscription'),
                    pending: String(status.subscription.pendingConversion ?? 0),
                    admitted: String(status.subscription.convertedAdmitted ?? 0),
                  })}
                  {(status.subscription.lastError ?? '') !== '' ? ` · ${status.subscription.lastError ?? ''}` : ''}
                </>
              )}
          </p>
        )}
        {poolOff && status !== null && (
          <p className={shared.status}>{poolOffNotice(status, t)}</p>
        )}
        {!poolOff && (status?.composedUnder ?? '') !== '' && (
          <p className={shared.status}>
            {/* Both layers live on one request: the composer masks the body
                first, then this router picks the exit. Worth saying out loud —
                it is the difference between "the pool yielded" and "both work". */}
            {t('statsPoolComposed', { under: status?.composedUnder ?? '' })}
          </p>
        )}
        {!poolOff && rows.length === 0 && (status?.local?.requests ?? 0) === 0 ? (
          <p className={shared.status}>{error !== null && status === null ? t('statsError') : t('statsEmpty')}</p>
        ) : (
          <div className={styles.statsWrap}>
            <table className={styles.statsTable}>
              <thead>
                <tr>
                  <th>{t('statsColIp')}</th>
                  <th>{t('statsColRegion')}</th>
                  <th>{t('statsColState')}</th>
                  {sortableHeader('requests', t('statsColRequests'))}
                  {sortableHeader('input', t('statsColInput'))}
                  {sortableHeader('output', t('statsColOutput'))}
                  {sortableHeader('cache', t('statsColCache'))}
                  {sortableHeader('latency', t('statsColLatency'))}
                  <th>{t('statsColLastUsed')}</th>
                  <th>{t('statsColActions')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((exit) => {
                  const rowState = exitRowState(exit)
                  const usableRow = rowState === 'usable'
                  const dotClass = usableRow
                    ? styles.statsDotOk
                    : rowState === 'dead'
                      ? styles.statsDotBad
                      : styles.statsDotWarn
                  /**
                   * One word covered two different faults: a row nothing ever
                   * measured, and a row that HAS measured facts but lost its
                   * health claim (a renumbered port, or a failed lane probe).
                   * The second carried an exit IP and a latency while reading
                   * 「未验证」, so the label claimed "never tested" about a row
                   * that was tested this round.
                   */
                  const unproven = rowState === 'unproven'
                  const stateLabel = rowState === 'demoted'
                    ? t('stateDemoted')
                    : rowState === 'usable'
                      ? t('statsStateUsable')
                      : rowState === 'cooling'
                        ? t('stateCooling')
                        : rowState === 'dead'
                          ? t('stateDead')
                          : unproven
                            ? t('statsStateUnproven')
                            : t('statsStateUnverified')
                  return (
                    <tr key={exit.id} className={usableRow ? undefined : styles.statsRowMuted}>
                      {/* The location rides the IP cell as a tooltip. */}
                      <td className={shared.mono} title={exit.exitLocation || undefined}>
                        {/* A never-verified exit has no exit IP: its local
                            endpoint (the row id) follows the dash, muted. */}
                        {exit.exitIP !== '' ? exit.exitIP : t('statsNever')}
                        {exit.pinned ? ` · ${t('exitPinnedMark')}` : ''}
                        {exit.exitIP === '' && <span className={styles.statsEndpoint}>{exit.id}</span>}
                      </td>
                      <td className={styles.statsRegion} title={exit.exitLocation || undefined}>
                        {regionCode(exit.exitLocation) || t('statsNever')}
                      </td>
                      <td title={unproven ? t('stateUnprovenHint') : undefined}>
                        <span className={`${styles.statsDot} ${dotClass}`} aria-hidden="true" />
                        {stateLabel}
                      </td>
                      <td>{exit.requests.toLocaleString()}</td>
                      <td>{compact(exit.tokens.inputTokens)}</td>
                      <td className={styles.statsOutputCell}>
                        {compact(exit.tokens.outputTokens)}
                        {(exit.speed ?? 0) > 0 && (
                          <span className={styles.statsEndpoint}>{t('statsSpeedNote', { count: (exit.speed ?? 0).toLocaleString() })}</span>
                        )}
                      </td>
                      <td>{cacheTotal(exit.tokens) > 0 ? compact(cacheTotal(exit.tokens)) : '—'}</td>
                      <td>{exit.latencyMs > 0 ? `${exit.latencyMs}ms` : t('statsNever')}</td>
                      <td>
                        {exit.inFlight > 0 && (
                          <span className={styles.statsInflight}>{t('statsInflight', { count: exit.inFlight })}</span>
                        )}
                        {timeLabel(exit.lastUsedAt, t('statsNever'))}
                      </td>
                      {/* Two ICON actions: 固定 pins the pool's traffic to this
                          exit (through the bridge); 轮换 hands the row to the
                          candidate list. The words live in tooltip and label. */}
                      <td className={styles.statsActions}>
                        <span className={shared.actionGroup}>
                        {exit.pinned ? (
                          <button
                            type="button"
                            className={`${styles.rowAction} ${styles.rowActionActive}`}
                            disabled={busy !== ''}
                            title={t('statsUnpinHint')}
                            aria-label={t('statsUnpin')}
                            onClick={() => { void runExitAction('unpin') }}
                          >
                            <UnpinIcon />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={styles.rowAction}
                            disabled={busy !== ''}
                            title={t('statsPinHint')}
                            aria-label={t('statsPin')}
                            onClick={() => { void runExitAction('pin', exit.id) }}
                          >
                            <PinIcon />
                          </button>
                        )}
                        <button
                          type="button"
                          className={styles.rowAction}
                          disabled={busy !== ''}
                          title={t('statsRotateHint')}
                          aria-label={t('statsRotate')}
                          onClick={() => { void runExitAction('rotate', exit.id) }}
                        >
                          <RotateIcon />
                        </button>
                        <button
                          type="button"
                          className={styles.rowAction}
                          disabled={busy !== ''}
                          title={t('statsProbeHint')}
                          aria-label={t('statsProbe')}
                          onClick={() => { void runProbe(exit.id) }}
                        >
                          <ProbeIcon />
                        </button>
                        </span>
                      </td>
                    </tr>
                  )
                })}
                <tr className={styles.statsRowLocal} data-local-egress>
                  <td className={shared.mono}>{t('statsLocalIp')}</td>
                  <td>{t('statsNever')}</td>
                  <td>
                    {/* Green, like a usable exit: this machine IS a working egress. */}
                    <span className={`${styles.statsDot} ${styles.statsDotOk}`} aria-hidden="true" />
                    {t('statsLocalState')}
                  </td>
                  <td>{(status?.local?.requests ?? 0).toLocaleString()}</td>
                  <td>{status?.local === undefined ? t('statsNever') : compact(status.local.tokens.inputTokens)}</td>
                  <td className={styles.statsOutputCell}>
                    {status?.local === undefined ? t('statsNever') : (
                      <>
                        {compact(status.local.tokens.outputTokens)}
                        {(status.local.speed ?? 0) > 0 && (
                          <span className={styles.statsEndpoint}>{t('statsSpeedNote', { count: (status.local.speed ?? 0).toLocaleString() })}</span>
                        )}
                      </>
                    )}
                  </td>
                  <td>{status?.local === undefined || cacheTotal(status.local.tokens) === 0 ? '—' : compact(cacheTotal(status.local.tokens))}</td>
                  <td>{t('statsNever')}</td>
                  <td>{timeLabel(status?.local?.lastUsedAt ?? 0, t('statsNever'))}</td>
                  {/* 固定 on the 本机 row pins local egress itself: no exit at all. */}
                  <td className={styles.statsActions}>
                    <span className={shared.actionGroup}>
                    {status?.pinned?.local === true ? (
                      <button
                        type="button"
                        className={`${styles.rowAction} ${styles.rowActionActive}`}
                        disabled={busy !== ''}
                        title={t('statsUnpinHint')}
                        aria-label={t('statsUnpin')}
                        onClick={() => { void runExitAction('unpin') }}
                      >
                        <UnpinIcon />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.rowAction}
                        disabled={busy !== ''}
                        title={t('statsPinLocalHint')}
                        aria-label={t('statsPin')}
                        onClick={() => { void runExitAction('pin-local') }}
                      >
                        <PinIcon />
                      </button>
                    )}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        </>
        )}
        </div>
        {/* The outcome toast docks at the modal card's bottom-right corner;
            `key` restarts the show cycle when the same text fires twice. */}
        {note !== null && (
          <div
            key={note.seq}
            className={note.warn ? `${styles.statsToast} ${styles.statsToastWarn}` : styles.statsToast}
            style={{ '--stats-toast-hold': `${TOAST_HOLD_MS}ms` } as CSSProperties}
            role="status"
          >
            {note.text}
          </div>
        )}
      </Modal>
    </>
  )
}
