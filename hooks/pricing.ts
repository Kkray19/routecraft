// The one place model prices live. USD per million tokens, copied from the
// published pricing page on the date below. Prices change: re-check the page
// and update PRICES_CHECKED when editing. A model with no row here is never
// priced; callers fall back to the fixed context threshold instead of guessing.

import type { Family } from './config'
import { familyOf } from './config'

export const PRICES_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing'
export const PRICES_CHECKED = '2026-12-16'

export type Rate = {
  input: number
  /** Cache write, 5-minute TTL (1.25x input). */
  write5m: number
  /** Cache write, 1-hour TTL (2x input). */
  write1h: number
  /** Cache hit / refresh. Not a flat multiple: 0.05x on Opus and Sonnet 5.5, 0.025x on Fable 5.2, 0.1x on Haiku 5.5. */
  read: number
  output: number
}

export type PriceRow = {
  family: Family
  /** `major-minor` as in the model id (`claude-opus-5-5`). */
  version: string
  /** Ascending by `upTo`, the prompt length (every input token, cache reads and writes included) a tier covers. The last is Infinity. */
  tiers: readonly { upTo: number; rate: Rate }[]
}

const flat = (rate: Rate): PriceRow['tiers'] => [{ upTo: Infinity, rate }]

export const PRICES: readonly PriceRow[] = [
  { family: 'opus', version: '5-5', tiers: flat({ input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 }) },
  { family: 'sonnet', version: '5-5', tiers: flat({ input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 }) },
  {
    family: 'haiku',
    version: '5-5',
    // Haiku 5.5 is priced higher for prompts over 100,000 tokens.
    tiers: [
      { upTo: 100_000, rate: { input: 0.1, write5m: 0.125, write1h: 0.2, read: 0.01, output: 0.5 } },
      { upTo: Infinity, rate: { input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 } },
    ],
  },
  { family: 'fable', version: '5-2', tiers: flat({ input: 8, write5m: 10, write1h: 16, read: 0.2, output: 40 }) },
]

/**
 * The price row for an alias (`sonnet` means the current row) or a full id
 * (`claude-haiku-5-5`). An id naming a version with no row (`claude-haiku-4-5-…`)
 * has no price: undefined, never the nearest row.
 */
export function priceFor(model: string | null | undefined): PriceRow | undefined {
  const family = familyOf(model)
  if (!family || !model) return undefined
  const rows = PRICES.filter(r => r.family === family)
  const v = /(?:haiku|sonnet|opus|fable)[-_.](\d+)[-_.](\d+)/i.exec(model)
  if (!v) return rows[0]
  return rows.find(r => r.version === `${v[1]}-${v[2]}`)
}

export function rateAt(row: PriceRow, promptTokens: number): Rate {
  return (row.tiers.find(t => promptTokens <= t.upTo) ?? row.tiers[row.tiers.length - 1]!).rate
}
