// RouteCraft's type contract: the shapes its pure modules share and the
// session values it keeps in $.state (declared under PluginState).

export type RoutecraftMode = 'balanced' | 'economy' | 'quality' | 'off'
export type RoutecraftRole = 'light' | 'engineering' | 'deep'
export type RoutecraftCategory = 'routine' | 'engineering' | 'deep' | 'continuation' | 'uncertain'
export type RoutecraftAction = 'route' | 'preserve' | 'passthrough'
/** How far a route got: computed, sent, or confirmed by the responding model. */
export type RoutecraftRouteStatus = 'proposed' | 'applied' | 'observed' | 'fallback' | 'failed'

export type RoutecraftLock = {
  /** `user` = the person's /model choice; `route` = /route model <x>. */
  source: 'user' | 'route'
  model: string
  since: number
}

export type RoutecraftModelStatus = {
  role: RoutecraftRole
  alias: string
  /** What managed/merged settings allow: allowlist absent = unrestricted. */
  policy: 'unrestricted' | 'allowed' | 'blocked'
  /** Result of an explicit /route refresh --probe; `unprobed` otherwise. */
  probe: 'unprobed' | 'ok' | 'unavailable' | 'auth' | 'rate-limited' | 'billing' | 'error'
  /** A model id that actually answered a routed request this session. */
  observedId?: string
  /** A routed request on this alias failed before streaming this session. */
  failedInSession?: boolean
  /** The full id turn.step sends for this alias (the engine does not resolve aliases there). */
  resolvedId?: string
  resolvedBy?: string
}

export type RoutecraftStepUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type RoutecraftSkillPick = {
  name: string
  intent: string
  why: string
  /** Platform/task-required skills sit outside the recommendation cap. */
  required?: boolean
}

export type RoutecraftActive = {
  turnId: string | null
  category: RoutecraftCategory
  /** The task category the route belongs to (a continuation keeps it). */
  taskCategory: RoutecraftCategory
  role: RoutecraftRole | null
  /** Alias or id chosen; null = leave the engine's model untouched. */
  model: string | null
  /** The full id actually sent for `model`, and how it was resolved. */
  sendModel?: string
  resolvedBy?: string
  action: RoutecraftAction
  status: RoutecraftRouteStatus
  confidence: number
  reasons: string[]
  explain: string[]
  skills: RoutecraftSkillPick[]
  skillsInvoked: string[]
  /** The model the engine would have sent (first step of the turn). */
  originalModel?: string
  /** The model id the API reported answering. */
  observedModel?: string
  orchestrated: boolean
  startedAt: number
  steps: number
  usage: RoutecraftStepUsage
}

export type RoutecraftHelper = {
  agentId: string
  type: string
  role: string
  description: string
  model: string
  origin: 'orchestrated' | 'claude'
  status: 'running' | 'done' | 'partial' | 'blocked' | 'failed' | 'canceled' | 'unknown'
  startedAt: number
  endedAt?: number
  owns: string[]
  result?: { status: string; changedFiles: string[]; checks: string[]; unresolved: string[] }
}

export type RoutecraftRecord = {
  at: number
  turn: string
  category: RoutecraftCategory
  role: RoutecraftRole | null
  requested: string | null
  observed: string | null
  action: RoutecraftAction
  status: RoutecraftRouteStatus
  reasons: string[]
  confidence: number
  durationMs: number
  steps: number
  usage: RoutecraftStepUsage
  skills: string[]
  helpers: number
  orchestrated: boolean
}

export type RoutecraftSkillEntry = {
  name: string
  description: string
  source: string
  plugin?: string
}

export type RoutecraftRegistry = {
  scannedAt: number
  enabled: RoutecraftSkillEntry[]
  disabledPlugins: string[]
}

export type RoutecraftUsageView = {
  contextPercent?: number
  contextTokens?: number
  contextWindow?: number
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]
  costLedgerUsd?: number
  byModel: Record<string, RoutecraftStepUsage & { requests: number }>
  measuredAt: number
}

export type RoutecraftPendingRun = { text: string; plan: string[]; createdAt: number }

declare module 'claude-code' {
  interface PluginState {
    routecraft: {
      mode: RoutecraftMode
      active: RoutecraftActive | null
      pending: RoutecraftActive | null
      lock: RoutecraftLock | null
      baselineModel: string | null
      models: RoutecraftModelStatus[]
      helpers: RoutecraftHelper[]
      recent: RoutecraftRecord[]
      registry: RoutecraftRegistry | null
      usage: RoutecraftUsageView | null
      run: RoutecraftPendingRun | null
      notice: string | null
    }
  }
}
