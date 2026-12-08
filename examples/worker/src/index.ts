import {
  createD1UsageLedger,
  createMeteredClaude,
  microsToUsd,
  monthKey,
  readMonthSummary,
  SpendCapExceededError,
  usdToMicros,
  type UsageD1Database,
} from '../../../src/index'

type Env = {
  DB: UsageD1Database
  ANTHROPIC_API_KEY: string
  MONTHLY_CAP_USD: string
}

const MAX_OUTPUT_TOKENS = 500

async function ask(request: Request, env: Env): Promise<Response> {
  const prompt = await request.text()
  if (!prompt.trim()) {
    return Response.json(
      { error: { message: 'Send a prompt in the body.' } },
      { status: 400 },
    )
  }

  const claude = createMeteredClaude({
    apiKey: env.ANTHROPIC_API_KEY,
    ledger: createD1UsageLedger(env.DB),
    capMicros: usdToMicros(Number(env.MONTHLY_CAP_USD)),
    logger: console,
  })

  try {
    const { message, costMicros } = await claude.createMessage({
      feature: 'ask',
      userId: null,
      params: {
        max_tokens: MAX_OUTPUT_TOKENS,
        messages: [{ role: 'user', content: prompt }],
      },
    })
    const text = message.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('')
    return Response.json({ data: { text, costUsd: microsToUsd(costMicros) } })
  } catch (error) {
    if (!(error instanceof SpendCapExceededError)) throw error
    return Response.json(
      { error: { message: error.message, code: 'spend_cap' } },
      { status: 429 },
    )
  }
}

async function usage(env: Env): Promise<Response> {
  const summary = await readMonthSummary(env.DB, monthKey(new Date()))
  return Response.json({
    data: {
      ...summary,
      spentUsd: microsToUsd(summary.spentMicros),
      capUsd: Number(env.MONTHLY_CAP_USD),
    },
  })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (request.method === 'POST' && pathname === '/ask') {
      return ask(request, env)
    }
    if (request.method === 'GET' && pathname === '/usage') return usage(env)
    return Response.json({ error: { message: 'Not found' } }, { status: 404 })
  },
}
