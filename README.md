# claude-spend-cap

A hard monthly dollar cap on Claude API calls, enforced in SQLite or Cloudflare D1.

I run several sites on one Anthropic API key. Each site gets its own monthly AI budget. No site can spend past it, even when ten requests arrive at once. I took this code out of a private codebase, where it runs in production on Cloudflare Workers.

## The problem

Anthropic sets spend limits per workspace, and a workspace has its own keys. Fifty sites would mean fifty workspaces and fifty keys to rotate. I wanted one key and one bill. I also wanted each site's limit to live next to that site's data.

The obvious way to build that is wrong. Say you read the month's total, compare it with the cap, make the call, then add the cost. Two requests that arrive together both read the same total. Both see room, and both spend it. With enough parallel requests, the cap stops meaning anything.

I tried it. A check-then-record ledger lets all 12 calls in `tests/parallel-calls.spec.ts` through a cap sized for 5.

## The three steps

Every call goes through the same three steps.

1. **Reserve.** Before the call, write a row that holds the worst-case cost. That cost assumes every model in the fallback chain runs in full. Each gets every allowed output token, plus one input token per byte at the cache-write rate. The fallback model also reads the partial answer of the refused attempt as input. The `INSERT` has a `WHERE` clause that refuses the row when the month would pass the cap. SQLite and D1 run one write at a time per database. Two reservations cannot both pass the check against the same total.
2. **Call.** Send the request only when the reservation exists.
3. **Settle.** Update the row to the real cost, from the token counts in the response. The real cost is nearly always far below the reservation. `max_tokens` is a ceiling, not a forecast.

This is the reservation:

```sql
INSERT INTO ai_usage
  (month, feature, user_id, model, state, reserved_micros, cost_micros, input_tokens, output_tokens)
SELECT ?, ?, ?, ?, 'reserved', ?, 0, 0, 0
WHERE (SELECT COALESCE(SUM(CASE WHEN state = 'reserved' THEN reserved_micros ELSE cost_micros END), 0)
       FROM ai_usage WHERE month = ?) + ? <= ?
RETURNING id
```

When no row comes back, the client throws `SpendCapExceededError` and sends nothing.

Costs are integer micro-dollars. A price in dollars per million tokens is the same number in micro-dollars per token. The sums stay exact, and the cap check is an integer compare. Months are calendar months in UTC.

## When things fail

Every failure counts too much, never too little.

| What happens | What the month is charged | Why |
|---|---|---|
| The call returns | The real cost, from the response's token counts | Normal path |
| The model refuses part way and the fallback model answers | The real cost of both attempts | The reservation covers both attempts in full |
| The API returns an error (after the SDK's own retries) | $0 | Anthropic does not bill an error response |
| The stream is cut part way, or the network drops | The worst case | Some tokens may have been billed |
| Something kills the process or Worker mid-call | The worst case, for the rest of the month | No code is left to settle the row |
| A model not in the price list answers | The most expensive price in the list | An unknown model must not slip under the cap |
| The request has tools, a document or a one-hour cache write | Nothing. The client refuses it. | The price list cannot bound these. `UnmeterableRequestError` comes before the reservation. |
| The month would pass the cap | Nothing. The client refuses it. | `SpendCapExceededError` comes before the API call. |

Server-side fallback is on. If the model refuses a request, the API runs it again on `FALLBACK_MODEL`. A refusal part way through an answer bills both attempts, and the fallback model reads the partial answer as input. The reservation adds both worst cases, with `max_tokens` of extra input for the fallback. The client prices each attempt from `usage.iterations`.

## Usage

```ts
import {
  createD1UsageLedger,
  createMeteredClaude,
  SpendCapExceededError,
  usdToMicros,
} from 'claude-spend-cap'

const claude = createMeteredClaude({
  apiKey: env.ANTHROPIC_API_KEY,
  ledger: createD1UsageLedger(env.DB),
  capMicros: usdToMicros(2),
})

try {
  const { message, costMicros } = await claude.createMessage({
    feature: 'summary',
    userId: 42,
    params: {
      max_tokens: 500,
      messages: [{ role: 'user', content: 'Summarise this page.' }],
    },
  })
} catch (error) {
  if (!(error instanceof SpendCapExceededError)) throw error
  // Tell the user that this month's budget is spent.
}
```

Options:

- `capMicros` is a number or a function. The client calls the function on every request. A cap you keep elsewhere (a settings row, a KV value) applies to the next call.
- `logger` takes any object with `info` and `warn`, such as `console`. The default logs nothing.
- `model` defaults to `claude-opus-5-5`.
- `timeoutMs` on `createMessage` sets a hard ceiling for one call. It also turns off the SDK's retries, so the ceiling is the whole wait.

Set `max_tokens` to what the feature needs, not to the model's maximum. The client sizes the reservation from it. A high value refuses calls near the end of the month that would have fit. The reservation is large on purpose. A call with `max_tokens: 4000` reserves about $0.21 and usually settles at a few cents.

`readMonthSummary(db, month)` returns the month's spend, call count and token totals for a usage page. The ledger never stores a prompt or a response.

The ledger needs only `prepare`, `bind`, `all` and `run`. A D1 binding fits as it is. For Node, wrap better-sqlite3 the way `tests/test-database.ts` does.

The price list in `src/pricing.ts` holds the prices published on 2026-09-25. Check them against Anthropic's pricing page before you rely on them.

The package is not on npm. Copy `src/` into your project, or install from this repo.

## The example Worker

`examples/worker/` is a small Cloudflare Worker with two routes. `POST /ask` sends the request body to Claude under a $2 monthly cap. It returns 429 when the month is spent. `GET /usage` returns the month's spend.

```sh
cd examples/worker
npx wrangler d1 create claude-spend-cap-example   # put the id in wrangler.toml
npx wrangler d1 execute claude-spend-cap-example --remote --file schema.sql
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler deploy
```

The ledger keys rows by month only. Give each site its own D1 database, and each site gets its own cap.

## Other options

| Option | Notes |
|---|---|
| [Cloudflare AI Gateway spend limits](https://developers.cloudflare.com/ai-gateway/features/spend-limits) (June 2026) | Dollar budgets per gateway, split by metadata such as a user ID. Returns 429 or switches to a fallback model. At most 20 rules. Cost tracking is best effort. |
| [Anthropic workspace limits](https://support.claude.com/en/articles/9796807-creating-and-managing-workspaces) | A monthly limit per workspace, with one key per workspace. API control of the limits is in early access. |
| [LiteLLM](https://docs.litellm.ai/docs/proxy/budgets.md), [Portkey](https://portkey.ai/docs/product/ai-gateway/virtual-keys/budget-limits) | Proxy servers with budgets per key or per customer. You run or pay for another service in the request path. |
| npm: `llm-spend-guard` 2.0.6, `llm-hard-cap` 0.2.1, `cost-limiter` 0.2.0 | Caps per user or scope, kept in memory or Redis. All three packages are under a year old. I read their code. Each one checks the total before the call and records the cost after it. Nothing holds the cost while the call runs, so parallel calls that each fit can all pass. |

Pick a gateway when you want limits without code in your app. Pick this when each tenant's budget lives in your own database and must hold under parallel calls.

## Development

```sh
npm install
npm run typecheck
npm test
```

The tests run the ledger's real SQL against SQLite through better-sqlite3. They use the same table as `examples/worker/schema.sql`. A fake Anthropic client stands in at the SDK boundary.

## Licence

MIT
