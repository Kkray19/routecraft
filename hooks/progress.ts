// Progress tracking: task and workflow state transitions, the two kinds of
// progress basis, remaining-time estimates and the longest dependency chain.
// Pure functions over plain data, so every rule is testable without a session.
//
// Rules this module keeps:
//  - A completion percentage comes only from counted items: measured work units
//    (a known total whose completions were observed) or declared milestones.
//    Never from elapsed time, token use, tool-call counts or an agent's own
//    percentage claim. With no countable basis the answer is "completion unknown".
//  - Missing activity alone never completes or fails a task.
//  - A remaining-time range comes only from comparable completed runs.

import type {
  RoutecraftCategory,
  RoutecraftEvidence,
  RoutecraftOutcome,
  RoutecraftPerf,
  RoutecraftPlanNode,
  RoutecraftTask,
  RoutecraftTaskStatus,
  RoutecraftWorkflow,
} from '../types'
import { familyOf } from './config'

export type Card = RoutecraftTask & { virtual?: true }

export const MAX_NOTES = 5
export const MAX_CALLS = 24
export const MAX_TURNS = 12
/** A freshly spawned agent is not expected in the runtime's list yet. */
export const LIST_GRACE_MS = 5_000
/** Consecutive reconciliations that must miss a task before "not listed" counts as evidence. */
export const STALE_LIST_MISSES = 2
/** ...and the task must also have been silent this long. */
export const UNKNOWN_QUIET_MS = 120_000
/** Comparable completed runs needed before any estimate is offered. */
export const MIN_SAMPLES = 3
export const MAX_SAMPLES_PER_KEY = 20
export const MAX_SAMPLE_KEYS = 60

export const ZERO_RESULT = { status: 'unknown', changedFiles: [] as string[], checks: [] as string[], unresolved: [] as string[] }

// ---------------------------------------------------------------- text hygiene

/** Agent-written text is data: strip control characters, collapse space, bound the length. */
export function clean(s: unknown, max = 60): string {
  if (typeof s !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function slug(s: string): string {
  return clean(s, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
}

function pushBounded<T>(list: readonly T[], item: T, max: number): T[] {
  return [...list, item].slice(-max)
}

// ------------------------------------------------------------ result parsing

export type HelperOutcome = NonNullable<RoutecraftTask['result']> | undefined

/** The structured line a RouteCraft helper ends with; any other agent simply has none. */
export function parseResult(answer: string): HelperOutcome {
  const idx = answer.lastIndexOf('ROUTECRAFT_RESULT')
  if (idx < 0) return undefined
  const rest = answer.slice(idx + 'ROUTECRAFT_RESULT'.length)
  const start = rest.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  for (let i = start; i < rest.length; i++) {
    if (rest[i] === '{') depth++
    else if (rest[i] === '}' && --depth === 0) {
      try {
        const v = JSON.parse(rest.slice(start, i + 1)) as Record<string, unknown>
        const list = (x: unknown) => (Array.isArray(x) ? x.map(y => (typeof y === 'string' ? y : JSON.stringify(y))).slice(0, 30) : [])
        return { status: String(v.status ?? 'unknown'), changedFiles: list(v.changed_files), checks: list(v.checks), unresolved: list(v.unresolved) }
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

// ------------------------------------------------------------------ predicates

export const isTerminalStatus = (s: RoutecraftTaskStatus) => s === 'completed' || s === 'failed' || s === 'canceled'

/** Alive: occupies a helper slot and can still change. */
export function isActive(t: Pick<RoutecraftTask, 'status' | 'endedAt'>): boolean {
  return t.endedAt === undefined && (t.status === 'running' || t.status === 'waiting' || t.status === 'blocked')
}

export function isEnded(t: Pick<RoutecraftTask, 'status' | 'endedAt'>): boolean {
  return t.endedAt !== undefined || isTerminalStatus(t.status)
}

/** Finished and the agent's work counts toward the plan. */
export function isSuccess(t: Pick<RoutecraftTask, 'status' | 'outcome'>): boolean {
  return t.status === 'completed' && (t.outcome === 'done' || t.outcome === 'not-reported' || t.outcome === undefined)
}

// -------------------------------------------------------------------- creation

export function newTask(init: {
  agentId: string
  name: string
  type: string
  role: string
  model: string
  origin: 'orchestrated' | 'claude'
  now: number
  nodeId?: string
  owns?: string[]
  evidence?: RoutecraftEvidence
  attempt?: number
}): RoutecraftTask {
  return {
    id: init.agentId,
    agentId: init.agentId,
    ...(init.nodeId ? { nodeId: init.nodeId } : {}),
    name: clean(init.name, 60) || init.type,
    type: init.type,
    role: init.role,
    model: init.model,
    origin: init.origin,
    status: 'running',
    statusSince: init.now,
    evidence: init.evidence ?? 'spawn',
    startedAt: init.now,
    waitedMs: 0,
    attempt: init.attempt ?? 1,
    retries: [],
    scopeChanges: [],
    milestones: [],
    milestonesDeclared: false,
    milestoneSince: init.now,
    milestoneDurations: [],
    turns: 0,
    seenTurns: [],
    seenCalls: [],
    misses: 0,
    owns: init.owns ?? [],
  }
}

// ------------------------------------------------------------- status changes

export function setStatus(t: RoutecraftTask, status: RoutecraftTaskStatus, evidence: RoutecraftEvidence, now: number, note?: string): RoutecraftTask {
  if (t.status === status && t.evidence === evidence && t.note === note) return t
  const changed = t.status !== status
  const waitedMs = t.status === 'waiting' && changed ? t.waitedMs + Math.max(0, now - t.statusSince) : t.waitedMs
  const out: RoutecraftTask = { ...t, status, evidence, waitedMs, statusSince: changed ? now : t.statusSince }
  if (note === undefined) delete out.note
  else out.note = note
  return out
}

/** An agent that was thought finished (or lost) produced new work: it is running again. */
function revive(t: RoutecraftTask, now: number): RoutecraftTask {
  if (!(isEnded(t) || t.status === 'unknown')) return t
  const out = setStatus({ ...t, resumed: true, misses: 0 }, 'running', 'activity', now, 'resumed: new activity observed')
  delete out.endedAt
  delete out.outcome
  delete out.result
  return out
}

// -------------------------------------------------------------------- activity

export function noteActivity(t: RoutecraftTask, now: number, what: string, opts: { starts?: boolean } = {}): RoutecraftTask {
  const base = opts.starts ? revive(t, now) : t
  return { ...base, lastActivityAt: now, lastActivity: clean(what, 40), ...(base.misses ? { misses: 0 } : {}) }
}

export function toolStarted(t: RoutecraftTask, tool: string, now: number): RoutecraftTask {
  const base = noteActivity(t, now, `tool ${tool}`, { starts: true })
  return { ...base, inFlight: { tool: clean(tool, 40), since: now } }
}

export function toolEnded(t: RoutecraftTask, tool: string, now: number): RoutecraftTask {
  const out = noteActivity(t, now, `tool ${tool} finished`)
  if (out.inFlight && out.inFlight.tool === clean(tool, 40)) delete out.inFlight
  return out
}

/** True the first time a call id is seen; false for a replayed or duplicate event. */
export function firstSight(t: RoutecraftTask, callId: string | undefined): { first: boolean; task: RoutecraftTask } {
  if (!callId) return { first: true, task: t }
  if (t.seenCalls.includes(callId)) return { first: false, task: t }
  return { first: true, task: { ...t, seenCalls: pushBounded(t.seenCalls, callId, MAX_CALLS) } }
}

// ------------------------------------------------------------ measured units

function withUnits(t: RoutecraftTask, total: number, done: number, source: NonNullable<RoutecraftTask['units']>['source']): RoutecraftTask {
  const prev = t.units
  let scopeChanges = t.scopeChanges
  // Growth or shrinkage after work has been completed is a scope change; refining the list before that is planning.
  if (prev && prev.total > 0 && prev.total !== total && prev.done > 0) {
    scopeChanges = pushBounded(scopeChanges, `work units ${prev.total} → ${total}`, MAX_NOTES)
  }
  return { ...t, units: { total, done: Math.min(done, total), source }, scopeChanges }
}

export type TodoItem = { content?: unknown; status?: unknown; activeForm?: unknown }

/** The native TodoWrite list: every call carries the whole list, so counts are re-measured each time. */
export function applyTodos(t: RoutecraftTask, todos: unknown, now: number): RoutecraftTask {
  if (!Array.isArray(todos)) return t
  const items = todos.slice(0, 200).filter((x): x is TodoItem => typeof x === 'object' && x !== null)
  if (items.length === 0) return noteActivity(t, now, 'task list cleared')
  const total = items.length
  const done = items.filter(i => i.status === 'completed').length
  const active = items.find(i => i.status === 'in_progress')
  let out = withUnits(t, total, done, 'task-list')
  const phase = clean(active?.activeForm ?? active?.content, 40)
  if (phase) out = { ...out, phase }
  return noteActivity(out, now, 'updated task list')
}

type NativeStatus = 'pending' | 'in_progress' | 'completed'
const nativeOf = (s: unknown): NativeStatus | 'deleted' | undefined =>
  s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'deleted' ? s : undefined

/** The native TaskCreate / TaskUpdate tools, tracked by task id. */
export function applyNativeTask(
  t: RoutecraftTask,
  tool: 'TaskCreate' | 'TaskUpdate',
  input: { taskId?: unknown; status?: unknown; activeForm?: unknown; subject?: unknown },
  createdId: string | undefined,
  now: number,
): RoutecraftTask {
  const map: Record<string, NativeStatus> = { ...(t.nativeTasks ?? {}) }
  let phase: string | undefined
  if (tool === 'TaskCreate') {
    if (!createdId) return noteActivity(t, now, 'created a task')
    map[createdId] = 'pending'
  } else {
    const id = typeof input.taskId === 'string' ? input.taskId : undefined
    const st = nativeOf(input.status)
    if (!id || !st) return noteActivity(t, now, 'updated a task')
    if (st === 'deleted') {
      // Removing a task changes the total; withUnits flags it as scope only once work has been completed.
      delete map[id]
    } else {
      // A task created before this mod saw it is counted from its first update.
      map[id] = st
      if (st === 'in_progress') phase = clean(input.activeForm ?? input.subject, 40) || undefined
    }
  }
  const ids = Object.keys(map)
  let out: RoutecraftTask = { ...t, nativeTasks: map }
  if (ids.length > 0) out = withUnits(out, ids.length, ids.filter(i => map[i] === 'completed').length, 'native-tasks')
  if (phase) out = { ...out, phase }
  return noteActivity(out, now, tool === 'TaskCreate' ? 'created a task' : 'updated a task')
}

// ------------------------------------------------------- agent progress reports

export type Report = {
  phase?: unknown
  milestones?: unknown
  done?: unknown
  units_total?: unknown
  units_done?: unknown
  waiting_on?: unknown
  blocked?: unknown
  retry?: unknown
  scope_change?: unknown
}

const asInt = (v: unknown, max = 10_000): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), max) : undefined

/** An agent's structured report. Facts only: it can set phase, milestones, units, waits, blocks, retries, scope. */
export function applyReport(t: RoutecraftTask, r: Report, now: number): { task: RoutecraftTask; ack: string } {
  const ack: string[] = []
  let out = noteActivity(t, now, 'progress report', { starts: true })

  const phase = clean(r.phase, 40)
  if (phase) {
    out = { ...out, phase }
    ack.push(`phase "${phase}"`)
  }

  if (Array.isArray(r.milestones)) {
    const names = [...new Set(r.milestones.map(m => clean(m, 40)).filter(Boolean))].slice(0, 8)
    if (names.length > 0) {
      const same = out.milestonesDeclared && out.milestones.length === names.length && out.milestones.every((m, i) => m.name === names[i])
      if (!same) {
        if (out.milestonesDeclared) out = { ...out, scopeChanges: pushBounded(out.scopeChanges, `milestones redeclared (${out.milestones.length} → ${names.length})`, MAX_NOTES) }
        const kept = new Map(out.milestones.map(m => [m.name, m]))
        out = { ...out, milestonesDeclared: true, milestones: names.map(n => kept.get(n) ?? { name: n }) }
        ack.push(`${names.length} milestones declared`)
      }
    }
  }

  const doneName = clean(r.done, 40)
  if (doneName) {
    const existing = out.milestones.find(m => m.name === doneName)
    if (existing?.doneAt !== undefined) {
      ack.push(`milestone "${doneName}" was already recorded`)
    } else if (!existing && out.milestonesDeclared) {
      // A name that matches nothing declared is a slip, not a change of scope: say so and record nothing.
      ack.push(`milestone "${doneName}" is not one you declared (${out.milestones.map(m => m.name).join(', ')}); use one of those names, or declare the milestones again if the plan changed`)
    } else {
      const ms = Math.max(0, now - out.milestoneSince)
      const milestones = existing
        ? out.milestones.map(m => (m.name === doneName ? { ...m, doneAt: now } : m))
        : [...out.milestones, { name: doneName, doneAt: now }].slice(0, 12)
      out = { ...out, milestones, milestoneSince: now, milestoneDurations: pushBounded(out.milestoneDurations, { name: doneName, ms }, 12) }
      ack.push(`milestone "${doneName}" done`)
    }
  }

  const total = asInt(r.units_total)
  const done = asInt(r.units_done)
  if (total !== undefined || done !== undefined) {
    const prevTotal = out.units?.total
    const useTotal = total ?? prevTotal
    if (useTotal === undefined) {
      ack.push('units_done ignored: units_total not declared')
    } else {
      let doneNow = done ?? out.units?.done ?? 0
      if (doneNow > useTotal) {
        ack.push(`units_done ${doneNow} exceeds units_total ${useTotal}; clamped`)
        doneNow = useTotal
      }
      if (out.units && doneNow < out.units.done) {
        out = { ...out, scopeChanges: pushBounded(out.scopeChanges, `units done decreased ${out.units.done} → ${doneNow}`, MAX_NOTES) }
      }
      out = withUnits(out, useTotal, doneNow, 'agent-report')
      ack.push(`units ${doneNow}/${useTotal}`)
    }
  }

  if (typeof r.waiting_on === 'string') {
    const why = clean(r.waiting_on, 80)
    if (why) {
      out = setStatus({ ...out, waitingOn: why }, 'waiting', 'agent-report', now, `waiting on ${why}`)
      ack.push(`waiting on "${why}"`)
    } else if (out.waitingOn !== undefined || out.status === 'waiting') {
      const { waitingOn: _w, ...rest } = out
      out = rest as RoutecraftTask
      if (out.status === 'waiting' && out.evidence === 'agent-report') out = setStatus(out, 'running', 'agent-report', now)
      ack.push('wait cleared')
    }
  }

  if (typeof r.blocked === 'string') {
    const why = clean(r.blocked, 80)
    if (why) {
      out = setStatus({ ...out, blockedReason: why }, 'blocked', 'agent-report', now, `blocked: ${why}`)
      ack.push(`blocked "${why}"`)
    } else if (out.blockedReason !== undefined) {
      const { blockedReason: _b, ...rest } = out
      out = rest as RoutecraftTask
      if (out.status === 'blocked' && out.evidence === 'agent-report') out = setStatus(out, 'running', 'agent-report', now)
      ack.push('block cleared')
    }
  }

  const retry = clean(r.retry, 80)
  if (retry) {
    out = { ...out, retries: pushBounded(out.retries, retry, MAX_NOTES) }
    ack.push('retry noted')
  }
  const scope = clean(r.scope_change, 80)
  if (scope) {
    out = { ...out, scopeChanges: pushBounded(out.scopeChanges, scope, MAX_NOTES) }
    ack.push('scope change noted')
  }
  return { task: out, ack: ack.length ? `recorded: ${ack.join('; ')}` : 'nothing to record (no recognized fields)' }
}

// ----------------------------------------------------------------- lifecycle

export type TurnEnd = { turnId?: string; reason?: string; isAborted: boolean; answer: string; model?: string }

/**
 * An agent's loop ended. The engine's own end evidence decides the state: aborted is
 * canceled, error is failed, and a turn that ended with an answer is completed. The
 * agent's own final report only refines the outcome, so an agent that gave none is
 * still completed (outcome "not-reported"), never "unknown".
 */
export function applyTurnEnd(t: RoutecraftTask, ev: TurnEnd, now: number, evidence: 'turn.complete' | 'SubagentStop'): RoutecraftTask {
  if (ev.turnId && t.seenTurns.includes(ev.turnId)) return t
  // The stop hook repeats what turn.complete already settled.
  if (evidence === 'SubagentStop' && isEnded(t) && t.evidence === 'turn.complete') return t
  const seenTurns = ev.turnId ? pushBounded(t.seenTurns, ev.turnId, MAX_TURNS) : t.seenTurns
  const result = parseResult(ev.answer)
  let status: RoutecraftTaskStatus
  let outcome: RoutecraftOutcome | undefined
  let note: string | undefined
  if (ev.isAborted || ev.reason === 'aborted') {
    status = 'canceled'
    note = 'interrupted before it finished'
  } else if (ev.reason === 'error' || ev.reason === 'refusal') {
    status = 'failed'
    note = ev.reason === 'refusal' ? 'the model refused' : 'ended on an API error'
  } else {
    const s = result?.status.toLowerCase()
    outcome = s === 'done' ? 'done' : s === 'partial' ? 'partial' : s === 'blocked' ? 'blocked' : s === 'failed' ? 'failed' : 'not-reported'
    status = outcome === 'failed' ? 'failed' : outcome === 'blocked' ? 'blocked' : 'completed'
    if (outcome === 'not-reported') note = 'ended without a final report'
    if (outcome === 'partial') note = 'agent reported partial completion'
  }
  const base = setStatus({ ...t, turns: t.turns + 1, seenTurns, endedAt: now, ...(ev.model ? { model: ev.model } : {}) }, status, evidence, now, note)
  const out: RoutecraftTask = { ...base, endedAt: now, ...(outcome ? { outcome } : {}), ...(result ? { result } : {}) }
  delete out.inFlight
  delete out.waitingOn
  if (status !== 'blocked') delete out.blockedReason
  return out
}

export type ListInfo = { id: string; status: string }

/** Reconcile one task with the runtime's own agent list (local, no model call). */
export function applyList(t: RoutecraftTask, info: ListInfo | undefined, now: number): RoutecraftTask {
  if (!info) {
    // Dropped from the list is normal once an agent has ended with evidence.
    if (isEnded(t) || t.status === 'pending' || t.status === 'unknown') return t
    if (now - t.startedAt < LIST_GRACE_MS) return t
    const misses = t.misses + 1
    const quietFor = now - (t.lastActivityAt ?? t.startedAt)
    if (misses >= STALE_LIST_MISSES && quietFor >= UNKNOWN_QUIET_MS) {
      return setStatus({ ...t, misses, reloaded: t.reloaded }, 'unknown', 'not-listed', now, 'no longer listed by the runtime and no end event was seen')
    }
    return { ...t, misses }
  }
  const t0: RoutecraftTask = t.misses ? { ...t, misses: 0 } : t
  switch (info.status) {
    case 'pending':
    case 'running': {
      if (isEnded(t0) && t0.evidence !== 'agent.list') return t0 // a late list entry never reopens an agent that ended with evidence
      if ((t0.status === 'waiting' || t0.status === 'blocked') && t0.evidence === 'agent-report') return t0
      if (t0.status === 'running') return t0
      return setStatus(t0, 'running', 'agent.list', now, t0.status === 'unknown' ? 'listed as running again' : undefined)
    }
    case 'waiting':
      if (isEnded(t0)) return t0
      return setStatus(t0, 'waiting', 'agent.list', now, 'runtime reports it waiting (background work, plan approval or a nested agent)')
    case 'idle':
      if (isEnded(t0)) return t0
      return setStatus(t0, 'waiting', 'agent.list', now, 'idle between turns until a message wakes it')
    case 'completed':
      if (isEnded(t0)) return t0
      return { ...setStatus(t0, 'completed', 'agent.list', now, 'runtime lists it completed'), endedAt: now, outcome: t0.outcome ?? 'not-reported' }
    case 'failed':
      if (isEnded(t0)) return t0
      return { ...setStatus(t0, 'failed', 'agent.list', now, 'runtime lists it failed'), endedAt: now }
    case 'killed':
      if (isEnded(t0)) return t0
      return { ...setStatus(t0, 'canceled', 'agent.list', now, 'runtime lists it stopped'), endedAt: now }
    default:
      return t0
  }
}

/** The mod reloaded: events between may have been missed, so the list becomes the source of truth. */
export function markReloaded(t: RoutecraftTask): RoutecraftTask {
  return isActive(t) ? { ...t, reloaded: true } : t
}

export function pruneTasks(input: readonly RoutecraftTask[], keepEnded = 8): RoutecraftTask[] {
  // One card per agent: two lifecycle events racing to open a card keep the first (the spawn's, with its name).
  const seen = new Set<string>()
  const list = input.filter(t => (seen.has(t.agentId) ? false : (seen.add(t.agentId), true)))
  const live = list.filter(t => !isEnded(t))
  const ended = list
    .filter(t => isEnded(t))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, keepEnded)
  const keep = new Set([...live, ...ended].map(t => t.id))
  return list.filter(t => keep.has(t.id))
}

// ----------------------------------------------------------------- workflows

export function newWorkflow(init: {
  id: string
  title: string
  category: RoutecraftCategory
  orchestrated: boolean
  now: number
  turnId?: string | null
  nodes?: RoutecraftPlanNode[]
  model?: string
}): RoutecraftWorkflow {
  const title = clean(init.title, 60) || 'workflow'
  return {
    id: init.id,
    title,
    category: init.category,
    orchestrated: init.orchestrated,
    startedAt: init.now,
    turnId: init.turnId ?? null,
    main: newTask({ agentId: 'main', name: title, type: 'main session', role: 'main', model: init.model ?? 'session model', origin: 'claude', now: init.now }),
    nodes: init.nodes ?? [],
    scopeChanges: [],
    retries: [],
  }
}

/** The main session starts (or continues with) a turn. */
export function restartMain(wf: RoutecraftWorkflow, turnId: string | null, now: number): RoutecraftWorkflow {
  const main = wf.main.status === 'running' && wf.main.endedAt === undefined ? wf.main : revive(wf.main, now)
  return { ...wf, turnId, main: { ...main, status: 'running' } }
}

export function addWorkflowScope(wf: RoutecraftWorkflow, note: string): RoutecraftWorkflow {
  const n = clean(note, 80)
  if (!n || wf.scopeChanges.includes(n)) return wf
  return { ...wf, scopeChanges: pushBounded(wf.scopeChanges, n, MAX_NOTES) }
}

export function addWorkflowRetry(wf: RoutecraftWorkflow, note: string): RoutecraftWorkflow {
  return { ...wf, retries: pushBounded(wf.retries, clean(note, 80), MAX_NOTES) }
}

/** The task currently standing for a plan node (not one a retry superseded). */
export function taskForNode(nodeId: string, tasks: readonly RoutecraftTask[]): RoutecraftTask | undefined {
  return tasks.filter(t => t.nodeId === nodeId && !t.supersededBy).sort((a, b) => b.attempt - a.attempt)[0]
}

/** Which plan node a new agent of `role` takes: a free one, or one whose earlier attempt did not succeed. */
export function claimNode(wf: RoutecraftWorkflow | null, tasks: readonly RoutecraftTask[], role: string): { nodeId: string; attempt: number; supersedes?: string } | undefined {
  if (!wf) return undefined
  for (const node of wf.nodes) {
    if (node.role !== role) continue
    const cur = taskForNode(node.id, tasks)
    if (!cur) return { nodeId: node.id, attempt: 1 }
    if (cur.status === 'failed' || cur.status === 'canceled' || (cur.status === 'blocked' && cur.endedAt !== undefined)) {
      return { nodeId: node.id, attempt: cur.attempt + 1, supersedes: cur.id }
    }
  }
  return undefined
}

/** Cards in plan order: real tasks, plus a card for every planned node nobody has started. */
export function deriveCards(wf: RoutecraftWorkflow | null, tasks: readonly RoutecraftTask[], expectedModel: (role: string) => string): Card[] {
  const cards: Card[] = []
  const placed = new Set<string>()
  if (wf) {
    for (const node of wf.nodes) {
      const cur = taskForNode(node.id, tasks)
      if (cur) {
        cards.push({ ...cur, deps: node.deps } as Card)
        placed.add(cur.id)
        continue
      }
      // Dropped only once the workflow itself is over: the main session resumes when helpers finish.
      const dropped = wf.endedAt !== undefined
      const v: Card = {
        ...newTask({ agentId: `node:${node.id}`, name: `${node.role}: ${node.focus}`, type: `routecraft:${node.role}`, role: node.role, model: expectedModel(node.role), origin: 'orchestrated', now: wf.startedAt, nodeId: node.id, evidence: 'plan' }),
        status: dropped ? 'canceled' : 'pending',
        ...(dropped ? { note: 'never started: the main turn ended first (plan changed)' } : {}),
        virtual: true,
        deps: node.deps,
      } as Card
      cards.push(v)
    }
  }
  for (const t of tasks) {
    if (placed.has(t.id)) continue
    if (t.nodeId && wf?.nodes.some(n => n.id === t.nodeId) && t.supersededBy) continue
    cards.push({ ...t, deps: [] } as Card)
  }
  return cards
}

export function mainPhase(wf: RoutecraftWorkflow, tasks: readonly RoutecraftTask[]): string {
  if (isEnded(wf.main)) {
    const waiting = wf.endedAt === undefined && (tasks.some(isActive) || wf.nodes.some(n => !taskForNode(n.id, tasks)))
    if (wf.main.status === 'completed') return waiting ? 'turn ended; waiting on helpers' : 'finished'
    return waiting ? `${wf.main.status}; helpers still running` : wf.main.status
  }
  if (tasks.some(isActive)) return 'delegating to helpers'
  if (tasks.some(isEnded)) return 'synthesizing helper results'
  return wf.orchestrated ? 'starting the plan' : 'working'
}

/**
 * The main session's card. Between its turns, while helpers still run or planned tasks remain,
 * it is waiting rather than finished: a full bar there would overstate completion.
 */
export function mainCard(wf: RoutecraftWorkflow, tasks: readonly RoutecraftTask[]): Card {
  const phase = mainPhase(wf, tasks)
  const open = wf.endedAt === undefined && isEnded(wf.main) && wf.main.status === 'completed' && (tasks.some(isActive) || wf.nodes.some(n => !taskForNode(n.id, tasks)))
  const base: Card = { ...wf.main, name: wf.title, phase }
  // Only helpers are asked for a final report; the main session not sending one is expected, not news.
  if (base.outcome === 'not-reported') {
    delete base.outcome
    if (base.note === 'ended without a final report') delete base.note
  }
  if (!open) return base
  const out: Card = { ...base, status: 'waiting', note: 'turn ended; waiting for helpers before it can synthesize' }
  delete out.endedAt
  return out
}

// ------------------------------------------------------------------ progress

export type Progress = {
  basis: 'work-units' | 'milestones' | 'planned-tasks' | 'terminal' | 'none'
  done: number
  total: number
  /** null = completion unknown; a number only for a counted basis or an observed end. */
  fraction: number | null
  label: string
  note?: string
}

const UNIT_SOURCE = { 'task-list': "agent's task list", 'native-tasks': 'native task tools', 'agent-report': "agent's progress report" } as const

export function progressOf(t: RoutecraftTask): Progress {
  if (t.status === 'pending') return { basis: 'none', done: 0, total: 0, fraction: 0, label: 'not started' }
  const scope = t.scopeChanges.length > 0 ? 'scope changed' : undefined
  if (t.units && t.units.total > 0) {
    const { done, total, source } = t.units
    return { basis: 'work-units', done, total, fraction: done / total, label: `${done}/${total} work units · measured (${UNIT_SOURCE[source]})`, ...(scope ? { note: scope } : {}) }
  }
  if (t.milestonesDeclared && t.milestones.length > 0) {
    const done = t.milestones.filter(m => m.doneAt !== undefined).length
    const total = t.milestones.length
    return { basis: 'milestones', done, total, fraction: done / total, label: `${done}/${total} planned milestones · not equal-sized`, ...(scope ? { note: scope } : {}) }
  }
  if (t.status === 'completed' && (t.outcome === 'done' || t.outcome === 'not-reported')) {
    return { basis: 'terminal', done: 1, total: 1, fraction: 1, label: t.outcome === 'done' ? 'ended · agent reported done' : 'ended · turn completed, no final report' }
  }
  const reached = t.milestones.filter(m => m.doneAt !== undefined).length
  const why = reached > 0 ? `${reached} milestone${reached === 1 ? '' : 's'} reached, total not declared` : t.status === 'completed' && t.outcome === 'partial' ? 'ended partial' : undefined
  return { basis: 'none', done: 0, total: 0, fraction: null, label: 'completion unknown', ...(why ? { note: why } : {}) }
}

export type StatusCounts = Record<RoutecraftTaskStatus, number>

export function countStatuses(cards: readonly Card[]): StatusCounts {
  const c: StatusCounts = { pending: 0, running: 0, waiting: 0, blocked: 0, completed: 0, failed: 0, canceled: 0, unknown: 0 }
  for (const x of cards) c[x.status] += 1
  return c
}

export function workflowProgress(wf: RoutecraftWorkflow, cards: readonly Card[]): Progress {
  if (wf.orchestrated && wf.nodes.length > 0) {
    const planned = cards.filter(c => c.nodeId && wf.nodes.some(n => n.id === c.nodeId))
    const done = planned.filter(isSuccess).length + (wf.endedAt !== undefined && wf.main.status === 'completed' ? 1 : 0)
    const total = wf.nodes.length + 1
    return {
      basis: 'planned-tasks',
      done,
      total,
      fraction: done / total,
      label: `${done}/${total} planned milestones · helper tasks + synthesis, not time-weighted`,
      ...(wf.scopeChanges.length ? { note: 'scope changed' } : {}),
    }
  }
  if (wf.endedAt !== undefined && cards.every(isEnded)) {
    // No plan to count against, but the end itself is observed: every task and the main turn are over.
    const ok = cards.filter(isSuccess).length
    const clean = ok === cards.length && wf.main.status === 'completed'
    const tasks = cards.length === 0 ? 'no helper tasks' : ok === cards.length ? `all ${cards.length} task${cards.length === 1 ? '' : 's'} completed` : `${ok} of ${cards.length} tasks succeeded`
    return { basis: 'terminal', done: clean ? 1 : 0, total: 1, fraction: clean ? 1 : null, label: `ended · ${tasks} · main ${wf.main.status}` }
  }
  return { basis: 'none', done: 0, total: 0, fraction: null, label: 'completion unknown · no plan and no declared work-unit total for this workflow' }
}

// ------------------------------------------------------------------ estimates

export type Range = { lo: number; hi: number }
export type Eta =
  | { kind: 'done' }
  | { kind: 'range'; lo: number; hi: number; n: number; basis: string }
  | { kind: 'none'; reason: 'insufficient' | 'overrun' | 'blocked' | 'paused' | 'unreachable' | 'scope' | 'unknown'; detail: string }

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const a = sorted[lo] ?? 0
  const b = sorted[hi] ?? a
  return a + (b - a) * (idx - lo)
}

/** What is left of a run that has already lasted `elapsed`, judged by comparable runs that lasted longer. */
export function remainingFromSamples(samples: readonly number[] | undefined, elapsed: number): { kind: 'range'; lo: number; hi: number; n: number } | { kind: 'none'; reason: 'insufficient' | 'overrun'; detail: string } {
  const all = (samples ?? []).filter(s => Number.isFinite(s) && s > 0)
  if (all.length < MIN_SAMPLES) return { kind: 'none', reason: 'insufficient', detail: `${all.length} comparable completed run${all.length === 1 ? '' : 's'}; need ${MIN_SAMPLES}` }
  const rem = all.filter(s => s > elapsed).map(s => s - elapsed).sort((a, b) => a - b)
  if (rem.length < 2) {
    return { kind: 'none', reason: 'overrun', detail: `running longer than ${all.length - rem.length} of ${all.length} comparable runs; too few longer ones to estimate` }
  }
  // Few samples: the plain min-max of what comparable runs had left. More: the middle half.
  const lo = rem.length >= 5 ? percentile(rem, 0.25) : (rem[0] ?? 0)
  const hi = rem.length >= 5 ? percentile(rem, 0.75) : (rem[rem.length - 1] ?? 0)
  return { kind: 'range', lo, hi, n: all.length }
}

export function sampleKey(role: string, model: string): string {
  return `${slug(role) || 'agent'}|${familyOf(model) ?? 'any'}`
}

function activeElapsed(t: RoutecraftTask, now: number): number {
  return Math.max(0, now - t.startedAt - t.waitedMs - (t.status === 'waiting' ? now - t.statusSince : 0))
}

/** One task's own remaining time (not counting what it waits for). */
export function taskEta(t: Card, perf: RoutecraftPerf, now: number): Eta {
  if (isSuccess(t)) return { kind: 'done' }
  if (t.status === 'failed' || t.status === 'canceled') return { kind: 'none', reason: 'unreachable', detail: `${t.status}` }
  // Ended without success (reported partial, blocked or failed): nothing is left to run, and it did not deliver.
  if (isEnded(t)) return { kind: 'none', reason: 'unreachable', detail: `ended ${t.outcome ?? t.status}` }
  if (t.status === 'blocked') return { kind: 'none', reason: 'blocked', detail: t.blockedReason ? `blocked: ${t.blockedReason}` : 'blocked' }
  if (t.status === 'unknown') return { kind: 'none', reason: 'unknown', detail: 'state unknown' }
  if (t.status === 'waiting') return { kind: 'none', reason: 'paused', detail: t.waitingOn ? `waiting on ${t.waitingOn}` : (t.note ?? 'waiting') }
  if (t.scopeChanges.length > 0) return { kind: 'none', reason: 'scope', detail: 'scope changed since it started; comparable runs no longer apply' }
  const key = sampleKey(t.role, t.model)
  const pending = t.status === 'pending'

  if (!pending && t.milestonesDeclared) {
    const undone = t.milestones.filter(m => m.doneAt === undefined)
    if (undone.length > 0) {
      let lo = 0
      let hi = 0
      let n = Infinity
      let ok = true
      undone.forEach((m, i) => {
        const r = remainingFromSamples(perf.samples[`${key}|${slug(m.name)}`], i === 0 ? Math.max(0, now - t.milestoneSince) : 0)
        if (r.kind === 'range') {
          lo += r.lo
          hi += r.hi
          n = Math.min(n, r.n)
        } else {
          ok = false
        }
      })
      if (ok) return { kind: 'range', lo, hi, n, basis: `remaining ${undone.length} milestone${undone.length === 1 ? '' : 's'} from comparable runs` }
    }
  }
  const r = remainingFromSamples(perf.samples[key], pending ? 0 : activeElapsed(t, now))
  if (r.kind === 'range') return { kind: 'range', lo: r.lo, hi: r.hi, n: r.n, basis: `${pending ? 'full run' : 'time left'} of comparable ${key.replace('|', ' on ')} runs` }
  return { kind: 'none', reason: r.reason, detail: r.detail }
}

export type PathResult = { overall: Eta; chain: string[]; perCard: Record<string, Eta> }

/** Time until each card could finish, following its dependencies; the overall figure is the longest chain. */
export function criticalPath(cards: readonly Card[], perf: RoutecraftPerf, now: number): PathResult {
  const byNode = new Map<string, Card>()
  for (const c of cards) if (c.nodeId) byNode.set(c.nodeId, c)
  const memo = new Map<string, { eta: Eta; chain: string[] }>()
  const visiting = new Set<string>()

  const name = (c: Card) => (c.virtual ? c.role : `${c.role}${c.attempt > 1 ? ` #${c.attempt}` : ''}`)

  const finish = (c: Card): { eta: Eta; chain: string[] } => {
    const hit = memo.get(c.id)
    if (hit) return hit
    if (visiting.has(c.id)) return { eta: { kind: 'none', reason: 'insufficient', detail: 'dependency cycle' }, chain: [] }
    visiting.add(c.id)
    let out: { eta: Eta; chain: string[] }
    if (isSuccess(c)) {
      out = { eta: { kind: 'done' }, chain: [] }
    } else if (isEnded(c)) {
      out = { eta: { kind: 'none', reason: 'unreachable', detail: `${name(c)} ${c.status === 'completed' ? `ended ${c.outcome ?? 'completed'}` : c.status}` }, chain: [] }
    } else {
      const deps = (c.deps ?? []).map(id => byNode.get(id)).filter((x): x is Card => x !== undefined)
      let lo = 0
      let hi = 0
      let slow: string[] = []
      let blockedBy: string | undefined
      for (const d of deps) {
        const f = finish(d)
        if (f.eta.kind === 'none') {
          blockedBy = f.eta.reason === 'unreachable' ? `depends on ${name(d)}, which ${d.status === 'failed' ? 'failed' : d.status === 'canceled' ? 'was canceled' : isEnded(d) ? `ended ${d.outcome ?? d.status}` : 'cannot finish'}` : `depends on ${name(d)}: ${f.eta.detail}`
          break
        }
        if (f.eta.kind === 'range' && f.eta.hi >= hi) {
          lo = Math.max(lo, f.eta.lo)
          hi = f.eta.hi
          slow = f.chain
        } else if (f.eta.kind === 'range') {
          lo = Math.max(lo, f.eta.lo)
        }
      }
      if (blockedBy) {
        out = { eta: { kind: 'none', reason: 'unreachable', detail: blockedBy }, chain: [] }
      } else {
        const own = taskEta(c, perf, now)
        if (own.kind === 'range') out = { eta: { kind: 'range', lo: lo + own.lo, hi: hi + own.hi, n: own.n, basis: own.basis }, chain: [...slow, name(c)] }
        else if (own.kind === 'done') out = { eta: { kind: 'done' }, chain: [] }
        else out = { eta: { ...own, detail: `${name(c)}: ${own.detail}` }, chain: [] }
      }
    }
    visiting.delete(c.id)
    memo.set(c.id, out)
    return out
  }

  const perCard: Record<string, Eta> = {}
  let best: { eta: Eta; chain: string[] } | undefined
  let firstNone: Eta | undefined
  for (const c of cards) {
    const f = finish(c)
    perCard[c.id] = f.eta
    if (isEnded(c)) continue
    if (f.eta.kind === 'none') firstNone = firstNone ?? f.eta
    else if (f.eta.kind === 'range' && (!best || best.eta.kind !== 'range' || f.eta.hi > best.eta.hi)) best = f
  }
  const pendingWork = cards.some(c => !isEnded(c))
  if (!pendingWork) return { overall: { kind: 'done' }, chain: [], perCard }
  if (firstNone) return { overall: firstNone, chain: [], perCard }
  return { overall: best?.eta ?? { kind: 'none', reason: 'insufficient', detail: 'no data' }, chain: best?.chain ?? [], perCard }
}

/** Record a finished run as a comparable sample; failed, canceled, partial and scope-changed runs teach nothing. */
export function recordRun(perf: RoutecraftPerf, t: RoutecraftTask): RoutecraftPerf {
  if (!(t.status === 'completed' && (t.outcome === 'done' || t.outcome === 'not-reported'))) return perf
  if (t.scopeChanges.length > 0 || t.endedAt === undefined) return perf
  const ms = t.endedAt - t.startedAt - t.waitedMs
  if (!(ms > 0)) return perf
  const key = sampleKey(t.role, t.model)
  const samples = { ...perf.samples }
  const add = (k: string, v: number) => {
    samples[k] = [...(samples[k] ?? []), Math.round(v)].slice(-MAX_SAMPLES_PER_KEY)
  }
  add(key, ms)
  for (const m of t.milestoneDurations) if (slug(m.name) && m.ms > 0) add(`${key}|${slug(m.name)}`, m.ms)
  const keys = Object.keys(samples)
  if (keys.length > MAX_SAMPLE_KEYS) for (const k of keys.slice(0, keys.length - MAX_SAMPLE_KEYS)) delete samples[k]
  return { v: 1, samples }
}

export function sanitizePerf(raw: unknown): RoutecraftPerf {
  const out: RoutecraftPerf = { v: 1, samples: {} }
  if (!raw || typeof raw !== 'object') return out
  const s = (raw as { samples?: unknown }).samples
  if (!s || typeof s !== 'object') return out
  for (const [k, v] of Object.entries(s as Record<string, unknown>).slice(0, MAX_SAMPLE_KEYS)) {
    if (!/^[a-z0-9-]{1,30}\|[a-z]{1,8}(\|[a-z0-9-]{1,24})?$/.test(k) || !Array.isArray(v)) continue
    out.samples[k] = v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0).slice(-MAX_SAMPLES_PER_KEY)
  }
  return out
}

// ----------------------------------------------------------------- formatting

export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

function roundForRange(ms: number): number {
  const step = ms < 120_000 ? 5_000 : 15_000
  return Math.max(0, Math.round(ms / step) * step)
}

export function fmtRange(lo: number, hi: number): string {
  const a = roundForRange(lo)
  const b = roundForRange(hi)
  if (b < 5_000) return 'under 5s'
  return a === b ? `~${fmtDur(a)}` : `${fmtDur(a)}–${fmtDur(b)}`
}

export function fmtEta(eta: Eta): string {
  if (eta.kind === 'done') return 'done'
  if (eta.kind === 'range') return `${fmtRange(eta.lo, eta.hi)} (${eta.basis}; n=${eta.n})`
  const head = eta.reason === 'insufficient' ? 'insufficient data' : eta.reason === 'overrun' ? 'no estimate: longer than comparable runs' : eta.reason === 'blocked' ? 'no estimate: blocked' : eta.reason === 'paused' ? 'no estimate while waiting' : eta.reason === 'unreachable' ? 'cannot finish as planned' : eta.reason === 'scope' ? 'no estimate: scope changed' : 'no estimate: state unknown'
  return `${head} (${eta.detail})`
}

export function bar(fraction: number | null, width: number): string {
  const w = Math.max(4, Math.min(40, Math.floor(width)))
  if (fraction === null) return `[${'·'.repeat(w)}]`
  const f = Math.max(0, Math.min(1, fraction))
  let filled = f >= 1 ? w : Math.floor(f * w + 0.5)
  if (f > 0 && filled === 0) filled = 1
  if (f < 1 && filled === w) filled = w - 1
  return `[${'█'.repeat(filled)}${'░'.repeat(w - filled)}]`
}

export const GLYPH: Record<RoutecraftTaskStatus, string> = { pending: '○', running: '●', waiting: '◔', blocked: '■', completed: '✓', failed: '✗', canceled: '⊘', unknown: '?' }

export function shortModel(m: string): string {
  return m.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

export type Tone = 'ok' | 'active' | 'warn' | 'error' | 'dim'
export const toneOf = (s: RoutecraftTaskStatus): Tone =>
  s === 'completed' ? 'ok' : s === 'running' ? 'active' : s === 'failed' ? 'error' : s === 'blocked' || s === 'waiting' || s === 'unknown' ? 'warn' : 'dim'

export type CardView = {
  id: string
  glyph: string
  tone: Tone
  /** One line: role, name, model, status. */
  head: string
  /** Phase, elapsed, time since last activity. */
  timing: string
  progress: Progress
  eta: string
  details: string[]
}

/** Short basis labels for narrow panels: what the number counts, and whether it was measured or planned. */
export function shortProgress(p: Progress, ended = false): string {
  const early = ended && p.total > 0 && p.done < p.total ? ', ended early' : ''
  switch (p.basis) {
    case 'work-units':
      return `${p.done}/${p.total} units, measured${p.note ? ' (scope changed)' : ''}${early}`
    case 'milestones':
      return `${p.done}/${p.total} milestones, planned${p.note ? ' (scope changed)' : ''}${early}`
    case 'planned-tasks':
      return `${p.done}/${p.total} planned milestones`
    case 'terminal':
      return 'ended'
    default:
      return p.label === 'not started' ? 'not started' : 'completion unknown'
  }
}

/** Display order for a narrow panel: the main session, then what is alive, then what is waiting to start, then what is over. */
export function displayOrder(cards: readonly Card[]): Card[] {
  const rank = (c: Card) => (c.type === 'main session' ? 0 : isActive(c) || c.status === 'unknown' ? 1 : c.status === 'pending' ? 2 : 3)
  return cards.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c)
}

export function shortEta(eta: Eta): string {
  if (eta.kind === 'done') return ''
  if (eta.kind === 'range') return fmtRange(eta.lo, eta.hi)
  return eta.reason === 'insufficient' ? 'insufficient data' : eta.reason === 'overrun' ? 'no estimate (running long)' : eta.reason === 'blocked' ? 'none (blocked)' : eta.reason === 'paused' ? 'none (waiting)' : eta.reason === 'unreachable' ? 'cannot finish as planned' : eta.reason === 'scope' ? 'none (scope changed)' : 'none (state unknown)'
}

export function activityText(t: RoutecraftTask, now: number): string {
  if (t.status === 'pending') return 'not started'
  if (isEnded(t)) return `ended ${fmtDur(now - (t.endedAt ?? t.statusSince))} ago (${t.evidence})`
  const flight = t.inFlight ? ` · in ${t.inFlight.tool} for ${fmtDur(now - t.inFlight.since)}` : ''
  if (t.lastActivityAt === undefined) return `no activity observed yet${flight}`
  const quiet = now - t.lastActivityAt
  return `last activity ${fmtDur(quiet)} ago (${t.lastActivity ?? 'event'})${flight}${quiet >= 60_000 && t.status === 'running' ? ' · quiet; status not confirmed by this' : ''}`
}

export function cardView(c: Card, now: number, path: PathResult): CardView {
  const p = progressOf(c)
  const etaV = path.perCard[c.id] ?? { kind: 'none', reason: 'insufficient', detail: 'no data' }
  const elapsed = c.status === 'pending' ? undefined : (c.endedAt ?? now) - c.startedAt
  const head = `${c.role}${c.attempt > 1 ? ` #${c.attempt}` : ''} · ${c.name !== c.type ? c.name : c.type} · ${shortModel(c.model)} · ${c.status}${c.status === 'completed' && c.outcome && c.outcome !== 'done' ? ` (${c.outcome})` : ''}`
  const timing = [c.phase && !isEnded(c) ? `phase: ${c.phase}` : undefined, elapsed !== undefined ? `elapsed ${fmtDur(elapsed)}` : undefined, activityText(c, now)].filter(Boolean).join(' · ')
  const details: string[] = []
  details.push(`status ${c.status} since ${fmtDur(now - c.statusSince)} ago · evidence: ${c.evidence}${c.note ? ` · ${c.note}` : ''}`)
  if (c.milestones.length > 0) {
    details.push(c.milestonesDeclared ? `milestones: ${c.milestones.map(m => `${m.doneAt !== undefined ? '✓' : '○'} ${m.name}`).join(' · ')}` : `milestones reached: ${c.milestones.filter(m => m.doneAt !== undefined).map(m => m.name).join(', ')} (total not declared)`)
  }
  if (c.units) details.push(`work units: ${c.units.done}/${c.units.total} (${UNIT_SOURCE[c.units.source]})`)
  if (c.deps && c.deps.length > 0) details.push(`depends on: ${c.deps.join(', ')}`)
  if (c.waitingOn) details.push(`waiting on: ${c.waitingOn}`)
  if (c.blockedReason) details.push(`blocked: ${c.blockedReason}`)
  if (c.waitedMs > 0) details.push(`time spent waiting: ${fmtDur(c.waitedMs)}`)
  if (c.attempt > 1 || c.retries.length > 0) details.push(`retries: attempt ${c.attempt}${c.retries.length ? ` · ${c.retries.join(' | ')}` : ''}`)
  if (c.scopeChanges.length > 0) details.push(`scope changes: ${c.scopeChanges.join(' | ')}`)
  if (c.resumed) details.push('resumed after it had ended')
  if (c.reloaded) details.push('mod reloaded while it ran; the runtime list is the source of truth')
  if (c.result) details.push(`final report: ${c.result.status} · ${c.result.changedFiles.length} changed · ${c.result.checks.length} checks · ${c.result.unresolved.length} unresolved`)
  const isMain = c.type === 'main session'
  const eta = isMain ? 'not estimated for the main session (its synthesis time is not modeled)' : fmtEta(etaV)
  details.push(`remaining: ${eta}`)
  return { id: c.id, glyph: GLYPH[c.status], tone: toneOf(c.status), head, timing, progress: p, eta, details }
}

export function workflowSummary(wf: RoutecraftWorkflow, cards: readonly Card[], path: PathResult, now: number): { lines: string[]; progress: Progress; counts: StatusCounts } {
  const progress = workflowProgress(wf, cards)
  const counts = countStatuses(cards)
  const dur = (wf.endedAt ?? now) - wf.startedAt
  const parts = (Object.keys(counts) as RoutecraftTaskStatus[]).filter(k => counts[k] > 0).map(k => `${counts[k]} ${k}`)
  const lines = [
    `${wf.orchestrated ? '/route run workflow' : 'workflow'} · ${wf.title} · main session ${mainPhase(wf, cards)} · ${fmtDur(dur)}${wf.endedAt ? ' total' : ''}`,
    `progress: ${progress.label}${progress.note ? ` (${progress.note})` : ''}`,
    `tasks: ${parts.length ? parts.join(' · ') : 'none yet'}`,
    `remaining (helpers only; main-session synthesis not included): ${fmtEta(path.overall)}${path.chain.length ? ` · longest chain: ${path.chain.join(' → ')}` : ''}`,
    `scope changes: ${wf.scopeChanges.length ? wf.scopeChanges.join(' | ') : 'none'} · retries: ${wf.retries.length ? wf.retries.join(' | ') : 'none'}`,
  ]
  return { lines, progress, counts }
}

/** A stored snapshot: roles, models, statuses, outcomes and durations only. No names, prompts or phase text. */
export function snapshotWorkflow(wf: RoutecraftWorkflow, cards: readonly Card[], now: number) {
  return {
    at: now,
    category: wf.category,
    orchestrated: wf.orchestrated,
    durationMs: (wf.endedAt ?? now) - wf.startedAt,
    mainStatus: wf.main.status,
    scopeChanges: wf.scopeChanges.length,
    retries: wf.retries.length,
    tasks: cards.slice(0, 12).map(c => ({
      role: c.role,
      model: shortModel(c.model),
      status: c.status,
      evidence: c.evidence,
      ...(c.outcome ? { outcome: c.outcome } : {}),
      attempt: c.attempt,
      durationMs: c.status === 'pending' ? 0 : (c.endedAt ?? now) - c.startedAt,
      ...(c.units ? { units: `${c.units.done}/${c.units.total}` } : {}),
      ...(c.milestonesDeclared ? { milestones: `${c.milestones.filter(m => m.doneAt !== undefined).length}/${c.milestones.length}` } : {}),
    })),
  }
}
