// Usage accounting from what the API reported. Per-request figures are summed
// once; a turn's aggregate is only a fallback when no request was seen, so a
// turn is never counted twice. No prices, quotas or savings are inferred.

import type { RoutecraftStepUsage, RoutecraftUsageView } from '../types'

export type ApiUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  model?: string
}

export const ZERO: RoutecraftStepUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

export function fromApi(u: ApiUsage | null | undefined): RoutecraftStepUsage {
  if (!u) return { ...ZERO }
  return { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) }
}

export function add(a: RoutecraftStepUsage, b: RoutecraftStepUsage): RoutecraftStepUsage {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite }
}

export function total(u: RoutecraftStepUsage): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite
}

/** The turn's usage: the per-request sum when any request was seen, else the turn's own aggregate. */
export function turnUsage(stepSum: RoutecraftStepUsage, steps: number, aggregate: ApiUsage | undefined): { usage: RoutecraftStepUsage; source: 'steps' | 'turn' | 'none' } {
  if (steps > 0) return { usage: stepSum, source: 'steps' }
  if (aggregate) return { usage: fromApi(aggregate), source: 'turn' }
  return { usage: { ...ZERO }, source: 'none' }
}

export function addByModel(view: RoutecraftUsageView | null, model: string, u: RoutecraftStepUsage, now: number): RoutecraftUsageView {
  const base: RoutecraftUsageView = view ?? { rateLimits: [], byModel: {}, measuredAt: now }
  const prev = base.byModel[model] ?? { ...ZERO, requests: 0 }
  const next = { ...add(prev, u), requests: prev.requests + 1 }
  const byModel = { ...base.byModel, [model]: next }
  // Bounded: keep the 8 models with the most requests.
  const keys = Object.keys(byModel).sort((a, b) => (byModel[b]?.requests ?? 0) - (byModel[a]?.requests ?? 0)).slice(0, 8)
  return { ...base, byModel: Object.fromEntries(keys.map(k => [k, byModel[k]!])) }
}

export function fmtTokens(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(v)
}

export function fmtUsage(u: RoutecraftStepUsage): string {
  return `in ${fmtTokens(u.input)} · out ${fmtTokens(u.output)} · cache r ${fmtTokens(u.cacheRead)} / w ${fmtTokens(u.cacheWrite)}`
}
