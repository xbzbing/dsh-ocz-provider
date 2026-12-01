/**
 * Reload handoff ORDER: the outgoing generation has to hand the routing layer
 * over before its own dispose awaits.
 *
 * A profile recompose starts the next generation while the previous one is
 * still disposing, and that generation asks for the slot exactly once, as it
 * assembles (pool/slot-lease.ts). Offering the layer after the health flush
 * loses that race, and the layer still sitting in the slot then reads as some
 * OTHER dispatcher plugin: the pool defers to itself (docs/ip-pool.md R1) and
 * the process goes direct until something happens to reinstall.
 *
 * The real startIpPool runs here; only undici is a stub, and the health store
 * points at a temp path — the flush is the await this test needs to exist.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startIpPool } from '../src/ip-pool.ts'
import { closeLease, dropSlot, takeSlot } from '../src/pool/slot-lease.ts'
import type { UndiciSeam } from '../src/pool/dispatcher.ts'

const quiet = { info: () => {}, warn: () => {} }

/** Dispatcher slot with the real setter semantics (undici 8.x returns void). */
function makeSeam(): UndiciSeam & { initial: unknown; peek: () => unknown } {
  class Agent {
    dispatch(): boolean {
      return true
    }
    async destroy(): Promise<void> {}
    async close(): Promise<void> {}
  }
  class ProxyAgent extends Agent {}
  const initial = new Agent()
  let slot: unknown = initial
  return {
    Agent: Agent as never,
    ProxyAgent: ProxyAgent as never,
    initial,
    fetch: undefined,
    getGlobalDispatcher: () => slot as never,
    setGlobalDispatcher(next: unknown): undefined {
      slot = next
      return undefined
    },
    peek: () => slot,
  }
}

test('dispose offers the live layer before its trailing awaits', async () => {
  dropSlot() // a lease from another test must never answer for this one
  const dir = mkdtempSync(join(tmpdir(), 'oc2dsh-handoff-'))
  const home = process.env.OC2DSH_HOME
  process.env.OC2DSH_HOME = dir
  try {
    const seam = makeSeam()
    const runtime = await startIpPool(
      { ipPool: { enabled: true, manual: ['http://127.0.0.1:7890'] } },
      quiet,
      {
        undici: seam as unknown as UndiciSeam,
        slotLease: true,
        rowsLease: false,
        persistPoolHealth: true,
        poolHealthPath: join(dir, 'pool-health.json'),
      },
    )
    assert.ok(runtime !== null)
    assert.notEqual(seam.peek(), seam.initial, 'precondition: the layer is installed')

    // Not awaited: this is the instant the next generation assembles at.
    const pending = runtime.dispose()
    const offered = takeSlot()
    assert.ok(offered !== null, 'the layer is only useful to the next generation if it is offered before the flush resolves')
    await pending

    closeLease(offered)
    assert.equal(seam.peek(), seam.initial, 'closing the unclaimed layer restores the slot')
  } finally {
    if (home === undefined) delete process.env.OC2DSH_HOME
    else process.env.OC2DSH_HOME = home
    rmSync(dir, { recursive: true, force: true })
  }
})
