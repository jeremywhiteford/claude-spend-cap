/**
 * What a Claude call costs, in micro-dollars.
 *
 * Integer micro-dollars rather than floating dollars, so the ledger sums
 * exactly and the cap comparison in SQL is a plain integer compare. A price in
 * dollars per million tokens is, conveniently, micro-dollars per token, so a
 * cost is `tokens × price` with no further scaling.
 *
 * The table lists the default model and the models server-side fallback can
 * hand a request to. A model missing from it is priced as the most expensive
 * row: an unknown model over-counting against the cap is the safe direction,
 * and under-counting is how a cap stops meaning anything.
 */

export type ModelPrice = {
  /** Dollars per million uncached input tokens. */
  input: number
  /** Dollars per million output tokens. */
  output: number
  /** Dollars per million tokens read from the prompt cache. */
  cacheRead: number
}

/** Prompt-cache writes (5-minute TTL) bill at 1.25× the input rate. */
const CACHE_WRITE_MULTIPLIER = 1.25

/** Prices as published on 2026-09-25. Check them before you rely on them. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
}

const MOST_EXPENSIVE: ModelPrice = Object.values(MODEL_PRICES).reduce(
  (max, price) => (price.output > max.output ? price : max),
)

export function priceFor(model: string | null | undefined): ModelPrice {
  return (model && MODEL_PRICES[model]) || MOST_EXPENSIVE
}

/** One model's share of a response's token usage. */
export type TokenUsage = {
  model: string | null | undefined
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens?: number | null
  cacheCreationInputTokens?: number | null
}

export function costMicros(usage: TokenUsage): number {
  const price = priceFor(usage.model)
  const raw =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    (usage.cacheReadInputTokens ?? 0) * price.cacheRead +
    (usage.cacheCreationInputTokens ?? 0) * price.input * CACHE_WRITE_MULTIPLIER
  return Math.ceil(raw)
}

/**
 * The most a request can cost before it is sent: every model in the fallback
 * chain running in full, each with the whole input written to the prompt cache
 * and every allowed output token.
 *
 * Every model counts, not only the dearest, because a refusal part way through
 * an answer bills that attempt and the fallback attempt both. On a stream, the
 * fallback model also reads the partial answer as input, so each later attempt
 * adds up to `maxOutputTokens` of input per attempt before it. Input is priced
 * at the cache-write rate because a 5-minute cache write bills 1.25 times the
 * input rate.
 *
 * This is what the ledger reserves. Settling replaces it with the real cost,
 * which is almost always far lower, because `max_tokens` is a ceiling and not
 * a forecast.
 */
export function worstCaseMicros(args: {
  models: readonly string[]
  inputTokens: number
  maxOutputTokens: number
}): number {
  return args.models.reduce(
    (sum, model, attempt) =>
      sum +
      costMicros({
        model,
        inputTokens: 0,
        cacheCreationInputTokens:
          args.inputTokens + attempt * args.maxOutputTokens,
        outputTokens: args.maxOutputTokens,
      }),
    0,
  )
}

/**
 * An input-token estimate from the request body alone that is never too low.
 *
 * Counting exactly would cost a `count_tokens` round trip on every call. The
 * reservation only has to be an upper bound, so this takes one token per UTF-8
 * byte of the serialised text. A token is at least one byte, so no text can
 * use more tokens than that. English runs near four bytes per token, so the
 * estimate is high for it. Each image adds a flat allowance above what the
 * largest image costs once the API has downscaled it.
 */
export const TOKENS_PER_IMAGE_ALLOWANCE = 5_000

const UTF8 = new TextEncoder()

export function estimateInputTokens(args: {
  text: string
  imageCount?: number
}): number {
  return (
    UTF8.encode(args.text).length +
    (args.imageCount ?? 0) * TOKENS_PER_IMAGE_ALLOWANCE
  )
}

export function usdToMicros(usd: number): number {
  return Math.round(usd * 1_000_000)
}

export function microsToUsd(micros: number): number {
  return micros / 1_000_000
}
