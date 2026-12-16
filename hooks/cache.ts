// Prompt-cache state per model and the single-turn cost check built on it.
// Pure: nothing here reads a clock, a session or a store.
//
// Assumptions, all stated rather than hidden:
//  - A model's cache is its own: a model that has not served this conversation
//    inside the TTL holds a cold prefix (the pricing page does not say whether
//    caches are shared across models, so none is assumed).
//  - Each request refreshes the TTL, so "last served" is the last request.
//  - The estimate covers one turn only. A switch that would pay off over a
//    long task is not credited.
//  - Output per step and steps per turn come from this session's recent turns,
//    else from DEFAULT_SHAPE (an assumption, labeled as one).

import type { Family } from './config'
import { familyOf } from './config'
import { priceFor, rateAt } from './pricing'

export type CacheTtl = '5m' | '1h'
export const TTL_MS: Record<CacheTtl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }

export type CacheEntry = {
  /** When this model last answered a main-loop request in this conversation. */
  at: number
  /** The prompt it held then: input + cache reads + cache writes of that request. */
  tokens: number
  /** The id that answered, so a later check prices that version rather than the family's current row. */
  model?: string
}
export type CacheMap = Partial<Record<Family, CacheEntry>>

export type TurnShape = {
  /** Requests per turn. */
  steps: number
  /** Output tokens per request. */
  outputPerStep: number
  /** False when these are the defaults, not measured. */
  observed: boolean
}
export const DEFAULT_SHAPE: TurnShape = { steps: 3, outputPerStep: 600, observed: false }

/** Record that `model` just answered a request holding `tokens` of prompt. */
export function recordServed(map: CacheMap | undefined, model: string, tokens: number, now: number): CacheMap | undefined {
  const f = familyOf(model)
  if (!f || !(tokens > 0)) return map
  return { ...map, [f]: { at: now, tokens, model } }
}

/** The model that served most recently inside the TTL: what the conversation is warm on. */
export function newestServed(map: CacheMap | undefined, now: number, ttl: CacheTtl): string | undefined {
  let best: { f: string; e: CacheEntry } | undefined
  for (const [f, e] of Object.entries(map ?? {})) {
    if (e && isWarm(e, now, ttl) && (!best || e.at > best.e.at)) best = { f, e }
  }
  return best ? (best.e.model ?? best.f) : undefined
}

export function isWarm(entry: CacheEntry | undefined, now: number, ttl: CacheTtl): boolean {
  return !!entry && now - entry.at >= 0 && now - entry.at <= TTL_MS[ttl]
}

export type TurnCost = {
  model: string
  /** `assumed`: no record of this model serving, so the current model is taken as warm. */
  prefix: 'warm' | 'cold' | 'assumed-warm'
  cacheUsd: number
  outputUsd: number
  totalUsd: number
}

/** `warmTokens`: how much of the prefix a warm model really holds (all of it when unknown). */
function costOf(model: string, prefix: TurnCost['prefix'], warmTokens: number, a: { prefixTokens: number; promptTokens: number; ttl: CacheTtl; shape: TurnShape }): TurnCost | undefined {
  const row = priceFor(model)
  if (!row) return undefined
  const rate = rateAt(row, a.prefixTokens + a.promptTokens)
  const write = a.ttl === '1h' ? rate.write1h : rate.write5m
  const M = 1_000_000
  // First request: the prefix is read when warm, written when cold. The new prompt is always written.
  // A warm model reads only what it holds; whatever the conversation has grown by since is written.
  const held = prefix === 'cold' ? 0 : Math.min(warmTokens, a.prefixTokens)
  const first = held * rate.read + (a.prefixTokens - held) * write + a.promptTokens * write
  // Later requests in the turn read the whole prefix + prompt back.
  const later = Math.max(0, a.shape.steps - 1) * (a.prefixTokens + a.promptTokens) * rate.read
  const cacheUsd = (first + later) / M
  const outputUsd = (a.shape.steps * a.shape.outputPerStep * rate.output) / M
  return { model, prefix, cacheUsd, outputUsd, totalUsd: cacheUsd + outputUsd }
}

export type CacheVerdict = {
  /** True when switching would not be cheaper, so the current model stays. */
  keepCurrent: boolean
  current: TurnCost
  candidate: TurnCost
  prefixTokens: number
  shape: TurnShape
}

/**
 * Would moving from `current` to a cheaper `candidate` cost less this turn,
 * counting the candidate's cold prefix? Undefined when either model has no
 * price row: the caller then falls back to the fixed context threshold.
 */
export function cacheCheck(a: {
  current: string
  candidate: string
  now: number
  ttl: CacheTtl
  cache: CacheMap | undefined
  /** The conversation's current size, in tokens. */
  prefixTokens: number
  /** The new prompt, in tokens. */
  promptTokens: number
  shape: TurnShape | undefined
}): CacheVerdict | undefined {
  const shape = a.shape ?? DEFAULT_SHAPE
  const cur = a.cache?.[familyOf(a.current)!]
  const cand = a.cache?.[familyOf(a.candidate)!]
  const curState: TurnCost['prefix'] = !cur ? 'assumed-warm' : isWarm(cur, a.now, a.ttl) ? 'warm' : 'cold'
  const candState: TurnCost['prefix'] = isWarm(cand, a.now, a.ttl) ? 'warm' : 'cold'
  const common = { prefixTokens: a.prefixTokens, promptTokens: a.promptTokens, ttl: a.ttl, shape }
  const current = costOf(a.current, curState, cur ? cur.tokens : a.prefixTokens, common)
  const candidate = costOf(a.candidate, candState, cand ? cand.tokens : 0, common)
  if (!current || !candidate) return undefined
  return { keepCurrent: candidate.totalUsd >= current.totalUsd, current, candidate, prefixTokens: a.prefixTokens, shape }
}

/**
 * Requests per turn and output per request, measured from this session:
 * steps from the last 10 finished turns, output from every request seen.
 * Either missing falls back to its default, and `observed` stays false unless both were measured.
 */
export function turnShapeOf(
  usage: { byModel: Record<string, { output: number; requests: number }> } | null | undefined,
  recent: readonly { steps: number }[] | null | undefined,
): TurnShape {
  const turns = (recent ?? []).filter(r => r.steps > 0).slice(0, 10)
  const steps = turns.length >= 3 ? turns.reduce((a, r) => a + r.steps, 0) / turns.length : undefined
  const all = Object.values(usage?.byModel ?? {})
  const reqs = all.reduce((a, m) => a + m.requests, 0)
  const outputPerStep = reqs >= 3 ? all.reduce((a, m) => a + m.output, 0) / reqs : undefined
  return { steps: steps ?? DEFAULT_SHAPE.steps, outputPerStep: outputPerStep ?? DEFAULT_SHAPE.outputPerStep, observed: steps !== undefined && outputPerStep !== undefined }
}

export function fmtUsd(v: number): string {
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`
}

const cap = (m: string) => (familyOf(m) ?? m).replace(/^./, c => c.toUpperCase())

/** One line saying what the check found, for the route explanation. */
export function verdictLine(v: CacheVerdict): string {
  const k = v.prefixTokens < 1000 ? `${Math.round(v.prefixTokens)}` : `${(v.prefixTokens / 1000).toFixed(v.prefixTokens < 10_000 ? 1 : 0)}k`
  const cur = `${cap(v.current.model)} ${fmtUsd(v.current.totalUsd)}`
  const cand = `${cap(v.candidate.model)} ${fmtUsd(v.candidate.totalUsd)}`
  const warmth = v.current.prefix === 'cold' ? `${cap(v.current.model)}'s cache expired` : v.current.prefix === 'assumed-warm' ? `no cache record yet, ${cap(v.current.model)} assumed warm` : 'warm cache'
  const basis = v.shape.observed ? `${v.shape.steps.toFixed(1)} requests and ${Math.round(v.shape.outputPerStep)} output tokens per request, from this session` : `assumed ${v.shape.steps} requests and ${v.shape.outputPerStep} output tokens per request`
  const est = `estimated this turn: ${cur} vs ${cand} (${k}-token prefix; ${basis})`
  return v.keepCurrent
    ? `Stayed on ${cap(v.current.model)}: ${warmth}, switching to ${cap(v.candidate.model)} would not be cheaper — ${est}.`
    : `Switching to ${cap(v.candidate.model)} is cheaper${v.candidate.prefix === 'cold' ? ' even after its cold-cache write' : ''} — ${est}.`
}
