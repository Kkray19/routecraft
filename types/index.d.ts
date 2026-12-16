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
  /** For a /route run: the plan's tasks and dependencies, and a short title for the live pane. */
  planNodes?: RoutecraftPlanNode[]
  title?: string
  startedAt: number
  steps: number
  usage: RoutecraftStepUsage
}

// ---- Progress dashboard -------------------------------------------------------------------

/** pending = planned, not started. blocked = stopped on something the agent reported. unknown = no end evidence and the runtime no longer lists it. */
export type RoutecraftTaskStatus = 'pending' | 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'canceled' | 'unknown'

/** Where the current status was learned, so a card can always say why it shows what it shows. */
export type RoutecraftEvidence =
  | 'plan'
  | 'spawn'
  | 'activity'
  | 'turn.complete'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'agent.list'
  | 'agent-report'
  | 'native-tasks'
  | 'reload'
  | 'not-listed'

/** What an agent's own final report said; `not-reported` = it ended without one. */
export type RoutecraftOutcome = 'done' | 'partial' | 'blocked' | 'failed' | 'not-reported'

export type RoutecraftMilestone = { name: string; doneAt?: number }

/** Measured work units: a known total whose completions were observed (not an estimate). */
export type RoutecraftUnits = { total: number; done: number; source: 'task-list' | 'native-tasks' | 'agent-report' }

export type RoutecraftTask = {
  /** The agent's id (a tracked agent) */
  id: string
  agentId: string
  /** The plan node this agent was assigned to, if the workflow had a plan. */
  nodeId?: string
  /** A few words from the Agent call; shown in the live pane only, never persisted. */
  name: string
  type: string
  role: string
  model: string
  origin: 'orchestrated' | 'claude'
  status: RoutecraftTaskStatus
  statusSince: number
  evidence: RoutecraftEvidence
  note?: string
  phase?: string
  startedAt: number
  endedAt?: number
  lastActivityAt?: number
  lastActivity?: string
  inFlight?: { tool: string; since: number }
  /** Total time spent waiting, so ETAs and comparable runs count active time only. */
  waitedMs: number
  waitingOn?: string
  blockedReason?: string
  attempt: number
  retries: string[]
  scopeChanges: string[]
  milestones: RoutecraftMilestone[]
  milestonesDeclared: boolean
  /** When the latest milestone was reached (or the task started): the start of the current phase. */
  milestoneSince: number
  milestoneDurations: { name: string; ms: number }[]
  units?: RoutecraftUnits
  nativeTasks?: Record<string, 'pending' | 'in_progress' | 'completed'>
  outcome?: RoutecraftOutcome
  result?: { status: string; changedFiles: string[]; checks: string[]; unresolved: string[] }
  turns: number
  seenTurns: string[]
  seenCalls: string[]
  /** Consecutive reconciliations in which the runtime's agent list did not include it. */
  misses: number
  resumed?: boolean
  reloaded?: boolean
  supersededBy?: string
  owns: string[]
  /** Plan node ids this card waits for; derived from the plan when drawn. */
  deps?: string[]
}

/** Kept as the name existing code and tests use for a tracked agent. */
export type RoutecraftHelper = RoutecraftTask

export type RoutecraftPlanNode = {
  id: string
  role: string
  focus: string
  /** Node ids that must finish before this one can start. */
  deps: string[]
  parallel: boolean
}

export type RoutecraftWorkflow = {
  id: string
  /** Live pane only; the stored snapshot omits it. */
  title: string
  category: RoutecraftCategory
  orchestrated: boolean
  startedAt: number
  endedAt?: number
  turnId: string | null
  /** The main session as a task, so it has the same activity, phase and work-unit tracking as a helper. */
  main: RoutecraftTask
  nodes: RoutecraftPlanNode[]
  scopeChanges: string[]
  /** Request-level retries (a routed model that returned nothing, one fallback). */
  retries: string[]
}

/** Durations of comparable completed runs, local to this machine, bounded. Keys are `role|family` and `role|family|milestone`. */
export type RoutecraftPerf = { v: 1; samples: Record<string, number[]> }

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
  /** Per model family: when it last answered a main-loop request and the prompt it held (cache.ts). */
  cache?: Partial<Record<'haiku' | 'sonnet' | 'opus' | 'fable', { at: number; tokens: number; model?: string }>>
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
      workflow: RoutecraftWorkflow | null
      /** Card ids the person expanded in the pane. */
      expanded: string[]
      perf: RoutecraftPerf
    }
  }
}
