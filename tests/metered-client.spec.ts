import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createMeteredClaude,
  FALLBACK_MODEL,
  type MeteredMessageParams,
  MissingApiKeyError,
  SpendCapExceededError,
  type SpendLogger,
  UnmeterableRequestError,
  usageByModel,
} from '../src/metered-client'
import { costMicros } from '../src/pricing'
import { createD1UsageLedger } from '../src/usage-ledger'
import { createTestDatabase } from './test-database'

const NOW = () => new Date('2026-10-04T12:00:00Z')
const CAP = 2_000_000

const PARAMS: MeteredMessageParams = {
  max_tokens: 4_000,
  messages: [{ role: 'user', content: 'Write a product description for a desk lamp.' }],
}

function message(overrides: Partial<BetaMessage> = {}): BetaMessage {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: '{}', citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 1_000,
      output_tokens: 500,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      iterations: null,
    },
    ...overrides,
  } as BetaMessage
}

function fakeClient(result: () => Promise<BetaMessage>) {
  const stream = vi.fn((_body: unknown, _options?: unknown) => ({
    finalMessage: result,
  }))
  return {
    stream,
    client: { beta: { messages: { stream } } } as unknown as Pick<
      Anthropic,
      'beta'
    >,
  }
}

describe('the metered Claude client', () => {
  let db: ReturnType<typeof createTestDatabase>

  beforeEach(() => {
    db = createTestDatabase()
  })
  afterEach(() => db.close())

  it('refuses to build without a key', () => {
    expect(() =>
      createMeteredClaude({
        apiKey: '  ',
        ledger: createD1UsageLedger(db),
        capMicros: CAP,
      }),
    ).toThrow(MissingApiKeyError)
  })

  it('settles a call at its real cost and sends the fallback model', async () => {
    const { client, stream } = fakeClient(async () => message())
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: CAP,
      client,
      now: NOW,
    })

    const { costMicros: cost } = await claude.createMessage({
      feature: 'compose',
      userId: 7,
      params: PARAMS,
    })

    // 1,000 × $4 + 500 × $20 per million tokens.
    expect(cost).toBe(14_000)
    expect(db.rows()).toMatchObject([
      { state: 'settled', cost_micros: 14_000, user_id: '7', month: '2026-10' },
    ])
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-opus-5-5',
        fallbacks: [{ model: FALLBACK_MODEL }],
      }),
    )
  })

  it('refuses before calling the API once the month is spent', async () => {
    const { client, stream } = fakeClient(async () => message())
    const ledger = createD1UsageLedger(db)
    await ledger.reserve({
      month: '2026-10',
      feature: 'compose',
      userId: null,
      model: 'claude-opus-5-5',
      reserveMicros: 1_990_000,
      capMicros: CAP,
    })
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger,
      capMicros: CAP,
      client,
      now: NOW,
    })

    await expect(
      claude.createMessage({ feature: 'compose', userId: 1, params: PARAMS }),
    ).rejects.toBeInstanceOf(SpendCapExceededError)
    expect(stream).not.toHaveBeenCalled()
  })

  it('releases the reservation when the API answers with an error', async () => {
    const { client } = fakeClient(async () => {
      throw new Anthropic.APIError(529, undefined, 'overloaded', new Headers())
    })
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: CAP,
      client,
      now: NOW,
    })

    await expect(
      claude.createMessage({ feature: 'compose', userId: 1, params: PARAMS }),
    ).rejects.toThrow()
    expect(await claude.remainingMicros()).toBe(CAP)
  })

  it('keeps the worst case when the call fails without an API answer', async () => {
    const { client } = fakeClient(async () => {
      throw new TypeError('network connection lost')
    })
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: CAP,
      client,
      now: NOW,
    })

    await expect(
      claude.createMessage({ feature: 'compose', userId: 1, params: PARAMS }),
    ).rejects.toThrow('network connection lost')
    expect(await claude.remainingMicros()).toBeLessThan(CAP)
  })
})

describe('requests the meter cannot price', () => {
  const unpriceable: [string, unknown][] = [
    [
      'server tools',
      {
        ...PARAMS,
        tools: [{ type: 'web_search_20260209', name: 'web_search' }],
      },
    ],
    [
      'a PDF document',
      {
        ...PARAMS,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'document',
                source: { type: 'url', url: 'https://example.com/a.pdf' },
              },
            ],
          },
        ],
      },
    ],
    [
      'a one-hour cache write',
      {
        ...PARAMS,
        system: [
          {
            type: 'text',
            text: 'x',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    ],
  ]

  it.each(unpriceable)(
    'refuses %s before reserving or calling',
    async (_name, params) => {
      const db = createTestDatabase()
      const { client, stream } = fakeClient(async () => message())
      const claude = createMeteredClaude({
        apiKey: 'test',
        ledger: createD1UsageLedger(db),
        capMicros: CAP,
        client,
        now: NOW,
      })
      await expect(
        claude.createMessage({
          feature: 'compose',
          userId: 1,
          params: params as MeteredMessageParams,
        }),
      ).rejects.toBeInstanceOf(UnmeterableRequestError)
      expect(stream).not.toHaveBeenCalled()
      expect(db.rows()).toHaveLength(0)
      db.close()
    },
  )
})

describe('usage by model', () => {
  it('prices each model in a fallback response at its own rate', () => {
    const parts = usageByModel(
      message({
        model: FALLBACK_MODEL,
        usage: {
          input_tokens: 2_000,
          output_tokens: 300,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [
            {
              type: 'message',
              model: 'claude-opus-5-5',
              input_tokens: 1_000,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_creation: null,
            },
            {
              type: 'fallback_message',
              model: FALLBACK_MODEL,
              input_tokens: 1_000,
              output_tokens: 200,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_creation: null,
            },
          ],
        } as unknown as BetaMessage['usage'],
      }),
    )
    expect(parts.map((p) => p.model)).toEqual([
      'claude-opus-5-5',
      FALLBACK_MODEL,
    ])
    // $4/$20 for the first part, $5/$25 for the fallback.
    expect(parts.map(costMicros)).toEqual([6_000, 10_000])
  })

  it('prices an unknown model at the dearest rate on the list', () => {
    expect(
      costMicros({ model: 'claude-new', inputTokens: 1, outputTokens: 1 }),
    ).toBe(60)
  })
})

describe('client options', () => {
  it('reads a cap function on every call, so a raised cap applies at once', async () => {
    const db = createTestDatabase()
    let cap = 0
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: () => cap,
      client: fakeClient(async () => message()).client,
    })
    expect(await claude.remainingMicros()).toBe(0)
    cap = 5_000_000
    expect(await claude.remainingMicros()).toBe(5_000_000)
    db.close()
  })

  it('passes a timeout to the SDK, without retries, only when the caller sets one', async () => {
    const db = createTestDatabase()
    const { client, stream } = fakeClient(async () => message())
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: CAP,
      client,
    })
    await claude.createMessage({
      feature: 'compose',
      userId: null,
      params: PARAMS,
    })
    await claude.createMessage({
      feature: 'compose',
      userId: null,
      params: PARAMS,
      timeoutMs: 20_000,
    })
    expect(stream.mock.calls[0]).toHaveLength(1)
    expect(stream.mock.calls[1]?.[1]).toEqual({
      timeout: 20_000,
      maxRetries: 0,
    })
    db.close()
  })

  it('reports refusals to the logger it is given', async () => {
    const db = createTestDatabase()
    const logger: SpendLogger = { info: vi.fn(), warn: vi.fn() }
    const claude = createMeteredClaude({
      apiKey: 'test',
      ledger: createD1UsageLedger(db),
      capMicros: 0,
      logger,
      client: fakeClient(async () => message()).client,
    })
    await expect(
      claude.createMessage({ feature: 'compose', userId: 1, params: PARAMS }),
    ).rejects.toBeInstanceOf(SpendCapExceededError)
    expect(logger.warn).toHaveBeenCalledWith(
      'ai call refused at the monthly cap',
      expect.objectContaining({ feature: 'compose', capMicros: 0 }),
    )
    db.close()
  })
})
