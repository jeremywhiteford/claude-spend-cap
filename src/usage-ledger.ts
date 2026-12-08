/**
 * The spend ledger: one row per Claude call, and a monthly total that a new
 * call may not push past the cap.
 *
 * ## Reserve, then settle
 *
 * A call's cost is only known once it returns. Checking the total before the
 * call and recording it after lets two parallel calls both see room under the
 * cap and both spend it. So the order is:
 *
 * 1. `reserve` writes a row holding the call's worst-case cost, in one
 *    statement whose WHERE clause refuses the insert if that would cross the
 *    cap. SQLite and D1 run one write statement at a time per database, so two
 *    reservations cannot both pass the check against the same total.
 * 2. The call runs.
 * 3. `settle` replaces the reservation with what the call really cost.
 *
 * An open reservation counts at its worst case until it is settled. A process
 * killed mid-call leaves one open for the rest of the month, which
 * over-counts. That is the direction a cap should fail in.
 */

/**
 * The slice of Cloudflare's D1 binding used here, narrowed structurally so the
 * package needs no Workers types. A D1 binding fits it as it is, and the tests
 * wrap better-sqlite3 in the same shape.
 */
export interface UsageD1Statement {
  bind(...values: unknown[]): UsageD1Statement
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>
  run(): Promise<unknown>
}

export interface UsageD1Database {
  prepare(query: string): UsageD1Statement
}

export type UsageReservation = {
  /** Calendar month in UTC, `YYYY-MM`. The cap resets on the first. */
  month: string
  /** What the call is for, e.g. `compose`. Lets the operator see the split. */
  feature: string
  /** The user who asked, when there is one. */
  userId: string | null
  /** The model asked for. Fallback may serve the call with another. */
  model: string
  reserveMicros: number
  capMicros: number
}

export type UsageSettlement = {
  model: string
  costMicros: number
  inputTokens: number
  outputTokens: number
}

export interface UsageLedger {
  /** The new row's id, or `null` when the reservation would cross the cap. */
  reserve(reservation: UsageReservation): Promise<number | null>
  settle(id: number, settlement: UsageSettlement): Promise<void>
  /** Spend counted against `month`, open reservations at their worst case. */
  spentMicros(month: string): Promise<number>
}

export const AI_USAGE_TABLE = 'ai_usage'

/**
 * A row's contribution to the month: what it cost once settled, what it might
 * cost while still open.
 */
const COUNTED = `CASE WHEN state = 'reserved' THEN reserved_micros ELSE cost_micros END`

export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7)
}

export function createD1UsageLedger(db: UsageD1Database): UsageLedger {
  return {
    async reserve(r) {
      const { results } = await db
        .prepare(
          `INSERT INTO ${AI_USAGE_TABLE}
             (month, feature, user_id, model, state, reserved_micros, cost_micros, input_tokens, output_tokens)
           SELECT ?, ?, ?, ?, 'reserved', ?, 0, 0, 0
           WHERE (SELECT COALESCE(SUM(${COUNTED}), 0) FROM ${AI_USAGE_TABLE} WHERE month = ?) + ? <= ?
           RETURNING id`,
        )
        .bind(
          r.month,
          r.feature,
          r.userId,
          r.model,
          r.reserveMicros,
          r.month,
          r.reserveMicros,
          r.capMicros,
        )
        .all<{ id: number }>()
      const row = results?.[0]
      return row ? Number(row.id) : null
    },

    async settle(id, s) {
      await db
        .prepare(
          `UPDATE ${AI_USAGE_TABLE}
             SET state = 'settled', model = ?, cost_micros = ?, input_tokens = ?, output_tokens = ?,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`,
        )
        .bind(s.model, s.costMicros, s.inputTokens, s.outputTokens, id)
        .run()
    },

    async spentMicros(month) {
      const { results } = await db
        .prepare(
          `SELECT COALESCE(SUM(${COUNTED}), 0) AS spent FROM ${AI_USAGE_TABLE} WHERE month = ?`,
        )
        .bind(month)
        .all<{ spent: number }>()
      return Number(results?.[0]?.spent ?? 0)
    },
  }
}

/** What a month looked like, for a usage page or a report. */
export type UsageMonthSummary = {
  month: string
  /** Same figure the cap is checked against: open reservations at worst case. */
  spentMicros: number
  calls: number
  inputTokens: number
  outputTokens: number
}

export async function readMonthSummary(
  db: UsageD1Database,
  month: string,
): Promise<UsageMonthSummary> {
  const { results } = await db
    .prepare(
      `SELECT COALESCE(SUM(${COUNTED}), 0) AS spent,
              COUNT(*) AS calls,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM ${AI_USAGE_TABLE} WHERE month = ?`,
    )
    .bind(month)
    .all<{
      spent: number
      calls: number
      input_tokens: number
      output_tokens: number
    }>()
  const row = results?.[0]
  return {
    month,
    spentMicros: Number(row?.spent ?? 0),
    calls: Number(row?.calls ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
  }
}
