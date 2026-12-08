import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Database from 'better-sqlite3'

import type { UsageD1Database } from '../src/usage-ledger'

const SCHEMA = readFileSync(
  join(import.meta.dirname, '..', 'examples', 'worker', 'schema.sql'),
  'utf8',
)

/** better-sqlite3 behind the slice of the D1 binding the ledger declares. */
export function createTestDatabase(): UsageD1Database & {
  close(): void
  rows(): Record<string, unknown>[]
} {
  const db = new Database(':memory:')
  db.exec(SCHEMA)

  return {
    close: () => db.close(),
    rows: () =>
      db.prepare('SELECT * FROM ai_usage ORDER BY id').all() as Record<
        string,
        unknown
      >[],
    prepare(query: string) {
      const statement = db.prepare(query)
      let bound: unknown[] = []
      const wrapper = {
        bind(...values: unknown[]) {
          bound = values
          return wrapper
        },
        async all<T>() {
          if (!statement.reader) {
            statement.run(...bound)
            return { results: [] as T[] }
          }
          return { results: statement.all(...bound) as T[] }
        },
        async run() {
          return statement.run(...bound)
        },
      }
      return wrapper
    },
  }
}
