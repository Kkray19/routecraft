import { describe, expect, test } from 'claude-code/testing'

import type { RoutecraftPerf, RoutecraftPlanNode, RoutecraftTask, RoutecraftWorkflow } from '../types'
import {
  UNKNOWN_QUIET_MS,
  applyList,
  applyNativeTask,
  applyReport,
  applyTodos,
  applyTurnEnd,
  bar,
  claimNode,
  clean,
  cardView,
  criticalPath,
  displayOrder,
  shortProgress,
  deriveCards,
  firstSight,
  fmtDur,
  fmtRange,
  isActive,
  mainCard,
  newTask,
  newWorkflow,
  noteActivity,
  parseResult,
  progressOf,
  pruneTasks,
  recordRun,
  remainingFromSamples,
  sanitizePerf,
  setStatus,
  taskEta,
  toolEnded,
  toolStarted,
  workflowProgress,
} from '../hooks/progress'
import { planNodes, planRun } from '../hooks/orchestrate'

const T0 = 1_000_000
const mk = (over: Partial<RoutecraftTask> = {}): RoutecraftTask => ({
  ...newTask({ agentId: 'a1', name: 'List files', type: 'routecraft:scout', role: 'scout', model: 'claude-sonnet-5-5', origin: 'orchestrated', now: T0 }),
  ...over,
})
const OK = 'done.\nROUTECRAFT_RESULT {"status":"done","changed_files":["a.ts"],"checks":[],"unresolved":[]}'
const perfOf = (samples: Record<string, number[]>): RoutecraftPerf => ({ v: 1, samples })

describe('end of an agent: evidence decides, the final report only refines', () => {
  test('REGRESSION: an agent that ends with an answer but gives no report is completed, not unknown', () => {
    const t = applyTurnEnd(mk({ type: 'Explore', role: 'Explore' }), { turnId: 't1', reason: 'answer', isAborted: false, answer: 'It is on line 1.' }, T0 + 7000, 'turn.complete')
    expect(t.status).toBe('completed')
    expect(t.outcome).toBe('not-reported')
    expect(t.endedAt).toBe(T0 + 7000)
    expect(t.evidence).toBe('turn.complete')
    expect(isActive(t)).toBe(false)
  })

  test('a structured report refines the outcome', () => {
    expect(applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK }, T0 + 1, 'turn.complete').outcome).toBe('done')
    const partial = applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'partial"') }, T0 + 1, 'turn.complete')
    expect(partial.status).toBe('completed')
    expect(partial.outcome).toBe('partial')
    const blocked = applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'blocked"') }, T0 + 1, 'turn.complete')
    expect(blocked.status).toBe('blocked')
    expect(blocked.endedAt).toBeDefined()
    expect(isActive(blocked)).toBe(false)
    const failed = applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'failed"') }, T0 + 1, 'turn.complete')
    expect(failed.status).toBe('failed')
  })

  test('interrupted and errored agents are never successes', () => {
    expect(applyTurnEnd(mk(), { turnId: 't', reason: 'aborted', isAborted: true, answer: OK }, T0 + 1, 'turn.complete').status).toBe('canceled')
    expect(applyTurnEnd(mk(), { turnId: 't', reason: 'error', isAborted: false, answer: OK }, T0 + 1, 'turn.complete').status).toBe('failed')
    expect(applyTurnEnd(mk(), { turnId: 't', reason: 'refusal', isAborted: false, answer: OK }, T0 + 1, 'turn.complete').status).toBe('failed')
  })

  test('duplicate events change nothing; the stop hook repeats turn.complete without effect', () => {
    const once = applyTurnEnd(mk(), { turnId: 't1', reason: 'answer', isAborted: false, answer: OK }, T0 + 5, 'turn.complete')
    const twice = applyTurnEnd(once, { turnId: 't1', reason: 'answer', isAborted: false, answer: OK }, T0 + 9000, 'turn.complete')
    expect(twice).toBe(once)
    expect(applyTurnEnd(once, { isAborted: false, answer: 'later' }, T0 + 9000, 'SubagentStop')).toBe(once)
  })

  test('SubagentStop alone is enough end evidence', () => {
    const t = applyTurnEnd(mk(), { isAborted: false, answer: 'All good.' }, T0 + 5, 'SubagentStop')
    expect(t.status).toBe('completed')
    expect(t.evidence).toBe('SubagentStop')
  })

  test('new activity after an end reopens the agent as resumed', () => {
    const ended = applyTurnEnd(mk(), { turnId: 't1', reason: 'answer', isAborted: false, answer: 'x' }, T0 + 5, 'turn.complete')
    const back = toolStarted(ended, 'Read', T0 + 10)
    expect(back.status).toBe('running')
    expect(back.resumed).toBe(true)
    expect(back.endedAt).toBeUndefined()
    // ...but a late "tool finished" or plain note never reopens it.
    expect(toolEnded(ended, 'Read', T0 + 10).status).toBe('completed')
    expect(noteActivity(ended, T0 + 10, 'x').status).toBe('completed')
  })
})

describe('the runtime list: absence alone never completes or fails an agent', () => {
  test('missing inside the grace window or once is ignored', () => {
    const t = mk()
    expect(applyList(t, undefined, T0 + 1000)).toBe(t)
    expect(applyList(t, undefined, T0 + 60_000).status).toBe('running')
    expect(applyList(t, undefined, T0 + 60_000).misses).toBe(1)
  })

  test('missing repeatedly while still active stays running', () => {
    let t = noteActivity(mk(), T0 + 100_000, 'tool Read')
    t = applyList(t, undefined, T0 + 110_000)
    t = applyList(t, undefined, T0 + 120_000)
    t = applyList(t, undefined, T0 + 130_000)
    expect(t.status).toBe('running')
  })

  test('only list-absence plus long silence yields an explicit unknown, never completed or failed', () => {
    let t = mk()
    t = applyList(t, undefined, T0 + 60_000)
    t = applyList(t, undefined, T0 + 60_000 + UNKNOWN_QUIET_MS)
    expect(t.status).toBe('unknown')
    expect(t.evidence).toBe('not-listed')
    expect(t.endedAt).toBeUndefined()
    // listed again later: back to running
    expect(applyList(t, { id: 'a1', status: 'running' }, T0 + 300_000).status).toBe('running')
  })

  test('the runtime list can supply end evidence the events missed (a reload)', () => {
    expect(applyList(mk(), { id: 'a1', status: 'completed' }, T0 + 9000).status).toBe('completed')
    expect(applyList(mk(), { id: 'a1', status: 'failed' }, T0 + 9000).status).toBe('failed')
    expect(applyList(mk(), { id: 'a1', status: 'killed' }, T0 + 9000).status).toBe('canceled')
    expect(applyList(mk(), { id: 'a1', status: 'waiting' }, T0 + 9000).status).toBe('waiting')
    expect(applyList(mk(), { id: 'a1', status: 'idle' }, T0 + 9000).status).toBe('waiting')
  })

  test('the list never overrides richer end evidence, and a late list entry does not reopen an ended agent', () => {
    const ended = applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK }, T0 + 5, 'turn.complete')
    expect(applyList(ended, { id: 'a1', status: 'failed' }, T0 + 9)).toBe(ended)
    expect(applyList(ended, { id: 'a1', status: 'running' }, T0 + 9)).toBe(ended)
  })

  test('an agent-reported wait survives a list that says running', () => {
    const waiting = applyReport(mk(), { waiting_on: 'the build server' }, T0 + 10).task
    expect(waiting.status).toBe('waiting')
    expect(applyList(waiting, { id: 'a1', status: 'running' }, T0 + 20).status).toBe('waiting')
  })

  test('waiting time is tracked so active time excludes it', () => {
    const w = setStatus(mk(), 'waiting', 'agent-list' as never, T0 + 1000)
    const back = setStatus(w, 'running', 'activity', T0 + 6000)
    expect(back.waitedMs).toBe(5000)
  })
})

describe('measured work units', () => {
  const todos = (s: string[]) => s.map((status, i) => ({ content: `step ${i}`, status, activeForm: `Doing step ${i}` }))

  test('the native task list gives measured units and the current phase', () => {
    const t = applyTodos(mk(), todos(['completed', 'in_progress', 'pending', 'pending']), T0 + 10)
    expect(t.units).toEqual({ total: 4, done: 1, source: 'task-list' })
    expect(t.phase).toBe('Doing step 1')
    expect(progressOf(t)).toMatchObject({ basis: 'work-units', done: 1, total: 4, fraction: 0.25 })
    expect(progressOf(t).label).toMatch(/measured/)
  })

  test('refining the list before any progress is planning; growth after progress is a scope change', () => {
    let t = applyTodos(mk(), todos(['pending', 'pending']), T0 + 1)
    t = applyTodos(t, todos(['pending', 'pending', 'pending']), T0 + 2)
    expect(t.scopeChanges).toEqual([])
    t = applyTodos(t, todos(['completed', 'pending', 'pending']), T0 + 3)
    t = applyTodos(t, todos(['completed', 'pending', 'pending', 'pending', 'pending']), T0 + 4)
    expect(t.scopeChanges).toEqual(['work units 3 → 5'])
    expect(progressOf(t).note).toBe('scope changed')
  })

  test('an emptied list keeps the last measurement; junk is ignored', () => {
    const t = applyTodos(mk(), todos(['completed', 'pending']), T0 + 1)
    expect(applyTodos(t, [], T0 + 2).units).toEqual(t.units)
    expect(applyTodos(t, 'nope', T0 + 2)).toBe(t)
  })

  test('native Task tools are counted by id', () => {
    let t = applyNativeTask(mk(), 'TaskCreate', {}, 't1', T0 + 1)
    t = applyNativeTask(t, 'TaskCreate', {}, 't2', T0 + 2)
    t = applyNativeTask(t, 'TaskUpdate', { taskId: 't1', status: 'in_progress', activeForm: 'Scanning' }, undefined, T0 + 3)
    t = applyNativeTask(t, 'TaskUpdate', { taskId: 't1', status: 'completed' }, undefined, T0 + 4)
    expect(t.units).toEqual({ total: 2, done: 1, source: 'native-tasks' })
    t = applyNativeTask(t, 'TaskUpdate', { taskId: 't2', status: 'deleted' }, undefined, T0 + 5)
    expect(t.units).toEqual({ total: 1, done: 1, source: 'native-tasks' })
    expect(t.scopeChanges).toEqual(['work units 2 → 1'])
  })
})

describe('agent progress reports', () => {
  test('milestones: declare, complete, de-duplicate, and learn phase durations', () => {
    let t = applyReport(mk(), { milestones: ['inventory', 'read', 'report'] }, T0 + 1000).task
    expect(t.milestonesDeclared).toBe(true)
    t = applyReport(t, { done: 'inventory' }, T0 + 4000).task
    const dup = applyReport(t, { done: 'inventory' }, T0 + 5000)
    expect(dup.ack).toMatch(/already recorded/)
    expect(dup.task.milestoneDurations).toEqual([{ name: 'inventory', ms: 4000 }])
    expect(progressOf(t)).toMatchObject({ basis: 'milestones', done: 1, total: 3 })
    expect(progressOf(t).label).toMatch(/planned milestones/)
  })

  test('LIVE REGRESSION: a done that names no declared milestone is rejected with feedback and is not a scope change', () => {
    let t = applyReport(mk(), { milestones: ['Read math.js', 'Explain add()'] }, T0 + 1000).task
    const bad = applyReport(t, { done: '["Read math.js", "Explain add()"]' }, T0 + 2000)
    expect(bad.ack).toMatch(/not one you declared/)
    expect(bad.task.milestones.map(m => m.name)).toEqual(['Read math.js', 'Explain add()'])
    expect(bad.task.scopeChanges).toEqual([])
    t = applyReport(bad.task, { done: 'Read math.js' }, T0 + 3000).task
    expect(progressOf(t)).toMatchObject({ done: 1, total: 2 })
  })

  test('an undeclared milestone list is not a percentage', () => {
    const t = applyReport(mk(), { done: 'step one' }, T0 + 1000).task
    expect(t.milestonesDeclared).toBe(false)
    expect(progressOf(t)).toMatchObject({ basis: 'none', fraction: null, label: 'completion unknown' })
    expect(progressOf(t).note).toMatch(/total not declared/)
  })

  test('units: monotonic, clamped, and gated on a declared total', () => {
    expect(applyReport(mk(), { units_done: 3 }, T0).ack).toMatch(/units_total not declared/)
    let t = applyReport(mk(), { units_total: 10, units_done: 4 }, T0).task
    expect(t.units).toEqual({ total: 10, done: 4, source: 'agent-report' })
    const over = applyReport(t, { units_done: 99 }, T0 + 1)
    expect(over.task.units?.done).toBe(10)
    expect(over.ack).toMatch(/clamped/)
    t = applyReport(t, { units_done: 2 }, T0 + 2).task
    expect(t.scopeChanges.join()).toMatch(/units done decreased/)
  })

  test('waiting, blocked, retry and scope change are recorded and clearable', () => {
    let t = applyReport(mk(), { waiting_on: 'scout n1' }, T0 + 10).task
    expect(t.status).toBe('waiting')
    expect(t.waitingOn).toBe('scout n1')
    t = applyReport(t, { waiting_on: '' }, T0 + 20).task
    expect(t.status).toBe('running')
    expect(t.waitingOn).toBeUndefined()
    t = applyReport(t, { blocked: 'permission denied for Bash' }, T0 + 30).task
    expect(t.status).toBe('blocked')
    expect(isActive(t)).toBe(true)
    t = applyReport(t, { blocked: '' }, T0 + 40).task
    expect(t.status).toBe('running')
    t = applyReport(t, { retry: 'second try after timeout', scope_change: 'also covers tests/' }, T0 + 50).task
    expect(t.retries).toEqual(['second try after timeout'])
    expect(t.scopeChanges).toEqual(['also covers tests/'])
  })

  test('agent-written text is data: control characters and length are stripped', () => {
    expect(clean('a\u001b[31mb\nc\u0000d  e'.repeat(30), 40).length).toBeLessThanOrEqual(40)
    expect(clean('x\u0007y')).toBe('x y')
    const t = applyReport(mk(), { phase: 'p\u001b[2J'.repeat(40), milestones: 'not a list', units_total: -4, retry: 7 }, T0).task
    expect((t.phase ?? '').length).toBeLessThanOrEqual(40)
    expect(t.milestonesDeclared).toBe(false)
    expect(t.units).toBeUndefined()
    expect(t.retries).toEqual([])
  })

  test('replayed tool calls are recognized by id', () => {
    const a = firstSight(mk(), 'toolu_1')
    expect(a.first).toBe(true)
    expect(firstSight(a.task, 'toolu_1').first).toBe(false)
  })
})

describe('what counts as progress', () => {
  test('NEVER from elapsed time, activity or tool calls: a long busy agent with no basis is "completion unknown"', () => {
    let t = mk()
    for (let i = 0; i < 40; i++) t = toolEnded(toolStarted(t, 'Read', T0 + i * 1000), 'Read', T0 + i * 1000 + 500)
    const p = progressOf(t)
    expect(p.fraction).toBeNull()
    expect(p.basis).toBe('none')
    expect(p.label).toBe('completion unknown')
  })

  test('measured units outrank declared milestones; a finished agent with no basis shows an observed end only', () => {
    const t = applyReport(applyReport(mk(), { milestones: ['a', 'b'] }, T0).task, { units_total: 5, units_done: 1 }, T0).task
    expect(progressOf(t).basis).toBe('work-units')
    const ended = applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: 'x' }, T0 + 9, 'turn.complete')
    expect(progressOf(ended)).toMatchObject({ basis: 'terminal', fraction: 1 })
    const failed = applyTurnEnd(mk(), { turnId: 't', reason: 'error', isAborted: false, answer: '' }, T0 + 9, 'turn.complete')
    expect(progressOf(failed).fraction).toBeNull()
    expect(progressOf(applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'partial"') }, T0 + 9, 'turn.complete')).fraction).toBeNull()
  })

  test('a planned node that has not started is 0 and labeled so', () => {
    expect(progressOf(mk({ status: 'pending' }))).toMatchObject({ fraction: 0, label: 'not started' })
  })

  test('bars: never full unless complete, never empty once started, empty-dots when unknown', () => {
    expect(bar(1, 10)).toBe('[██████████]')
    expect(bar(0.99, 10)).toBe('[█████████░]')
    expect(bar(0.01, 10)).toBe('[█░░░░░░░░░]')
    expect(bar(0, 10)).toBe('[░░░░░░░░░░]')
    expect(bar(null, 6)).toBe('[······]')
  })
})

const wfWith = (nodes: RoutecraftPlanNode[], over: Partial<RoutecraftWorkflow> = {}): RoutecraftWorkflow => ({
  ...newWorkflow({ id: 'w1', title: 'investigate', category: 'deep', orchestrated: true, now: T0, turnId: 'turn1', nodes }),
  ...over,
})
const endMain = (wf: RoutecraftWorkflow, at = T0 + 9): RoutecraftWorkflow => ({
  ...wf,
  main: applyTurnEnd(wf.main, { turnId: 'm1', reason: 'answer', isAborted: false, answer: '' }, at, 'turn.complete'),
  endedAt: at,
})
const PLAN = planNodes(planRun('deep', 'Find the root cause of the intermittent deadlock and fix it', 2).helpers)

describe('plans, dependencies and workflow progress', () => {
  test('parallel scouts have no dependencies; the builder waits for both; the reviewer for all', () => {
    expect(PLAN.map(n => [n.role, n.deps])).toEqual([
      ['scout', []],
      ['scout', []],
      ['builder', ['n1', 'n2']],
      ['reviewer', ['n1', 'n2', 'n3']],
    ])
  })

  test('workflow progress counts planned milestones (tasks + synthesis), not time', () => {
    const wf = wfWith(PLAN)
    const s1 = { ...applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'answer', isAborted: false, answer: OK }, T0 + 5000, 'turn.complete') }
    const s2 = mk({ id: 's2', agentId: 's2', nodeId: 'n2' })
    const cards = deriveCards(wf, [s1, s2], () => 'sonnet')
    expect(cards.map(c => c.status)).toEqual(['completed', 'running', 'pending', 'pending'])
    const p = workflowProgress(wf, cards)
    expect(p).toMatchObject({ basis: 'planned-tasks', done: 1, total: 5 })
    expect(p.label).toMatch(/not time-weighted/)
    const done = workflowProgress(endMain(wf), cards)
    expect(done.done).toBe(2)
  })

  test('failed or partial tasks are not progress', () => {
    const wf = wfWith(PLAN)
    const failed = applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'error', isAborted: false, answer: '' }, T0 + 5, 'turn.complete')
    const partial = applyTurnEnd(mk({ id: 's2', agentId: 's2', nodeId: 'n2' }), { turnId: 'b', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'partial"') }, T0 + 5, 'turn.complete')
    expect(workflowProgress(wf, deriveCards(wf, [failed, partial], () => 'sonnet')).done).toBe(0)
  })

  test('LIVE REGRESSION: between turns the main card is waiting with no bar, not "ended" with a full one', () => {
    const wf = wfWith(PLAN)
    const turnOver = { ...wf, main: applyTurnEnd(wf.main, { turnId: 'm1', reason: 'answer', isAborted: false, answer: '' }, T0 + 5, 'turn.complete') }
    const tasks = [mk({ id: 's1', agentId: 's1', nodeId: 'n1' })]
    const waiting = mainCard(turnOver, tasks)
    expect(waiting.status).toBe('waiting')
    expect(progressOf(waiting).fraction).toBeNull()
    // once the workflow is over it is simply finished
    expect(mainCard(endMain(wfWith([])), []).status).toBe('completed')
    expect(mainCard(endMain(wfWith(PLAN)), []).status).toBe('completed')
  })

  test('with no plan the workflow says completion unknown', () => {
    const wf = wfWith([], { orchestrated: false })
    expect(workflowProgress(wf, deriveCards(wf, [mk()], () => 'sonnet'))).toMatchObject({ basis: 'none', fraction: null })
  })

  test('retry: a new agent takes over the node of a failed one; unplanned agents are separate cards', () => {
    const wf = wfWith(PLAN)
    const failed = applyTurnEnd(mk({ id: 'x1', agentId: 'x1', nodeId: 'n1' }), { turnId: 'a', reason: 'error', isAborted: false, answer: '' }, T0 + 5, 'turn.complete')
    const claim = claimNode(wf, [failed], 'scout')
    expect(claim).toEqual({ nodeId: 'n1', attempt: 2, supersedes: 'x1' })
    const retried = mk({ id: 'x2', agentId: 'x2', nodeId: 'n1', attempt: 2 })
    const cards = deriveCards(wf, [{ ...failed, supersededBy: 'x2' }, retried], () => 'sonnet')
    expect(cards.filter(c => c.nodeId === 'n1').map(c => c.id)).toEqual(['x2'])
    // the second scout node is still free; a third scout claims nothing
    expect(claimNode(wf, [failed, retried], 'scout')).toEqual({ nodeId: 'n2', attempt: 1 })
    const both = [retried, mk({ id: 'x3', agentId: 'x3', nodeId: 'n2' })]
    expect(claimNode(wf, both, 'scout')).toBeUndefined()
    expect(deriveCards(wf, [...both, mk({ id: 'adhoc', agentId: 'adhoc' })], () => 'sonnet').map(c => c.id)).toContain('adhoc')
  })

  test('nodes never started when the main turn ended are shown as dropped, not pending', () => {
    const wf = endMain(wfWith(PLAN))
    const cards = deriveCards(wf, [], () => 'sonnet')
    expect(cards.every(c => c.status === 'canceled' && c.virtual)).toBe(true)
    expect(cards[0]?.note).toMatch(/never started/)
  })
})

describe('remaining-time estimates: only from comparable completed runs', () => {
  const S = (...xs: number[]) => xs.map(x => x * 1000)

  test('fewer than 3 comparable runs: insufficient data', () => {
    expect(remainingFromSamples(S(30, 40), 10_000)).toMatchObject({ kind: 'none', reason: 'insufficient' })
    expect(remainingFromSamples(undefined, 0)).toMatchObject({ kind: 'none', reason: 'insufficient' })
  })

  test('3+ runs: a range of what comparable runs had left, conditional on time already spent', () => {
    const r = remainingFromSamples(S(30, 40, 60), 20_000)
    expect(r).toEqual({ kind: 'range', lo: 10_000, hi: 40_000, n: 3 })
    const fresh = remainingFromSamples(S(30, 40, 60), 0)
    expect(fresh).toMatchObject({ kind: 'range', lo: 30_000, hi: 60_000 })
  })

  test('already longer than nearly all comparable runs: no estimate rather than a made-up one', () => {
    expect(remainingFromSamples(S(30, 40, 60), 59_000)).toMatchObject({ kind: 'none', reason: 'overrun' })
    expect(remainingFromSamples(S(30, 40, 60), 90_000)).toMatchObject({ kind: 'none', reason: 'overrun' })
  })

  test('5+ runs use the middle half', () => {
    const r = remainingFromSamples(S(10, 20, 30, 40, 50, 60), 0)
    expect(r.kind).toBe('range')
    if (r.kind === 'range') {
      expect(r.lo).toBeGreaterThan(10_000)
      expect(r.hi).toBeLessThan(60_000)
    }
  })

  const perf = perfOf({ 'scout|sonnet': S(20, 30, 40), 'builder|sonnet': S(60, 80, 100), 'reviewer|sonnet': S(10, 20, 30) })

  test('a running task: elapsed time is spent only while active, waiting is excluded', () => {
    const t = mk({ startedAt: T0 - 30_000, waitedMs: 10_000 }) // 20s of active time
    expect(taskEta(t as never, perf, T0)).toMatchObject({ kind: 'range', lo: 10_000, hi: 20_000 })
  })

  test('no estimate while blocked, waiting, unknown, failed, or after a scope change', () => {
    expect(taskEta(mk({ status: 'blocked', blockedReason: 'x' }) as never, perf, T0)).toMatchObject({ kind: 'none', reason: 'blocked' })
    expect(taskEta(mk({ status: 'waiting', waitingOn: 'y' }) as never, perf, T0)).toMatchObject({ kind: 'none', reason: 'paused' })
    expect(taskEta(mk({ status: 'unknown' }) as never, perf, T0)).toMatchObject({ kind: 'none', reason: 'unknown' })
    expect(taskEta(mk({ scopeChanges: ['work units 3 → 5'] }) as never, perf, T0)).toMatchObject({ kind: 'none', reason: 'scope' })
  })

  test('remaining milestones add up when every one has history', () => {
    const withPhases = perfOf({ 'scout|sonnet': S(30, 40, 50), 'scout|sonnet|read': S(10, 12, 14), 'scout|sonnet|report': S(5, 6, 7) })
    const t = applyReport(mk({ startedAt: T0 }), { milestones: ['read', 'report'] }, T0).task
    const eta = taskEta(t as never, withPhases, T0 + 4000)
    expect(eta).toMatchObject({ kind: 'range', lo: 6000 + 5000, hi: 10_000 + 7000 })
    if (eta.kind === 'range') expect(eta.basis).toMatch(/milestone/)
  })

  test('OVERALL ETA follows the longest dependency chain: parallel branches take the max, sequential steps add', () => {
    const wf = wfWith(PLAN)
    // scouts n1 (started 5s ago) and n2 (started 25s ago) in parallel; builder then reviewer wait.
    const n1 = mk({ id: 's1', agentId: 's1', nodeId: 'n1', startedAt: T0 - 5000 })
    const n2 = mk({ id: 's2', agentId: 's2', nodeId: 'n2', startedAt: T0 - 25_000 })
    const cards = deriveCards(wf, [n1, n2], () => 'sonnet')
    const path = criticalPath(cards, perf, T0)
    // n1 has 15..35s left, n2 has 5..15s left (of 30,40 / ...): the slower branch (n1) gates the builder.
    expect(path.perCard['s1']).toMatchObject({ kind: 'range', lo: 15_000, hi: 35_000 })
    expect(path.perCard['s2']).toMatchObject({ kind: 'range', lo: 5_000, hi: 15_000 })
    const builder = path.perCard['node:n3']
    expect(builder).toMatchObject({ kind: 'range', lo: 15_000 + 60_000, hi: 35_000 + 100_000 })
    expect(path.overall).toMatchObject({ kind: 'range', lo: 15_000 + 60_000 + 10_000, hi: 35_000 + 100_000 + 30_000 })
    expect(path.chain).toEqual(['scout', 'builder', 'reviewer'])
  })

  test('one task without data makes the overall estimate "insufficient data", naming it', () => {
    const wf = wfWith(PLAN)
    const thin = perfOf({ 'scout|sonnet': S(20, 30, 40), 'builder|sonnet': S(60, 80, 100) }) // no reviewer history
    const path = criticalPath(deriveCards(wf, [mk({ id: 's1', agentId: 's1', nodeId: 'n1', startedAt: T0 }), mk({ id: 's2', agentId: 's2', nodeId: 'n2', startedAt: T0 })], () => 'sonnet'), thin, T0 + 1000)
    expect(path.overall).toMatchObject({ kind: 'none', reason: 'insufficient' })
    if (path.overall.kind === 'none') expect(path.overall.detail).toMatch(/reviewer/)
  })

  test('a failed dependency makes dependents unreachable, not "soon"', () => {
    const wf = wfWith(PLAN)
    const failed = applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'error', isAborted: false, answer: '' }, T0 + 5, 'turn.complete')
    const path = criticalPath(deriveCards(wf, [failed, mk({ id: 's2', agentId: 's2', nodeId: 'n2' })], () => 'sonnet'), perf, T0)
    expect(path.perCard['node:n3']).toMatchObject({ kind: 'none', reason: 'unreachable' })
    expect(path.overall.kind).toBe('none')
  })

  test('all tasks finished: done', () => {
    const wf = wfWith(PLAN.slice(0, 1))
    const ended = applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'answer', isAborted: false, answer: OK }, T0 + 5, 'turn.complete')
    expect(criticalPath(deriveCards(wf, [ended], () => 'sonnet'), perf, T0).overall).toEqual({ kind: 'done' })
  })

  test('card views never show a number the evidence does not support', () => {
    const wf = wfWith(PLAN)
    const cards = deriveCards(wf, [mk({ id: 's1', agentId: 's1', nodeId: 'n1', startedAt: T0 - 5000, lastActivityAt: T0 - 2000, lastActivity: 'tool Read' })], () => 'sonnet')
    const path = criticalPath(cards, perfOf({}), T0)
    const v = cardView(cards[0]!, T0, path)
    expect(v.progress.label).toBe('completion unknown')
    expect(v.eta).toMatch(/insufficient data/)
    expect(v.timing).toMatch(/elapsed 5s/)
    expect(v.timing).toMatch(/last activity 2s ago \(tool Read\)/)
  })
})

describe('narrow-panel presentation', () => {
  test('live cards are shown before waiting and finished ones, main first', () => {
    const wf = wfWith(PLAN)
    const done = applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'answer', isAborted: false, answer: OK }, T0 + 5, 'turn.complete')
    const live = mk({ id: 's2', agentId: 's2', nodeId: 'n2' })
    const cards = [mainCard(wf, [done, live]), ...deriveCards(wf, [done, live], () => 'sonnet')]
    // main, then the live helper, then the two waiting plan nodes, then the finished helper
    expect(displayOrder(cards).map(c => `${c.type === 'main session' ? 'main' : c.role}:${c.status}`)).toEqual(['main:running', 'scout:running', 'builder:pending', 'reviewer:pending', 'scout:completed'])
    expect(displayOrder(cards)[0]?.type).toBe('main session')
  })

  test('a finished card whose counted items are unfinished says so instead of implying all done', () => {
    const t = applyTurnEnd(applyReport(mk(), { milestones: ['a', 'b', 'c'], done: 'a' }, T0).task, { turnId: 'x', reason: 'answer', isAborted: false, answer: 'x' }, T0 + 9, 'turn.complete')
    expect(shortProgress(progressOf(t), true)).toBe('1/3 milestones, planned, ended early')
    expect(shortProgress(progressOf(t), false)).toBe('1/3 milestones, planned')
  })
})

describe('learning from finished runs', () => {
  const finished = (over: Partial<RoutecraftTask> = {}) => applyTurnEnd(mk({ startedAt: T0, ...over }), { turnId: 't', reason: 'answer', isAborted: false, answer: OK }, T0 + 30_000, 'turn.complete')

  test('a completed run becomes a comparable sample (active time only)', () => {
    const p = recordRun(perfOf({}), { ...finished({ waitedMs: 10_000 }) })
    expect(p.samples['scout|sonnet']).toEqual([20_000])
  })

  test('failed, canceled, partial, scope-changed and unreported-incomplete runs teach nothing', () => {
    const empty = perfOf({})
    expect(recordRun(empty, applyTurnEnd(mk(), { turnId: 't', reason: 'error', isAborted: false, answer: '' }, T0 + 9, 'turn.complete'))).toBe(empty)
    expect(recordRun(empty, applyTurnEnd(mk(), { turnId: 't', reason: 'aborted', isAborted: true, answer: '' }, T0 + 9, 'turn.complete'))).toBe(empty)
    expect(recordRun(empty, applyTurnEnd(mk(), { turnId: 't', reason: 'answer', isAborted: false, answer: OK.replace('done"', 'partial"') }, T0 + 9, 'turn.complete'))).toBe(empty)
    expect(recordRun(empty, finished({ scopeChanges: ['added tests'] }))).toBe(empty)
    expect(recordRun(empty, mk())).toBe(empty)
  })

  test('milestone durations are kept per phase and the store stays bounded', () => {
    let t = applyReport(mk({ startedAt: T0 }), { milestones: ['read', 'report'] }, T0).task
    t = applyReport(t, { done: 'read' }, T0 + 10_000).task
    t = applyReport(t, { done: 'report' }, T0 + 14_000).task
    const done = applyTurnEnd(t, { turnId: 't', reason: 'answer', isAborted: false, answer: OK }, T0 + 15_000, 'turn.complete')
    const p = recordRun(perfOf({}), done)
    expect(p.samples['scout|sonnet|read']).toEqual([10_000])
    expect(p.samples['scout|sonnet|report']).toEqual([4_000])
    let grown = perfOf({})
    for (let i = 0; i < 30; i++) grown = recordRun(grown, finished())
    expect(grown.samples['scout|sonnet']?.length).toBe(20)
  })

  test('malformed stored history is dropped', () => {
    expect(sanitizePerf({ samples: { 'scout|sonnet': [1000, 'x', -5, null, 2000], 'bad key': [1], '../etc|x': [2] } }).samples).toEqual({ 'scout|sonnet': [1000, 2000] })
    expect(sanitizePerf('junk')).toEqual({ v: 1, samples: {} })
  })
})

describe('formatting and parsing', () => {
  test('durations and ranges read naturally and never claim false precision', () => {
    expect(fmtDur(0)).toBe('0s')
    expect(fmtDur(42_000)).toBe('42s')
    expect(fmtDur(65_000)).toBe('1m 05s')
    expect(fmtDur(3_900_000)).toBe('1h 05m')
    expect(fmtRange(12_000, 27_000)).toBe('10s–25s')
    expect(fmtRange(61_000, 62_000)).toBe('~1m 00s')
    expect(fmtRange(61_000, 64_000)).toBe('1m 00s–1m 05s')
    expect(fmtRange(100, 2000)).toBe('under 5s')
  })

  test('result parsing', () => {
    expect(parseResult('nothing here')).toBeUndefined()
    expect(parseResult(OK)?.changedFiles).toEqual(['a.ts'])
    expect(parseResult('ROUTECRAFT_RESULT {broken')).toBeUndefined()
  })
})

describe('LIVE REGRESSIONS (desktop pane, 2026-10-09)', () => {
  const S = (...xs: number[]) => xs.map(x => x * 1000)
  const say = (status: string) => `x\nROUTECRAFT_RESULT {"status":"${status}","changed_files":[],"checks":[],"unresolved":["add() not found"]}`

  test('one card per agent: a racing second card for the same agent is dropped, the first kept', () => {
    const spawned = mk({ id: 'c1', agentId: 'ag', name: 'Read LocalNook README' })
    const seen = mk({ id: 'c2', agentId: 'ag', name: 'routecraft:scout', evidence: 'SubagentStart' })
    const other = mk({ id: 'c3', agentId: 'ag2' })
    expect(pruneTasks([spawned, seen, other]).map(t => t.id)).toEqual(['c1', 'c3'])
  })

  test('a helper that ended blocked or partial has nothing left to run: no "running long" estimate', () => {
    const perf = perfOf({ 'scout|sonnet': S(20, 30, 40) })
    const endAs = (status: string) => applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1', startedAt: T0 - 600_000 }), { turnId: 'a', reason: 'answer', isAborted: false, answer: say(status) }, T0 - 500_000, 'turn.complete')
    // Live: "tasks: 2 completed" yet "left: no estimate (running long)" ten minutes after both had ended.
    const partial = endAs('partial')
    expect(partial).toMatchObject({ status: 'completed', outcome: 'partial' })
    expect(taskEta({ ...partial, deps: [] }, perf, T0)).toMatchObject({ kind: 'none', reason: 'unreachable', detail: 'ended partial' })
    const blocked = endAs('blocked')
    expect(blocked).toMatchObject({ status: 'blocked', outcome: 'blocked' })
    expect(taskEta({ ...blocked, deps: [] }, perf, T0)).toMatchObject({ kind: 'none', reason: 'unreachable' })
    const wf = endMain(wfWith(PLAN.slice(0, 1)))
    for (const t of [partial, blocked]) {
      const path = criticalPath(deriveCards(wf, [t], () => 'sonnet'), perf, T0)
      expect(path.overall).toEqual({ kind: 'done' })
      expect(JSON.stringify(path)).not.toMatch(/running longer/)
    }
  })

  test('a step that depends on a helper that ended partial cannot finish on schedule', () => {
    const perf = perfOf({ 'scout|sonnet': S(20, 30, 40), 'builder|sonnet': S(60, 80, 100), 'reviewer|sonnet': S(10, 20, 30) })
    const wf = wfWith(PLAN)
    const partial = applyTurnEnd(mk({ id: 's1', agentId: 's1', nodeId: 'n1' }), { turnId: 'a', reason: 'answer', isAborted: false, answer: say('partial') }, T0 + 5, 'turn.complete')
    const path = criticalPath(deriveCards(wf, [partial], () => 'sonnet'), perf, T0 + 10)
    expect(path.overall).toMatchObject({ kind: 'none', reason: 'unreachable' })
    expect((path.overall as { detail: string }).detail).toMatch(/ended partial/)
  })

  test('an unplanned workflow that has ended reports its observed end, not "completion unknown"', () => {
    const wf = endMain(wfWith([], { orchestrated: false }))
    const done = (id: string) => applyTurnEnd(mk({ id, agentId: id }), { turnId: id, reason: 'answer', isAborted: false, answer: 'ok' }, T0 + 5, 'turn.complete')
    const all = workflowProgress(wf, deriveCards(wf, [done('a'), done('b')], () => 'sonnet'))
    expect(all).toMatchObject({ basis: 'terminal', fraction: 1, label: 'ended · all 2 tasks completed · main completed' })
    const blocked = applyTurnEnd(mk({ id: 'c', agentId: 'c' }), { turnId: 'c', reason: 'answer', isAborted: false, answer: say('blocked') }, T0 + 5, 'turn.complete')
    const mixed = workflowProgress(wf, deriveCards(wf, [done('a'), blocked], () => 'sonnet'))
    expect(mixed).toMatchObject({ basis: 'terminal', fraction: null, label: 'ended · 1 of 2 tasks succeeded · main completed' })
    // Still running, no plan: there is nothing to count, so it stays unknown.
    const open = wfWith([], { orchestrated: false })
    expect(workflowProgress(open, deriveCards(open, [mk()], () => 'sonnet')).fraction).toBeNull()
  })

  test('the main session is not labeled "not-reported": only helpers are asked for a report', () => {
    const wf = endMain(wfWith([], { orchestrated: false }))
    expect(wf.main.outcome).toBe('not-reported')
    const card = mainCard(wf, [])
    expect(card.outcome).toBeUndefined()
    expect(card.note ?? '').not.toMatch(/final report/)
    expect(card.status).toBe('completed')
  })
})

