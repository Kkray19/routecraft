import { describe, expect } from 'claude-code/testing'

import { BAND, PANE, boot, it, spawnInput, state, stub, turn, world } from './harness'

/* eslint-disable @typescript-eslint/no-explicit-any */
const run = async ($: any, args: string) => (await $.command.run({ command: 'route', args })).text as string
const json = async ($: any) => JSON.parse(await run($, 'progress json'))
const spawn = (over: Record<string, unknown> = {}) => spawnInput({ subagentType: 'Explore', description: 'find add', prompt: 'find where add is defined', ...over }) as any
const end = ($: any, agentId: string, over: Record<string, unknown> = {}) =>
  $.turn.complete({ turnId: `end-${agentId}-${Math.random()}`, agentId, answer: 'It is defined at line 1.', durationMs: 7000, isAborted: false, reason: 'answer', ...over })
const todos = (...s: string[]) => s.map((status, i) => ({ content: `step ${i}`, status, activeForm: `Doing step ${i}` }))
const sec = (n: number) => n * 1000
const OK = 'ROUTECRAFT_RESULT {"status":"done","changed_files":[],"checks":[],"unresolved":[]}'

describe('REGRESSION: agents that finish are completed, not unknown', () => {
  it('a Claude-requested agent that ends with no final report is completed with its evidence shown', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'running', origin: 'claude', type: 'Explore' })
    await end($, out.agentId)
    const [h] = await state($, 'helpers')
    expect(h).toMatchObject({ status: 'completed', outcome: 'not-reported', evidence: 'turn.complete' })
    expect(w.logs.join('\n')).toMatch(/ended completed \(not-reported\) · evidence turn.complete/)
    const text = await run($, 'progress')
    expect((await json($)).tasks.map((t: any) => t.status)).toEqual(['completed'])
    expect(text).toMatch(/✓ Explore/)
    expect(text).not.toMatch(/\? Explore|status unknown/)
  })

  it('duplicate end events are idempotent: one record, one log line, one learned sample', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    const ev = { turnId: 'same-turn', agentId: out.agentId, answer: 'x', durationMs: 5, isAborted: false, reason: 'answer' }
    await $.turn.complete(ev)
    await $.turn.complete(ev)
    await $.classic.SubagentStop({ agent_id: out.agentId, agent_type: 'Explore', stop_hook_active: false, agent_transcript_path: '/x', last_assistant_message: 'x' })
    expect((await state($, 'helpers'))[0].turns).toBe(1)
    expect(w.logs.filter(l => /ended completed/.test(l)).length).toBe(1)
  })

  it('the native SubagentStart opens a card that the spawn then fills in, never a second one', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await $.classic.SubagentStart({ agent_id: 'agent-1', agent_type: 'Explore' })
    expect((await state($, 'helpers')).map((h: any) => h.evidence)).toEqual(['SubagentStart'])
    await $.agent.spawn(spawn({ description: 'find add' }))
    const hs = await state($, 'helpers')
    expect(hs.length).toBe(1)
    expect(hs[0]).toMatchObject({ agentId: 'agent-1', name: 'find add', status: 'running' })
  })

  it('LIVE REGRESSION: SubagentStart racing the spawn never leaves two cards for one agent', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await Promise.all([$.agent.spawn(spawn({ description: 'Read LocalNook README' })), $.classic.SubagentStart({ agent_id: 'agent-1', agent_type: 'Explore' })])
    await $.classic.SubagentStart({ agent_id: 'agent-1', agent_type: 'Explore' })
    const hs = await state($, 'helpers')
    expect(hs.length).toBe(1)
    expect(hs[0]).toMatchObject({ agentId: 'agent-1', name: 'Read LocalNook README' })
  })

  it('SubagentStop alone is enough evidence that an agent finished', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    await $.classic.SubagentStop({ agent_id: out.agentId, agent_type: 'Explore', stop_hook_active: false, agent_transcript_path: '/x', last_assistant_message: 'All done.' })
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'completed', evidence: 'SubagentStop' })
  })

  it('the engine and a RouteCraft helper that reported are both read; a failed report is a failure', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const a = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: look' }))
    await end($, a.agentId, { answer: `ok\n${OK.replace('done', 'failed')}` })
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'failed', outcome: 'failed' })
  })
})

describe('missing activity never completes or fails an agent', () => {
  it('quiet and absent from the list for a long time becomes an explicit unknown, not completed or failed, and recovers', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await $.agent.spawn(spawn())
    await clock.advance(sec(10))
    expect((await state($, 'helpers'))[0].status).toBe('running')
    await clock.advance(sec(130))
    const [h] = await state($, 'helpers')
    expect(h).toMatchObject({ status: 'unknown', evidence: 'not-listed' })
    expect(h.endedAt).toBeUndefined()
    expect(h.status === 'completed' || h.status === 'failed').toBe(false)
    w.agentList = [{ id: 'agent-1', status: 'running' }]
    await clock.advance(sec(6))
    expect((await state($, 'helpers'))[0].status).toBe('running')
  })

  it('an agent still showing activity stays running even when the list does not mention it', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    for (let i = 0; i < 6; i++) {
      await clock.advance(sec(30))
      await $.tool.call({ tool: 'Read', file_path: '/x', agentId: out.agentId, tool_use_id: `r${i}` } as any)
    }
    expect((await state($, 'helpers'))[0].status).toBe('running')
  })

  it('the runtime list supplies end evidence when events were missed', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await $.agent.spawn(spawn())
    w.agentList = [{ id: 'agent-1', status: 'completed' }]
    await clock.advance(sec(6))
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'completed', evidence: 'agent.list' })
  })

  it('a reload keeps cards, notes the gap, and lets the list settle them', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await $.agent.spawn(spawn())
    await boot($)
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'running', reloaded: true })
    expect(await run($, 'progress')).toMatch(/mod reloaded while it ran/)
    w.agentList = [{ id: 'agent-1', status: 'failed' }]
    await clock.advance(sec(6))
    expect((await state($, 'helpers'))[0].status).toBe('failed')
  })

  it('new activity after an end reopens the card as resumed', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    await end($, out.agentId)
    await $.tool.call({ tool: 'Read', file_path: '/x', agentId: out.agentId, tool_use_id: 'again' } as any)
    expect((await state($, 'helpers'))[0]).toMatchObject({ status: 'running', resumed: true })
  })
})

describe('activity and permissions', () => {
  it('records the tool in flight and time since last activity without touching the call', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    await $.tool.call({ tool: 'Read', file_path: '/x', agentId: out.agentId, tool_use_id: 'r1' } as any)
    expect((await state($, 'helpers'))[0]).toMatchObject({ lastActivity: 'tool Read finished' })
    expect((await state($, 'helpers'))[0].inFlight).toBeUndefined()
    await clock.advance(sec(30))
    w.agentList = [{ id: 'agent-1', status: 'running' }]
    const snap = await json($)
    expect(snap.tasks[0].sinceActivityMs).toBeGreaterThanOrEqual(sec(29))
    expect(snap.tasks[0].sinceActivityMs).toBeLessThanOrEqual(sec(31))
    expect(w.toolCalls).toEqual(['Read'])
  })

  it('a native permission denial stays effective for an agent: no replay, nothing recorded as work', async ($, on) => {
    const w = world({ denyTools: true })
    stub(on, w)
    await boot($)
    const out = await $.agent.spawn(spawn())
    const r = await $.tool.call({ tool: 'TodoWrite', todos: todos('completed', 'pending'), agentId: out.agentId, tool_use_id: 'w1' } as any)
    expect(r.deny).toMatch(/Permission denied/)
    expect(w.toolCalls).toEqual(['TodoWrite'])
    const [h] = await state($, 'helpers')
    expect(h.units).toBeUndefined()
    expect(h.inFlight).toBeUndefined()
  })
})

describe('progress is only what was counted', () => {
  it('the native task list gives measured work units; an agent with no basis stays "completion unknown" however long it runs', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    const a = await $.agent.spawn(spawn({ description: 'with a list' }))
    const b = await $.agent.spawn(spawn({ description: 'no list' }))
    await $.tool.call({ tool: 'TodoWrite', todos: todos('completed', 'in_progress', 'pending', 'pending'), agentId: a.agentId, tool_use_id: 'w1' } as any)
    w.agentList = [{ id: a.agentId, status: 'running' }, { id: b.agentId, status: 'running' }]
    await clock.advance(sec(600))
    const snap = await json($)
    const [ta, tb] = snap.tasks
    expect(ta.progress).toMatchObject({ basis: 'work-units', done: 1, total: 4, fraction: 0.25 })
    expect(ta.phase).toBe('Doing step 1')
    expect(tb.progress).toMatchObject({ basis: 'none', fraction: null, label: 'completion unknown' })
    // ten minutes of runtime, tool use and tokens moved nothing:
    expect(tb.elapsedMs).toBeGreaterThanOrEqual(sec(600))
    expect(await run($, 'progress')).toMatch(/completion unknown/)
  })

  it('native Task tools are counted by the ids their results return', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const a = await $.agent.spawn(spawn())
    const call = (input: Record<string, unknown>, id: string) => $.tool.call({ agentId: a.agentId, tool_use_id: id, ...input } as any)
    w.toolResult = { task: { id: 't1', subject: 'first' } }
    await call({ tool: 'TaskCreate', subject: 'first', description: 'd' }, 'c1')
    w.toolResult = { task: { id: 't2', subject: 'second' } }
    await call({ tool: 'TaskCreate', subject: 'second', description: 'd' }, 'c2')
    w.toolResult = { success: true }
    await call({ tool: 'TaskUpdate', taskId: 't1', status: 'completed' }, 'u1')
    await call({ tool: 'TaskUpdate', taskId: 't1', status: 'completed' }, 'u1') // a replayed call is not counted twice
    expect((await state($, 'helpers'))[0].units).toEqual({ total: 2, done: 1, source: 'native-tasks' })
    await call({ tool: 'TaskUpdate', taskId: 't2', status: 'deleted' }, 'u2')
    const [h] = await state($, 'helpers')
    expect(h.units).toEqual({ total: 1, done: 1, source: 'native-tasks' })
    expect(h.scopeChanges).toEqual(['work units 2 → 1'])
  })

  it('the reporting tool: milestones, units, waits, blocks, retries and scope changes; duplicates and strangers are safe', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    expect(w.toolsRegistered).toContain('progress')
    const a = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: look' }))
    const call = (args: Record<string, unknown>, id: string, who: { agentId?: string } = { agentId: a.agentId }) =>
      $.tool.call({ tool: 'mcp__routecraft__progress', ...who, tool_use_id: id, ...args } as any)
    expect((await call({ milestones: ['inventory', 'read', 'report'] }, 'p1')).result).toMatch(/3 milestones declared/)
    expect((await call({ done: 'inventory', phase: 'reading' }, 'p2')).result).toMatch(/milestone "inventory" done/)
    expect((await call({ done: 'inventory' }, 'p2')).result).toMatch(/already recorded/)
    let snap = await json($)
    expect(snap.tasks[0].progress).toMatchObject({ basis: 'milestones', done: 1, total: 3 })
    expect(snap.tasks[0].progress.label).toMatch(/not equal-sized/)

    expect((await call({ waiting_on: 'the build' }, 'p3')).result).toMatch(/waiting on/)
    snap = await json($)
    expect(snap.tasks[0]).toMatchObject({ status: 'waiting', waitingOn: 'the build' })
    expect(snap.tasks[0].remaining.kind).toBe('none')
    await call({ waiting_on: '', blocked: 'needs a decision' }, 'p4')
    expect((await json($)).tasks[0]).toMatchObject({ status: 'blocked', blocked: 'needs a decision' })
    await call({ blocked: '', retry: 'second attempt', scope_change: 'also covers tests/' }, 'p5')
    snap = await json($)
    expect(snap.tasks[0]).toMatchObject({ status: 'running', retries: ['second attempt'], scopeChanges: ['also covers tests/'] })

    expect((await call({ units_done: 3 }, 'p6')).result).toMatch(/units_total not declared/)
    await call({ units_total: 5, units_done: 99 }, 'p7')
    expect((await json($)).tasks[0].units).toMatchObject({ total: 5, done: 5, source: 'agent-report' })

    expect((await call({ phase: 'x' }, 'p8', { agentId: 'agent-unknown' })).result).toMatch(/not tracked/)
    // the main session has its own card in the workflow, so its report is recorded there
    expect((await call({ phase: 'checking', done: 'a' }, 'p9', {})).result).toMatch(/recorded/)
    expect((await state($, 'workflow')).main.phase).toBe('checking')
  })

  it('a report with no workflow to attach to says so and records nothing', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const r = await $.tool.call({ tool: 'mcp__routecraft__progress', tool_use_id: 'n1', phase: 'x' } as any)
    expect(r.result).toMatch(/not tracked/)
    expect(await state($, 'workflow')).toBe(null)
  })

  it('agent-written text cannot inject control sequences into the dashboard', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const a = await $.agent.spawn(spawn())
    await $.tool.call({ tool: 'mcp__routecraft__progress', agentId: a.agentId, tool_use_id: 'x', phase: 'ok\u001b[2J\u0007evil', waiting_on: 'a'.repeat(500) } as any)
    const [h] = await state($, 'helpers')
    expect(/[\u0000-\u001f]/.test(h.phase)).toBe(false)
    expect(h.waitingOn.length).toBeLessThanOrEqual(80)
  })
})

describe('a planned workflow: dependencies, the longest chain, learning from comparable runs', () => {
  const PERF = {
    v: 1,
    samples: {
      'scout|sonnet': [sec(20), sec(30), sec(40)],
      'builder|opus': [sec(60), sec(80), sec(100)],
      'reviewer|opus': [sec(10), sec(20), sec(30)],
    },
  }
  const PLANNED = 'run Find the root cause of the intermittent deadlock and fix it'

  async function startRun($: any, w: any, clock: any) {
    await run($, PLANNED)
    await clock.advance(1)
    await $.turn.start({ text: 'x', turnId: 'wf1' })
  }
  const builderPrompt = 'OBJECTIVE: fix it\nOWNED FILES: src/scheduler.ts'

  it('shows pending tasks, planned-milestone progress, and an ETA that follows the longest dependency chain', async ($, on) => {
    const w = world()
    w.store.set('perf', PERF)
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const wf = await state($, 'workflow')
    expect(wf.orchestrated).toBe(true)
    expect(wf.nodes.map((n: any) => [n.role, n.deps])).toEqual([['scout', []], ['scout', []], ['builder', ['n1', 'n2']], ['reviewer', ['n1', 'n2', 'n3']]])

    await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: map the code', description: 'map code' }))
    await clock.advance(sec(5))
    await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: find risks', description: 'find risks' }))
    w.agentList = [{ id: 'agent-1', status: 'running' }, { id: 'agent-2', status: 'running' }]
    await clock.advance(sec(5)) // scout 1 has 10s of active time, scout 2 has 5s

    const snap = await json($)
    expect(snap.workflow.progress).toMatchObject({ basis: 'planned-tasks', done: 0, total: 5 })
    expect(snap.workflow.counts).toMatchObject({ running: 2, pending: 2 })
    expect(snap.tasks.map((t: any) => t.status)).toEqual(['running', 'running', 'pending', 'pending'])
    // scout 1: 10s done of [20,30,40] -> 10..30s left; scout 2: 5s done -> 15..35s left. The slower branch gates the builder.
    expect(snap.tasks[0].remaining).toMatchObject({ kind: 'range', lo: sec(10), hi: sec(30) })
    expect(snap.tasks[1].remaining).toMatchObject({ kind: 'range', lo: sec(15), hi: sec(35) })
    expect(snap.tasks[2].remaining).toMatchObject({ kind: 'range', lo: sec(15) + sec(60), hi: sec(35) + sec(100) })
    expect(snap.workflow.remaining).toMatchObject({ kind: 'range', lo: sec(15 + 60 + 10), hi: sec(35 + 100 + 30) })
    expect(snap.workflow.longestChain).toEqual(['scout', 'builder', 'reviewer'])
    expect(snap.tasks[2].dependsOn).toEqual(['n1', 'n2'])
    expect(await run($, 'progress')).toMatch(/helpers only; main-session synthesis not included/)
  })

  it('runs to the end: progress counts finished milestones, learned durations accrue, the stored snapshot holds no names', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const s1 = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: map', description: 'SECRET-NAME one' }))
    const s2 = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: risks', description: 'SECRET-NAME two' }))
    w.agentList = [{ id: s1.agentId, status: 'running' }, { id: s2.agentId, status: 'running' }]
    await clock.advance(sec(25))
    await end($, s1.agentId, { answer: OK })
    expect((await json($)).workflow.progress).toMatchObject({ done: 1, total: 5 })
    await end($, s2.agentId, { answer: OK })
    const b = await $.agent.spawn(spawn({ subagentType: 'routecraft:builder', prompt: builderPrompt, description: 'fix' }))
    await clock.advance(sec(40))
    await end($, b.agentId, { answer: OK })
    const r = await $.agent.spawn(spawn({ subagentType: 'routecraft:reviewer', prompt: 'OBJECTIVE: review', description: 'review' }))
    await clock.advance(sec(10))
    await end($, r.agentId, { answer: OK })
    expect((await json($)).workflow.progress).toMatchObject({ done: 4, total: 5 })
    // the main turn's synthesis is the fifth planned milestone
    await $.turn.complete({ turnId: 'wf1', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' })
    expect((await json($)).workflow.ended).toBe(false) // nothing has moved for less than the settle period
    await clock.advance(sec(10))
    const snap = await json($)
    expect(snap.workflow).toMatchObject({ ended: true, mainSession: 'finished', remaining: { kind: 'done' } })
    expect(snap.workflow.progress).toMatchObject({ done: 5, total: 5, fraction: 1 })

    const perf = w.store.get('perf') as any
    expect(perf.samples['scout|sonnet'].length).toBe(2)
    // a handoff that classifies as engineering runs the builder on sonnet, and that is the key it learns under
    expect(perf.samples['builder|sonnet']).toEqual([sec(40)])
    const stored = JSON.stringify(w.store.get('wf:last'))
    expect(stored).toMatch(/scout/)
    expect(stored).not.toMatch(/SECRET-NAME|deadlock|OWNED|scheduler/)
    expect(await run($, 'progress last')).toMatch(/Last finished workflow/)
  })

  it('three comparable runs later the same task gets a range; before that it says insufficient data', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't0')
    let scout = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: look', description: 'look 0' }))
    w.agentList = [{ id: scout.agentId, status: 'running' }]
    await clock.advance(sec(5))
    expect((await json($)).tasks[0].remaining).toMatchObject({ kind: 'none', reason: 'insufficient' })
    await end($, scout.agentId, { answer: OK })
    for (const [i, d] of [[1, 30], [2, 40], [3, 20]] as const) {
      scout = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: look', description: `look ${i}` }))
      w.agentList = [{ id: scout.agentId, status: 'running' }]
      await clock.advance(sec(d))
      await end($, scout.agentId, { answer: OK })
    }
    const fourth = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: look', description: 'look 4' }))
    w.agentList = [{ id: fourth.agentId, status: 'running' }]
    await clock.advance(sec(10))
    const snap = await json($)
    const current = snap.tasks.find((t: any) => t.id === fourth.agentId)
    // samples: 5s, 30s, 40s, 20s; 10s elapsed -> longer runs left 10, 20, 30 -> 10..30s
    expect(current.remaining).toMatchObject({ kind: 'range', lo: sec(10), hi: sec(30), n: 4 })
    expect(current.progress.fraction).toBeNull()
  })

  it('failures, cancellations, retries, unplanned agents and dropped plans are shown as such', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const a = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: one' }))
    await clock.advance(sec(3))
    await end($, a.agentId, { reason: 'error', answer: '' })
    const b = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: one again' }))
    let snap = await json($)
    const retried = snap.tasks.find((t: any) => t.id === b.agentId)
    expect(retried).toMatchObject({ attempt: 2, status: 'running' })
    expect(retried.retries[0]).toMatch(/attempt 2/)
    expect(snap.tasks.filter((t: any) => t.attempt === 1 && t.status === 'failed').length).toBe(0) // superseded by the retry
    // a failed dependency would block the builder; here n1 is retried, so it is not unreachable:
    await end($, b.agentId, { isAborted: true, reason: 'aborted' })
    snap = await json($)
    expect(snap.tasks.find((t: any) => t.id === b.agentId).status).toBe('canceled')
    expect(snap.workflow.progress.done).toBe(0)
    expect(snap.tasks.find((t: any) => t.role === 'builder').remaining).toMatchObject({ kind: 'none', reason: 'unreachable' })
    // an agent the plan never mentioned
    await $.agent.spawn(spawn({ subagentType: 'Explore', description: 'extra' }))
    expect((await json($)).workflow.scopeChanges.join()).toMatch(/unplanned Explore added/)
    // the main turn ends before the builder and reviewer ever started
    w.agentList = [{ id: 'agent-3', status: 'running' }]
    await $.turn.complete({ turnId: 'wf1', answer: 'stopping', durationMs: 1, isAborted: false, reason: 'answer' })
    snap = await json($)
    expect(snap.workflow.ended).toBe(false) // a helper is still alive
    await end($, 'agent-3', { answer: 'ok' })
    await clock.advance(sec(10))
    snap = await json($)
    expect(snap.workflow.ended).toBe(true)
    const dropped = snap.tasks.filter((t: any) => t.status === 'canceled' && t.evidence === 'plan')
    expect(dropped.map((t: any) => t.role).sort()).toEqual(['builder', 'reviewer', 'scout'])
    expect(snap.workflow.scopeChanges.join()).toMatch(/planned builder was never started/)
    expect(snap.workflow.scopeChanges.join()).toMatch(/planned scout was never started/)
  })

  it('LIVE REGRESSION: two helpers spawned at the same instant claim two different plan nodes', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const [a, b] = await Promise.all([
      $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: reads math.js', description: 'one' })),
      $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: reads math.test.js', description: 'two' })),
    ])
    const helpers = await state($, 'helpers')
    expect(helpers.map((h: any) => h.nodeId).sort()).toEqual(['n1', 'n2'])
    const snap = await json($)
    expect(snap.workflow.counts).toMatchObject({ running: 2, pending: 2 }) // builder and reviewer still pending, no phantom third scout
    expect(snap.tasks.filter((t: any) => t.role === 'scout').length).toBe(2)
    expect(snap.workflow.scopeChanges).toEqual([])
    expect(a.agentId).not.toBe(b.agentId)
  })

  it('LIVE REGRESSION: helpers spawned in follow-up turns still claim the plan; pending nodes are not dropped while helpers run', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const s1 = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: map' }))
    const s2 = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: risks' }))
    w.agentList = [{ id: s1.agentId, status: 'running' }, { id: s2.agentId, status: 'running' }]
    // the first main turn ends right after dispatching ("both scouts are running")
    await $.turn.complete({ turnId: 'wf1', answer: 'dispatched', durationMs: 1, isAborted: false, reason: 'answer' })
    let snap = await json($)
    expect(snap.workflow.mainSession).toBe('turn ended; waiting on helpers')
    expect(snap.workflow.ended).toBe(false)
    expect(snap.workflow.progress).toMatchObject({ done: 0, total: 5 }) // synthesis is not done: the workflow is not over
    expect(snap.tasks.filter((t: any) => t.status === 'pending').map((t: any) => t.role)).toEqual(['builder', 'reviewer'])
    await end($, s1.agentId, { answer: OK })
    await end($, s2.agentId, { answer: OK })
    await clock.advance(sec(3))
    expect((await json($)).workflow.ended).toBe(false) // still inside the quiet period: a notification may start the next turn
    // the scouts' notifications start a follow-up turn; the model dispatches the builder in it
    await $.turn.start({ text: '', turnId: 'wf2' })
    const b = await $.agent.spawn(spawn({ subagentType: 'routecraft:builder', prompt: builderPrompt, description: 'fix' }))
    snap = await json($)
    const builder = snap.tasks.find((t: any) => t.id === b.agentId)
    expect(builder).toMatchObject({ status: 'running' })
    expect(snap.tasks.filter((t: any) => t.role === 'builder').length).toBe(1) // claimed n3, not an extra card
    expect(snap.workflow.scopeChanges).toEqual([])
    expect((await state($, 'helpers')).find((h: any) => h.id === b.agentId)).toMatchObject({ origin: 'orchestrated', nodeId: 'n3' })
    await end($, b.agentId, { answer: OK })
    await $.turn.complete({ turnId: 'wf2', answer: 'built', durationMs: 1, isAborted: false, reason: 'answer' })
    await clock.advance(sec(10))
    snap = await json($)
    expect(snap.workflow.ended).toBe(true)
    expect(snap.workflow.scopeChanges.join()).toMatch(/planned reviewer was never started/)
    expect(snap.workflow.progress).toMatchObject({ done: 4, total: 5 }) // 3 tasks + synthesis; the reviewer never ran
  })

  it('a session ending records the workflow as it stands instead of losing it', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const s1 = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: map' }))
    w.agentList = [{ id: s1.agentId, status: 'running' }]
    await $.turn.complete({ turnId: 'wf1', answer: 'dispatched', durationMs: 1, isAborted: false, reason: 'answer' })
    await $.session.end({ reason: 'other', sessionId: 'sess-1', resume: { id: 'sess-1' } } as any)
    const last = w.store.get('wf:last') as any
    expect(last.orchestrated).toBe(true)
    expect(last.tasks.map((t: any) => [t.role, t.status])).toEqual([['scout', 'running'], ['scout', 'canceled'], ['builder', 'canceled'], ['reviewer', 'canceled']])
  })

  it('interrupting the main turn leaves running helpers alone and ends the workflow only when they end', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await startRun($, w, clock)
    const a = await $.agent.spawn(spawn({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: one' }))
    w.agentList = [{ id: a.agentId, status: 'running' }]
    await $.turn.complete({ turnId: 'wf1', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
    let snap = await json($)
    expect(snap.workflow.mainSession).toBe('canceled; helpers still running')
    expect(snap.workflow.ended).toBe(false)
    expect(snap.tasks.find((t: any) => t.id === a.agentId).status).toBe('running')
    await end($, a.agentId, { isAborted: true, reason: 'aborted' })
    await clock.advance(sec(10))
    snap = await json($)
    expect(snap.workflow.ended).toBe(true)
    expect(snap.workflow.progress.done).toBe(0)
    expect(w.store.get('perf')).toBeUndefined() // canceled runs teach nothing
  })
})

describe('local refresh, off mode, narrow layouts', () => {
  it('refreshing the dashboard never calls a model', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    await $.agent.spawn(spawn())
    w.agentList = [{ id: 'agent-1', status: 'running' }]
    await clock.advance(sec(90))
    await run($, 'progress')
    expect(w.modelCalls).toBe(0)
  })

  it('off mode records nothing: no cards, no workflow, the reporting tool says so', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await run($, 'mode off')
    const out = await $.agent.spawn(spawn())
    expect(out.agentId).toBeDefined()
    expect(await state($, 'helpers')).toEqual([])
    expect(await state($, 'workflow')).toBe(null)
    const r = await $.tool.call({ tool: 'mcp__routecraft__progress', agentId: out.agentId, phase: 'x', tool_use_id: 'o1' } as any)
    expect(r.result).toMatch(/RouteCraft is off/)
  })

  it('the pane shows the workflow and expandable cards on both surfaces, and narrow widths stay readable', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const a = await $.agent.spawn(spawn({ description: 'find add' }))
    await $.tool.call({ tool: 'TodoWrite', todos: todos('completed', 'in_progress', 'pending', 'pending'), agentId: a.agentId, tool_use_id: 'w1' } as any)
    for (const surface of ['terminal', 'desktop'] as const) {
      for (const columns of [100, 40]) {
        const ui = await $.ui.mount({ ...PANE(columns), surface } as any)
        await ui.press({ key: 'rc-collapse-all' })
        expect(await ui.find({ type: 'Text', text: /1\/4 units, measured/ })).toBeDefined()
        expect(await ui.find({ type: 'Text', text: /completion unknown/ })).toBeDefined() // the main session has no basis
        expect(await ui.find({ type: 'Text', text: /work units: 1\/4/ })).toBeUndefined() // collapsed
        await ui.press({ key: `rc-card-${a.agentId}` })
        expect(await ui.find({ type: 'Text', text: /basis: 1\/4 work units · measured/ })).toBeDefined()
        expect(await ui.find({ type: 'Text', text: /work units: 1\/4 \(agent's task list\)/ })).toBeDefined()
        expect(await ui.find({ type: 'Text', text: /remaining: .*insufficient data/ })).toBeDefined()
        await ui.press({ key: 'rc-collapse-all' })
        expect(await ui.find({ type: 'Text', text: /work units: 1\/4/ })).toBeUndefined()
        await ui.press({ key: 'rc-expand-all' })
        expect(await ui.find({ type: 'Text', text: /evidence:/ })).toBeDefined()
        await ui.unmount()
      }
    }
  })

  it("the pane's Run box starts a routed, planned run without any slash command", async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    const task = 'Find the root cause of the intermittent deadlock and fix it'
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...PANE(80), surface } as any)
      expect(await ui.find({ type: 'Input', key: 'rc-run' })).toBeDefined()
      await ui.input({ key: 'rc-run', text: `  ${task}  ` })
      await clock.advance(1)
      expect(w.prompts.at(-1)?.text.startsWith(task)).toBe(true)
      const pending = await state($, 'pending')
      expect(pending).toMatchObject({ orchestrated: true, category: 'deep' })
      expect(pending.planNodes.map((n: any) => n.role)).toEqual(['scout', 'scout', 'builder', 'reviewer'])
      expect(await ui.find({ type: 'Text', text: /Routing this task \(deep/ })).toBeDefined()
      await ui.unmount()
      await $.turn.start({ text: 'x', turnId: `pane-${surface}` })
      await $.turn.complete({ turnId: `pane-${surface}`, answer: 'x', durationMs: 1, isAborted: false, reason: 'answer' })
      await clock.advance(sec(10))
    }
    // an empty submission starts nothing
    const before = w.prompts.length
    const ui = await $.ui.mount({ ...PANE(80), surface: 'desktop' } as any)
    await ui.input({ key: 'rc-run', text: '   ' })
    await clock.advance(1)
    expect(w.prompts.length).toBe(before)
  })

  it('the band carries the workflow segment only while a workflow is running', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    w.store.set('perf', { v: 1, samples: {} })
    await boot($)
    await run($, 'run Find the root cause of the intermittent deadlock and fix it')
    await clock.advance(1)
    await $.turn.start({ text: 'x', turnId: 'b1' })
    const wide = await $.ui.mount({ ...BAND(140), surface: 'terminal' } as any)
    expect(await wide.find({ type: 'Text', text: /run 0\/5 planned · ETA: insufficient data/ })).toBeDefined()
    await wide.unmount()
    const narrow = await $.ui.mount({ ...BAND(50), surface: 'terminal' } as any)
    expect(await narrow.find({ type: 'Text', text: /· 0\/5$/ })).toBeDefined()
    await narrow.unmount()
  })
})
