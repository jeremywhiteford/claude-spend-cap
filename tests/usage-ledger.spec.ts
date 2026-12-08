import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  createD1UsageLedger,
  monthKey,
  readMonthSummary,
  type UsageLedger,
} from '../src/usage-ledger'
import { createTestDatabase } from './test-database'

const CAP = 2_000_000
const MONTH = '2026-10'

function reservation(reserveMicros: number, month = MONTH) {
  return {
    month,
    feature: 'compose',
    userId: '1',
    model: 'claude-opus-5-5',
    reserveMicros,
    capMicros: CAP,
  }
}

describe('the usage ledger', () => {
  let db: ReturnType<typeof createTestDatabase>
  let ledger: UsageLedger

  beforeEach(() => {
    db = createTestDatabase()
    ledger = createD1UsageLedger(db)
  })
  afterEach(() => db.close())

  it('reserves while the month has room and counts the reservation', async () => {
    const id = await ledger.reserve(reservation(500_000))
    expect(id).toBeTypeOf('number')
    expect(await ledger.spentMicros(MONTH)).toBe(500_000)
  })

  it('refuses a reservation that would cross the cap, and writes nothing', async () => {
    await ledger.reserve(reservation(1_500_000))
    expect(await ledger.reserve(reservation(600_000))).toBeNull()
    expect(db.rows()).toHaveLength(1)
  })

  it('accepts a reservation that lands exactly on the cap', async () => {
    await ledger.reserve(reservation(1_500_000))
    expect(await ledger.reserve(reservation(500_000))).not.toBeNull()
  })

  it('replaces the worst case with the real cost on settle', async () => {
    const id = await ledger.reserve(reservation(1_900_000))
    if (id == null) throw new Error('expected a reservation')
    await ledger.settle(id, {
      model: 'claude-opus-5-5',
      costMicros: 40_000,
      inputTokens: 2_000,
      outputTokens: 1_600,
    })
    expect(await ledger.spentMicros(MONTH)).toBe(40_000)
    // The room the settle freed is usable straight away.
    expect(await ledger.reserve(reservation(1_900_000))).not.toBeNull()
    expect(db.rows()[0]).toMatchObject({
      state: 'settled',
      cost_micros: 40_000,
      input_tokens: 2_000,
      output_tokens: 1_600,
    })
  })

  it('keeps months apart, so the cap resets on the first', async () => {
    await ledger.reserve(reservation(2_000_000, '2026-09'))
    expect(await ledger.reserve(reservation(2_000_000, MONTH))).not.toBeNull()
    expect(await ledger.spentMicros('2026-09')).toBe(2_000_000)
  })

  it('keys months in UTC', () => {
    expect(monthKey(new Date('2026-10-31T23:59:59Z'))).toBe('2026-10')
    expect(monthKey(new Date('2026-11-01T00:00:00Z'))).toBe('2026-11')
  })
})

describe('readMonthSummary', () => {
  it('sums one month, open reservations at their worst case', async () => {
    const db = createTestDatabase()
    const ledger = createD1UsageLedger(db)
    const settled = await ledger.reserve(reservation(50_000))
    if (settled == null) throw new Error('expected a reservation')
    await ledger.settle(settled, {
      model: 'claude-opus-5-5',
      costMicros: 9_000,
      inputTokens: 1_800,
      outputTokens: 90,
    })
    await ledger.reserve(reservation(50_000))
    await ledger.reserve(reservation(70_000, '2026-09'))

    expect(await readMonthSummary(db, MONTH)).toEqual({
      month: MONTH,
      spentMicros: 59_000,
      calls: 2,
      inputTokens: 1_800,
      outputTokens: 90,
    })
    db.close()
  })
})
