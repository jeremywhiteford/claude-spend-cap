import type Anthropic from '@anthropic-ai/sdk'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { describe, expect, it, vi } from 'vitest'

import {
  createMeteredClaude,
  type MeteredMessageParams,
  SpendCapExceededError,
} from '../src/metered-client'
import { createD1UsageLedger, type UsageLedger } from '../src/usage-ledger'
import { createTestDatabase } from './test-database'

const NOW = () => new Date('2026-10-04T12:00:00Z')
const CALLS = 12
const ALLOWED = 5
const API_LATENCY_MS = 20

const PARAMS: MeteredMessageParams = {
  max_tokens: 1_000,
  messages: [{ role: 'user', content: 'Summarise this paragraph.' }],
}

const REPLY = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    iterations: null,
  },
} as unknown as BetaMessage

function slowClient() {
  let inFlight = 0
  let peak = 0
  const stream = vi.fn(() => ({
    finalMessage: async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, API_LATENCY_MS))
      inFlight -= 1
      return REPLY
    },
  }))
  return {
    stream,
    peak: () => peak,
    client: { beta: { messages: { stream } } } as unknown as Pick<
      Anthropic,
      'beta'
    >,
  }
}

async function reserveSizeFor(params: MeteredMessageParams): Promise<number> {
  const db = createTestDatabase()
  const ledger = createD1UsageLedger(db)
  let size = 0
  const recording: UsageLedger = {
    ...ledger,
    reserve: (reservation) => {
      size = reservation.reserveMicros
      return ledger.reserve(reservation)
    },
  }
  await createMeteredClaude({
    apiKey: 'test',
    ledger: recording,
    capMicros: Number.MAX_SAFE_INTEGER,
    client: slowClient().client,
    now: NOW,
  }).createMessage({ feature: 'probe', userId: null, params })
  db.close()
  return size
}

describe('parallel calls against a small cap', () => {
  it('lets through only the calls whose worst case fits', async () => {
    const reserve = await reserveSizeFor(PARAMS)
    const db = createTestDatabase()
    const api = slowClient()
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: ALLOWED * reserve + Math.floor(reserve / 2),
      client: api.client,
      now: NOW,
    })

    const results = await Promise.allSettled(
      Array.from({ length: CALLS }, (_, index) =>
        claude.createMessage({
          feature: 'summary',
          userId: index,
          params: PARAMS,
        }),
      ),
    )

    const passed = results.filter((r) => r.status === 'fulfilled')
    const refused = results.filter(
      (r) =>
        r.status === 'rejected' && r.reason instanceof SpendCapExceededError,
    )
    expect(passed).toHaveLength(ALLOWED)
    expect(refused).toHaveLength(CALLS - ALLOWED)
    expect(api.stream).toHaveBeenCalledTimes(ALLOWED)
    expect(api.peak()).toBe(ALLOWED)
    expect(db.rows()).toHaveLength(ALLOWED)
    db.close()
  })
})
