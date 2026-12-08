import type Anthropic from '@anthropic-ai/sdk'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { describe, expect, it } from 'vitest'

import {
  createMeteredClaude,
  DEFAULT_MODEL,
  FALLBACK_MODEL,
  type MeteredMessageParams,
} from '../src/metered-client'
import { estimateInputTokens, worstCaseMicros } from '../src/pricing'
import { createD1UsageLedger } from '../src/usage-ledger'
import { createTestDatabase } from './test-database'

const MAX_TOKENS = 1_000

function attempt(
  type: string,
  model: string,
  inputTokens: number,
  outputTokens = MAX_TOKENS,
) {
  return {
    type,
    model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: null,
  }
}

function reply(inputTokens: number, withFallback: boolean): BetaMessage {
  const iterations = withFallback
    ? [
        attempt('message', DEFAULT_MODEL, inputTokens),
        attempt('fallback_message', FALLBACK_MODEL, inputTokens),
      ]
    : null
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: withFallback ? FALLBACK_MODEL : DEFAULT_MODEL,
    content: [],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: MAX_TOKENS,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      iterations,
    },
  } as unknown as BetaMessage
}

async function reservedAndSettled(
  params: MeteredMessageParams,
  message: BetaMessage,
): Promise<{ reserved: number; settled: number }> {
  const db = createTestDatabase()
  let reserved = 0
  const stream = () => ({
    finalMessage: async () => {
      reserved = Number(db.rows()[0]?.reserved_micros)
      return message
    },
  })
  const claude = createMeteredClaude({
    apiKey: 'test',
    ledger: createD1UsageLedger(db),
    capMicros: Number.MAX_SAFE_INTEGER,
    client: { beta: { messages: { stream } } } as unknown as Pick<
      Anthropic,
      'beta'
    >,
  })
  const { costMicros } = await claude.createMessage({
    feature: 'test',
    userId: null,
    params,
  })
  db.close()
  return { reserved, settled: costMicros }
}

describe('the reservation is an upper bound', () => {
  it('covers a refusal mid-answer that bills both models in full', async () => {
    const params: MeteredMessageParams = {
      max_tokens: MAX_TOKENS,
      messages: [{ role: 'user', content: 'Describe this product.' }],
    }
    const { reserved, settled } = await reservedAndSettled(
      params,
      reply(10, true),
    )
    expect(reserved).toBeGreaterThanOrEqual(settled)
  })

  it('covers a fallback that reads the partial answer as input', async () => {
    const params: MeteredMessageParams = {
      max_tokens: MAX_TOKENS,
      messages: [{ role: 'user', content: 'Describe this product.' }],
    }
    const partial = 900
    const message = reply(10, true)
    message.usage.iterations = [
      attempt('message', DEFAULT_MODEL, 10, partial),
      attempt('fallback_message', FALLBACK_MODEL, 10 + partial),
    ] as unknown as BetaMessage['usage']['iterations']
    const { reserved, settled } = await reservedAndSettled(params, message)
    expect(reserved).toBeGreaterThanOrEqual(settled)
  })

  it('covers text that takes one token per character', async () => {
    const text = '日本語の説明文'.repeat(400)
    const params: MeteredMessageParams = {
      max_tokens: MAX_TOKENS,
      messages: [{ role: 'user', content: text }],
    }
    const { reserved, settled } = await reservedAndSettled(
      params,
      reply(text.length, false),
    )
    expect(reserved).toBeGreaterThanOrEqual(settled)
  })
})

describe('the worst case', () => {
  it('counts one input token per UTF-8 byte', () => {
    expect(estimateInputTokens({ text: 'abc日' })).toBe(6)
  })

  it('adds every model in the chain and prices input at the cache-write rate', () => {
    // Opus 5.5: 1,000 × $4 × 1.25 + 1,000 × $20 = 25,000.
    // Opus 4.8 reads the partial answer too: 2,000 × $5 × 1.25 + 1,000 × $25 = 37,500.
    expect(
      worstCaseMicros({
        models: ['claude-opus-5-5', 'claude-opus-4-8'],
        inputTokens: 1_000,
        maxOutputTokens: 1_000,
      }),
    ).toBe(62_500)
  })
})
