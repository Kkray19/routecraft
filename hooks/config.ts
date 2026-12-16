import type { RoutecraftMode, RoutecraftRole } from '../types'
import type { CacheTtl } from './cache'

export type RouterConfig = {
  mode: RoutecraftMode
  /** Role -> model alias or full id. Resolved by the engine, never assumed available. */
  roles: Record<RoutecraftRole, string>
  /** Below this confidence Balanced keeps the current model rather than switch. */
  minConfidence: number
  /** Fallback only: past this many context tokens a downgrade is held back when a model has no price row to compare. */
  cacheStickyTokens: number
  /** How long a model's prompt cache stays warm after it last served: the 5-minute TTL (default) or the 1-hour one. Also picks the cache-write rate. */
  cacheTtl: CacheTtl
  /** A continuation older than this starts over as a new task. */
  continuationTtlMs: number
  maxSkills: number
  maxHelpers: number
  /** Helpers spawning helpers. Off by default; routecraft agents also lack the Agent tool. */
  allowNested: boolean
  /** Apply the helper cap to agents Claude starts on its own, not only RouteCraft's. */
  capAllAgents: boolean
  historyLimit: number
}

export const DEFAULT_CONFIG: RouterConfig = {
  mode: 'balanced',
  roles: { light: 'haiku', engineering: 'sonnet', deep: 'opus' },
  minConfidence: 0.55,
  cacheStickyTokens: 80_000,
  cacheTtl: '5m',
  continuationTtlMs: 2 * 60 * 60 * 1000,
  maxSkills: 3,
  maxHelpers: 2,
  allowNested: false,
  capAllAgents: false,
  historyLimit: 50,
}

export const MODES: readonly RoutecraftMode[] = ['balanced', 'economy', 'quality', 'off']

export const FAMILIES = ['haiku', 'sonnet', 'opus', 'fable'] as const
export type Family = (typeof FAMILIES)[number]

/** The model family an alias or id names (`claude-sonnet-5-5` -> sonnet), if any. */
export function familyOf(model: string | null | undefined): Family | undefined {
  if (!model) return undefined
  const lower = model.toLowerCase()
  return FAMILIES.find(f => lower.includes(f))
}

/** Rough capability order used only to describe up/downgrades, never to price anything. */
export function tierOf(model: string | null | undefined): number {
  const f = familyOf(model)
  return f === 'haiku' ? 1 : f === 'sonnet' ? 2 : f === 'opus' ? 3 : f === 'fable' ? 4 : 2
}

/** Merge a stored config over the defaults, dropping anything malformed. */
export function sanitizeConfig(raw: unknown): RouterConfig {
  const c: RouterConfig = { ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles } }
  if (!raw || typeof raw !== 'object') return c
  const r = raw as Record<string, unknown>
  if (typeof r.mode === 'string' && (MODES as readonly string[]).includes(r.mode)) c.mode = r.mode as RoutecraftMode
  if (r.roles && typeof r.roles === 'object') {
    for (const role of ['light', 'engineering', 'deep'] as const) {
      const v = (r.roles as Record<string, unknown>)[role]
      if (typeof v === 'string' && /^[A-Za-z0-9._\-[\]]{2,80}$/.test(v)) c.roles[role] = v
    }
  }
  const num = (k: keyof RouterConfig, lo: number, hi: number) => {
    const v = r[k]
    if (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) (c as Record<string, unknown>)[k] = v
  }
  num('minConfidence', 0, 1)
  num('cacheStickyTokens', 0, 10_000_000)
  num('maxSkills', 0, 6)
  num('maxHelpers', 0, 4)
  num('historyLimit', 5, 200)
  if (r.cacheTtl === '5m' || r.cacheTtl === '1h') c.cacheTtl = r.cacheTtl
  if (typeof r.allowNested === 'boolean') c.allowNested = r.allowNested
  if (typeof r.capAllAgents === 'boolean') c.capAllAgents = r.capAllAgents
  return c
}

/** True when `model` is already a full id rather than a family alias. */
export function isFullId(model: string): boolean {
  return /^claude-/.test(model) || /\d/.test(model)
}

/**
 * The id for a family alias by the session model's own naming
 * (`claude-opus-5-5` -> `claude-haiku-5-5`), a context-window suffix dropped.
 * A guess: callers label it unverified until a response confirms it.
 */
export function deriveId(alias: string, sessionModel: string): string | undefined {
  const fam = familyOf(alias)
  if (!fam || isFullId(alias) === true) return undefined
  const m = /^(.*?)(haiku|sonnet|opus|fable)(.*)$/i.exec(sessionModel)
  if (!m) return undefined
  if (m[2]!.toLowerCase() === fam) return sessionModel
  return `${m[1]}${fam}${(m[3] ?? '').replace(/\[[^\]]*\]$/, '')}`
}
