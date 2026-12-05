/**
 * The one sentence the stats modal shows when no traffic goes through an exit.
 *
 * Three states share the empty table: the pool was never SWITCHED ON, the
 * routing layer YIELDED to another dispatcher, or the switch is on and the
 * assembly FAILED. Only the saved switch value separates the first from the
 * third, so the sentence is picked here rather than from a runtime flag.
 */
import type { IpPoolKey } from './locales.ts'
import type { PoolStatusView } from './types.ts'

/** The card's translator (`settings.ip-pool` dictionary). */
export type PoolNoticeTranslate = (key: IpPoolKey, params?: Record<string, unknown>) => string

/**
 * Pick the sentence for a pool whose runtime carries no traffic.
 *
 * Order matters: the saved switch decides whether "off" is the honest answer;
 * a live installer that yielded is its own case; anything else has the switch
 * on and no runtime, which is an assembly fault worth naming with its cause.
 */
export function poolOffNotice(status: PoolStatusView, t: PoolNoticeTranslate): string {
  if (status.settingsEnabled === false) return t('statsPoolOff')
  if ((status.deferredReason ?? '') !== '') {
    return t('statsPoolDeferred', { reason: status.deferredReason })
  }
  if (status.settingsEnabled === true || status.runtimeReady === false) {
    const reason = (status.assemblyError ?? '') !== ''
      ? status.assemblyError
      : t('statsPoolNoError')
    return t('statsPoolNotReady', { error: reason })
  }
  return t('statsPoolOff')
}
