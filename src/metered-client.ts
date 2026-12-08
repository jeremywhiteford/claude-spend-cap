/**
 * A Claude client with a hard monthly spend cap.
 *
 * Several sites or tenants can share one Anthropic key, so the key cannot
 * carry a limit for each of them. The limit lives here instead: each call
 * reserves its worst-case cost in the tenant's own ledger before it is sent,
 * and is settled at its real cost when it returns. A call that would take the
 * month past the cap is refused before any token is spent.
 *
 * Runs on Cloudflare Workers as it is: `@anthropic-ai/sdk` speaks `fetch` and
 * pulls no Node built-ins into the request path.
 *
 * Calls stream and collect the final message. Nothing is streamed onward.
 * Streaming is here only so a long generation cannot hit the SDK's
 * non-streaming timeout.
 */

import Anthropic from '@anthropic-ai/sdk'
import type {
  BetaMessage,
  MessageCreateParams,
} from '@anthropic-ai/sdk/resources/beta/messages/messages'

import {
  costMicros,
  estimateInputTokens,
  type TokenUsage,
  worstCaseMicros,
} from './pricing'
import { monthKey, type UsageLedger } from './usage-ledger'

/** The model a call asks for unless the caller names another. */
export const DEFAULT_MODEL = 'claude-opus-5-5'

/**
 * Where a refused request goes (server-side fallback). Named rather than
 * `'default'` so the ledger knows the dearest model a call can land on, and
 * reserves for it. With `'default'` the API picks, and the only safe
 * reservation would be the most expensive model on the price list.
 */
export const FALLBACK_MODEL = 'claude-opus-4-8'
const FALLBACK_BETA = 'server-side-fallback-2026-06-01'

export class MissingApiKeyError extends Error {
  constructor() {
    super('No Anthropic API key was given to the metered Claude client.')
    this.name = 'MissingApiKeyError'
  }
}

export class SpendCapExceededError extends Error {
  constructor(
    readonly spentMicros: number,
    readonly capMicros: number,
  ) {
    super("This month's AI spend cap is reached. It resets on the 1st (UTC).")
    this.name = 'SpendCapExceededError'
  }
}

/** Where the client reports refusals and settled calls. */
export interface SpendLogger {
  info(message: string, context: Record<string, unknown>): void
  warn(message: string, context: Record<string, unknown>): void
}

const SILENT_LOGGER: SpendLogger = {
  info: () => undefined,
  warn: () => undefined,
}

/**
 * The request body, minus what the metered client sets itself and what its
 * price list cannot cost. Tools are left out because server tools (web search,
 * code execution) bill per use on top of tokens; `context_management` and
 * containers bring their own charges too. A feature that needs one of these
 * extends the pricing first.
 */
export type MeteredMessageParams = Omit<
  MessageCreateParams,
  | 'model'
  | 'stream'
  | 'betas'
  | 'fallbacks'
  | 'tools'
  | 'tool_choice'
  | 'mcp_servers'
  | 'container'
  | 'context_management'
>

/** A request the meter cannot price, refused before anything is reserved. */
export class UnmeterableRequestError extends Error {
  constructor(what: string) {
    super(
      `The metered Claude client cannot price ${what}, so it does not send it.`,
    )
    this.name = 'UnmeterableRequestError'
  }
}

/** Keys the type above removes, checked again for callers that cast past it. */
const UNMETERED_KEYS = [
  'tools',
  'tool_choice',
  'mcp_servers',
  'container',
  'context_management',
] as const

export type MeteredResult = {
  message: BetaMessage
  costMicros: number
}

export interface MeteredClaude {
  readonly model: string
  createMessage(args: {
    feature: string
    userId: string | number | null
    params: MeteredMessageParams
    /**
     * A hard ceiling on the call, for a caller that cannot wait long (a
     * request handler, say). It turns off the SDK's retries, so the ceiling is the
     * whole wait and not one attempt of three. Left out, the SDK's own
     * timeout and retries apply.
     */
    timeoutMs?: number
  }): Promise<MeteredResult>
  /** What is left of this month's allowance, in micro-dollars. */
  remainingMicros(): Promise<number>
}

export type MeteredClaudeOptions = {
  apiKey: string | undefined
  ledger: UsageLedger
  /**
   * The month's cap in micro-dollars. A function is called on every call, so a
   * cap the caller stores elsewhere (a settings row, a KV value) applies to the
   * next call without rebuilding the client.
   */
  capMicros: number | (() => number | Promise<number>)
  model?: string
  /** Defaults to no logging. */
  logger?: SpendLogger
  /** For tests. Without it the client builds its own from `apiKey`. */
  client?: Pick<Anthropic, 'beta'>
  now?: () => Date
}

/**
 * The input estimate, with images counted and their bytes kept out of the
 * character count. Refuses what it cannot bound: a document block (a PDF by
 * URL or file id has no size here, and is billed per page) and a one-hour
 * cache write (billed at twice the input rate, not the 1.25 the price list
 * uses).
 */
function estimateRequestTokens(params: MeteredMessageParams): number {
  for (const key of UNMETERED_KEYS) {
    if ((params as Record<string, unknown>)[key] != null) {
      throw new UnmeterableRequestError(`\`${key}\``)
    }
  }
  let imageCount = 0
  const text = JSON.stringify(
    {
      system: params.system,
      messages: params.messages,
      output_config: params.output_config,
    },
    (_key, value: unknown) => {
      if (!value || typeof value !== 'object') return value
      const node = value as { type?: unknown; ttl?: unknown }
      if (node.type === 'document') {
        throw new UnmeterableRequestError('document blocks')
      }
      if (node.type === 'ephemeral' && node.ttl === '1h') {
        throw new UnmeterableRequestError('one-hour cache writes')
      }
      if (node.type === 'image') {
        imageCount += 1
        return undefined
      }
      return value
    },
  )
  return estimateInputTokens({ text, imageCount })
}

/**
 * The response's usage split by the model that produced it.
 *
 * With fallback, one response can carry tokens from two models at two prices,
 * and `usage.iterations` lists each. Without iterations the whole response is
 * the model that answered.
 */
export function usageByModel(message: BetaMessage): TokenUsage[] {
  const iterations = message.usage.iterations
  if (iterations && iterations.length > 0) {
    return iterations.map((entry) => ({
      model: 'model' in entry ? entry.model : message.model,
      inputTokens: entry.input_tokens ?? 0,
      outputTokens: entry.output_tokens ?? 0,
      cacheReadInputTokens: entry.cache_read_input_tokens,
      cacheCreationInputTokens: entry.cache_creation_input_tokens,
    }))
  }
  return [
    {
      model: message.model,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadInputTokens: message.usage.cache_read_input_tokens,
      cacheCreationInputTokens: message.usage.cache_creation_input_tokens,
    },
  ]
}

export function createMeteredClaude(
  options: MeteredClaudeOptions,
): MeteredClaude {
  const apiKey = options.apiKey?.trim()
  if (!apiKey && !options.client) throw new MissingApiKeyError()

  const { ledger, capMicros: capOption } = options
  const readCap = async (): Promise<number> =>
    typeof capOption === 'function' ? capOption() : capOption
  const log = options.logger ?? SILENT_LOGGER
  const model = options.model ?? DEFAULT_MODEL
  const now = options.now ?? (() => new Date())
  // Retries are the SDK's: 429, 5xx and connection errors, twice. Each retry
  // is unbilled unless it returns, so the one reservation covers them.
  const client = options.client ?? new Anthropic({ apiKey })

  return {
    model,

    async remainingMicros() {
      const [spent, capMicros] = await Promise.all([
        ledger.spentMicros(monthKey(now())),
        readCap(),
      ])
      return Math.max(0, capMicros - spent)
    },

    async createMessage({ feature, userId, params, timeoutMs }) {
      const month = monthKey(now())
      const capMicros = await readCap()
      const reserveMicros = worstCaseMicros({
        models: [model, FALLBACK_MODEL],
        inputTokens: estimateRequestTokens(params),
        maxOutputTokens: params.max_tokens,
      })

      const reservationId = await ledger.reserve({
        month,
        feature,
        userId: userId == null ? null : String(userId),
        model,
        reserveMicros,
        capMicros,
      })
      if (reservationId == null) {
        const spent = await ledger.spentMicros(month)
        log.warn('ai call refused at the monthly cap', {
          feature,
          spentMicros: spent,
          reserveMicros,
          capMicros,
        })
        throw new SpendCapExceededError(spent, capMicros)
      }

      let message: BetaMessage
      try {
        const body = {
          ...params,
          model,
          betas: [FALLBACK_BETA],
          fallbacks: [{ model: FALLBACK_MODEL }],
        }
        const stream =
          timeoutMs === undefined
            ? client.beta.messages.stream(body)
            : client.beta.messages.stream(body, {
                timeout: timeoutMs,
                maxRetries: 0,
              })
        message = await stream.finalMessage()
      } catch (error) {
        // An API error response is not billed. Anything else (a stream cut off
        // part way) may have been, so it keeps the worst case.
        const billed = !(error instanceof Anthropic.APIError && error.status)
        await ledger.settle(reservationId, {
          model,
          costMicros: billed ? reserveMicros : 0,
          inputTokens: 0,
          outputTokens: 0,
        })
        throw error
      }

      const usage = usageByModel(message)
      const cost = usage.reduce((sum, part) => sum + costMicros(part), 0)
      await ledger.settle(reservationId, {
        model: message.model,
        costMicros: cost,
        inputTokens: usage.reduce((sum, part) => sum + part.inputTokens, 0),
        outputTokens: usage.reduce((sum, part) => sum + part.outputTokens, 0),
      })
      log.info('ai call settled', {
        feature,
        model: message.model,
        stopReason: message.stop_reason,
        costMicros: cost,
        reserveMicros,
      })

      return { message, costMicros: cost }
    },
  }
}
