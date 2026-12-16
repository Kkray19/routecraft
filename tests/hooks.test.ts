import { describe, expect } from 'claude-code/testing'

import { BAND, PANE, boot, it, spawnInput, state, step, stub, submit, turn, world } from './harness'

/* eslint-disable @typescript-eslint/no-explicit-any */
const run = async ($: any, args: string) => (await $.command.run({ command: 'route', args })).text as string

describe('model routing reaches the outgoing request', () => {
  it('7. the selected model is sent, stays stable across a turn, and streams unchanged', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Convert this list to JSON: a, b, c')
    await $.turn.start({ text: 'x', turnId: 't1' })
    const first = await step($, 't1', 0)
    const second = await step($, 't1', 1)
    expect(w.sent.map(s => s.model)).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
    expect(first.chunks.map((c: any) => c.text)).toEqual(['ok', ' done'])
    expect(second.result.usage.model).toBe('claude-haiku-5-5')
    const a = await state($, 'active')
    expect(a.status).toBe('observed')
    expect(a.observedModel).toBe('claude-haiku-5-5')
    expect(a.originalModel).toBe('claude-sonnet-5-5')
  })

  it('7b. a parent route never overwrites a child step', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Design the architecture for a multi-tenant platform')
    await $.turn.start({ text: 'x', turnId: 't1' })
    await step($, 't1', 0)
    await step($, 't1', 1, 'claude-haiku-5-5', 'agent-9')
    expect(w.sent).toEqual([
      { model: 'claude-opus-5-5', agentId: undefined, turnId: 't1' },
      { model: 'claude-haiku-5-5', agentId: 'agent-9', turnId: 't1' },
    ])
  })

  it('7c. closing the stream mid-way closes the request beneath and replays nothing', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Sort these imports alphabetically')
    await $.turn.start({ text: 'x', turnId: 't1' })
    const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
    const firstChunk = await stream.next()
    expect((firstChunk.value as any).text).toBe('ok')
    await stream.return(undefined as never)
    expect(w.sent.length).toBe(1)
    expect(w.closed).toBe(1)
  })

  it('6/14. a routed model that fails before streaming falls back once; after streaming it never replays', async ($, on) => {
    const w = world({ failBeforeStream: new Set(['claude-haiku-5-5']) })
    stub(on, w)
    await boot($)
    await submit($, 'Sort these imports alphabetically')
    await $.turn.start({ text: 'x', turnId: 't1' })
    const out = await step($, 't1', 0)
    expect(w.sent.map(s => s.model)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5'])
    expect(out.chunks.map((c: any) => c.text)).toEqual(['ok', ' done'])
    expect(out.result.usage.model).toBe('claude-sonnet-5-5')
    expect((await state($, 'active')).status).toBe('fallback')
    expect((await state($, 'models')).find((m: any) => m.alias === 'haiku').failedInSession).toBe(true)
    await $.turn.complete({ turnId: 't1', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })
    // The next routine turn keeps the current model rather than retrying the failed one.
    await submit($, 'Sort this other list')
    expect((await state($, 'pending')).reasons).toContain('MODEL_UNAVAILABLE')

    const w2 = w
    w2.failAfterChunk.add('claude-sonnet-5-5')
    await $.turn.start({ text: 'x', turnId: 't2' })
    let thrown = ''
    try {
      await step($, 't2', 0)
    } catch (err) {
      thrown = String(err)
    }
    // The kit reports a stub that threw mid-stream as unanswered; either way the error surfaces and nothing replays.
    expect(thrown.length > 0).toBe(true)
    expect(w.sent.filter(s => s.turnId === 't2').length).toBe(1)
  })

  it('14b. a bookkeeping failure after the request does not call the model twice', async ($, on) => {
    const w = world({ throwBeforeStream: new Set(['claude-haiku-5-5']), denyToast: true })
    stub(on, w)
    await boot($)
    await submit($, 'Sort these imports alphabetically')
    await $.turn.start({ text: 'x', turnId: 't1' })
    const out = await step($, 't1', 0)
    expect(out.result.answer).toBe('ok done')
    expect(w.sent.length).toBe(2)
  })
})

describe('model id resolution', () => {
  it('aliases are sent as full ids; an id seen answering is remembered for later sessions', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Sort these imports alphabetically', 't1')
    expect(w.sent[0]?.model).toBe('claude-haiku-5-5')
    expect(w.store.get('resolved')).toEqual({ haiku: 'claude-haiku-5-5' })
    w.store.set('resolved', { haiku: 'claude-haiku-9-0' })
    await turn($, 'Convert this list to JSON: a, b', 't2')
    expect(w.sent[1]?.model).toBe('claude-haiku-9-0')
    expect((await state($, 'recent'))[0].requested).toBe('haiku')
  })

  it('helpers get a confirmed full id, and subagent answers never teach the resolver', async ($, on) => {
    const w = world()
    w.store.set('resolved', { haiku: 'claude-haiku-5-5' })
    stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't1')
    await $.agent.spawn(spawnInput({ prompt: 'OBJECTIVE: list the files that export handlers' }) as any)
    expect(w.spawns[0]?.model).toBe('claude-haiku-5-5')
    await step($, 't1', 1, 'claude-haiku-4-5-20251001', 'agent-1')
    expect((w.store.get('resolved') as any).haiku).toBe('claude-haiku-5-5')
  })

  it('a failed observed id is forgotten so the next session derives again', async ($, on) => {
    const w = world({ failBeforeStream: new Set(['claude-haiku-9-0']) })
    w.store.set('resolved', { haiku: 'claude-haiku-9-0' })
    stub(on, w)
    await boot($)
    await turn($, 'Sort these imports alphabetically', 't1')
    expect(w.sent.map(s => s.model)).toEqual(['claude-haiku-9-0', 'claude-sonnet-5-5'])
    expect(w.store.get('resolved')).toEqual({ sonnet: 'claude-sonnet-5-5' })
  })
})

describe('precedence and continuity', () => {
  it('4. continue keeps the difficult route; a new task resets it', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Find the root cause of the intermittent deadlock in the scheduler', 't1')
    await turn($, 'continue', 't2')
    await turn($, 'Sort these imports alphabetically', 't3')
    expect(w.sent.map(s => s.model)).toEqual(['claude-opus-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'])
    const recent = await state($, 'recent')
    expect(recent.map((r: any) => r.category)).toEqual(['routine', 'continuation', 'deep'])
  })

  it('5. a /model choice locks routing until /route model auto', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await $.command.run({ command: 'model', args: 'opus' })
    expect((await state($, 'lock')).source).toBe('user')
    await turn($, 'Sort these imports alphabetically', 't1', 1, 'claude-opus-5-5')
    expect(w.sent.map(s => s.model)).toEqual(['claude-opus-5-5'])
    expect((await state($, 'active')).reasons).toContain('USER_MODEL_LOCK')
    expect(await run($, 'model auto')).toMatch(/Released/)
    await turn($, 'Sort these other imports', 't2', 1, 'claude-opus-5-5')
    expect(w.sent.map(s => s.model)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5'])
  })

  it('5b. a RouteCraft lock beats economy policy; blocked models are refused', async ($, on) => {
    const w = world({ settings: { availableModels: ['sonnet', 'haiku'] } })
    stub(on, w)
    await boot($)
    expect(await run($, 'model opus')).toMatch(/Not locked/)
    await run($, 'mode economy')
    expect(await run($, 'model haiku')).toMatch(/Locked/)
    await turn($, 'Threat model the new OAuth flow', 't1')
    expect(w.sent[0]?.model).toBe('claude-haiku-5-5')
    expect((await state($, 'recent'))[0].reasons).toContain('ROUTE_LOCK')
  })
})

describe('off and explain', () => {
  it('10. off mode passes prompts and requests through and starts nothing', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    expect(await run($, 'mode off')).toMatch(/off/)
    await turn($, 'Design the architecture and debug the crash', 't1')
    expect(w.prompts[0]?.context).toBeUndefined()
    expect(w.sent.map(s => s.model)).toEqual(['claude-sonnet-5-5'])
    const out = await $.agent.spawn(spawnInput({ subagentType: 'routecraft:scout' }) as any)
    expect(out.model).toBe('claude-opus-5-5')
    expect(w.spawns[0]?.model).toBeUndefined()
    expect(await run($, 'run Fix the bug')).toMatch(/Routing is off/)
    expect(w.prompts.length).toBe(1)
    expect(w.modelCalls).toBe(0)
  })

  it('10b. explain is a dry run: no turn, model call, helper, setting or state change', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const before = { active: await state($, 'active'), pending: await state($, 'pending'), lock: await state($, 'lock'), mode: await state($, 'mode') }
    const writes = w.storeWrites.length
    const text = await run($, 'explain Find the root cause of the flaky auth test and add tests')
    expect(text).toMatch(/dry run/)
    expect(text).toMatch(/Model: opus/)
    expect(text).toMatch(/Would send claude-opus-5-5 \(derived from claude-sonnet-5-5 \(unverified\)\)/)
    expect(text).toMatch(/routecraft:scout/)
    expect(w.modelCalls).toBe(0)
    expect(w.spawns.length).toBe(0)
    expect(w.prompts.length).toBe(0)
    expect(w.sent.length).toBe(0)
    expect(w.storeWrites.length).toBe(writes)
    expect({ active: await state($, 'active'), pending: await state($, 'pending'), lock: await state($, 'lock'), mode: await state($, 'mode') }).toEqual(before)
  })

  it('refresh scans without model calls; --probe makes one bounded call per role', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await run($, 'refresh')
    expect(w.modelCalls).toBe(0)
    const text = await run($, 'refresh --probe')
    expect(w.modelCalls).toBe(3)
    expect(text).toMatch(/light → haiku \(claude-haiku-5-5\): ok/)
    expect((await state($, 'models')).every((m: any) => m.probe === 'ok')).toBe(true)
  })
})

describe('skills', () => {
  it('8. selected skills reach the model as guidance and invocation is observed', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Debug the crash in the upload handler')
    const ctx = (w.prompts[0]?.context ?? []).join('\n')
    expect(ctx).toMatch(/engineering:debug/)
    expect(ctx).not.toMatch(/security-review|architecture|daloopa/)
    await $.turn.start({ text: 'x', turnId: 't1' })
    await $.tool.call({ tool: 'Skill', skill: 'engineering:debug' } as any)
    expect((await state($, 'active')).skillsInvoked).toEqual(['engineering:debug'])
  })

  it('8b. a generic change adds no skill context at all', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Add a --verbose flag to the CLI')
    expect(w.prompts[0]?.context).toBeUndefined()
  })

  it('skills inventory lists installed, disabled and recommended-but-missing', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    const text = await run($, 'skills')
    expect(text).toMatch(/engineering:debug/)
    expect(text).toMatch(/old-thing@x/)
    expect(text).toMatch(/obra\/superpowers/)
  })
})

describe('helpers', () => {
  it('9. /route run orchestrates: plan context, routed helper models, cap, nesting, ownership', async ($, on) => {
    const w = world()
    const clock = stub(on, w)
    await boot($)
    const plan = await run($, 'run Find the root cause of the intermittent deadlock and fix it')
    expect(plan).toMatch(/routecraft:scout \(parallel, read-only\)/)
    expect(w.prompts.length).toBe(0)
    await clock.advance(1)
    // The plan travels as a model-only appended row; the task text is sent exactly as typed.
    expect(w.prompts[0]?.text).toBe('Find the root cause of the intermittent deadlock and fix it')
    expect(w.appended.join('\n')).toMatch(/RouteCraft orchestration/)
    await $.turn.start({ text: 'x', turnId: 't1' })
    expect((await state($, 'active')).orchestrated).toBe(true)

    const a = await $.agent.spawn(spawnInput({ prompt: 'OBJECTIVE: list the files that import the scheduler' }) as any)
    const b = await $.agent.spawn(spawnInput({ prompt: 'OBJECTIVE: find where the deadlock root cause could be' }) as any)
    expect(a.agentId).toBe('agent-1')
    // Haiku has no confirmed id yet (alias passed through); sonnet is the session's own model (full id).
    expect(w.spawns.map(s => s.model)).toEqual(['haiku', 'claude-sonnet-5-5'])
    expect(w.spawns[0]?.prompt).toMatch(/ROUTECRAFT_RESULT/)
    const third = await $.agent.spawn(spawnInput({ prompt: 'OBJECTIVE: more' }) as any)
    expect(third.deny).toMatch(/limit 2/)
    const nested = await $.agent.spawn(spawnInput({ parentAgentId: 'agent-1' }) as any)
    expect(nested.deny).toMatch(/may not start helpers/)
    expect(w.spawns.length).toBe(2)
    const helpers = await state($, 'helpers')
    expect(helpers.map((h: any) => h.origin)).toEqual(['orchestrated', 'orchestrated'])

    // Failure and cancellation propagate; neither is marked successful.
    await $.turn.complete({ turnId: 'c1', agentId: a.agentId, answer: 'ROUTECRAFT_RESULT {"status":"done"}', durationMs: 5, isAborted: true, reason: 'aborted' })
    await $.turn.complete({ turnId: 'c2', agentId: b.agentId, answer: 'boom', durationMs: 5, isAborted: false, reason: 'error' })
    const after = await state($, 'helpers')
    expect(after.map((h: any) => h.status).sort()).toEqual(['canceled', 'failed'])

    // A builder without ownership is refused; with ownership it runs.
    const noOwn = await $.agent.spawn(spawnInput({ subagentType: 'routecraft:builder', prompt: 'OBJECTIVE: fix it' }) as any)
    expect(noOwn.deny).toMatch(/OWNED FILES/)
    const own = await $.agent.spawn(spawnInput({ subagentType: 'routecraft:builder', prompt: 'OBJECTIVE: fix it\nOWNED FILES: src/scheduler.ts' }) as any)
    expect(own.agentId).toBeDefined()
    const clash = await $.agent.spawn(spawnInput({ subagentType: 'routecraft:builder', prompt: 'OBJECTIVE: also\nOWNED FILES: src/scheduler.ts' }) as any)
    expect(clash.deny).toMatch(/already owns/)
  })

  it('/route run: a refused note follows the task text under a label, never replacing it', async ($, on) => {
    const w = world({ denyAppend: true })
    const clock = stub(on, w)
    await boot($)
    await run($, 'run Find the root cause of the intermittent deadlock')
    await clock.advance(1)
    const sent = w.prompts[0]?.text ?? ''
    expect(sent.startsWith('Find the root cause of the intermittent deadlock\n\n[RouteCraft /route run note]')).toBe(true)
    expect(sent).toMatch(/RouteCraft orchestration/)
  })

  it("Claude-requested agents keep an explicit model and are not capped", async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't1')
    await $.agent.spawn(spawnInput({ subagentType: 'Explore', prompt: 'find files' }) as any)
    await $.agent.spawn(spawnInput({ subagentType: 'general-purpose', prompt: 'Sort these imports alphabetically', model: 'opus' }) as any)
    await $.agent.spawn(spawnInput({ subagentType: 'general-purpose', prompt: 'Convert this list to JSON: a, b' }) as any)
    expect(w.spawns.map(s => s.model)).toEqual([undefined, 'opus', 'haiku'])
    const helpers = await state($, 'helpers')
    expect(helpers.every((h: any) => h.origin === 'claude')).toBe(true)
  })
})

describe('state, usage and resilience', () => {
  it('15. per-request usage is summed once; the turn aggregate is not added again', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't1', 2)
    const [rec] = await state($, 'recent')
    expect(rec.steps).toBe(2)
    expect(rec.usage).toEqual({ input: 200, output: 20, cacheRead: 100, cacheWrite: 10 })
    const usage = await state($, 'usage')
    expect(usage.byModel['claude-sonnet-5-5'].requests).toBe(2)
    expect(usage.costLedgerUsd).toBe(0.42)
    const status = await run($, 'status')
    expect(status).toMatch(/No savings figure/)
    expect(status).toMatch(/five_hour 12%/)
    expect(JSON.stringify(w.store.get('history:sess-1'))).not.toMatch(/pagination/)
  })

  it('15b. each main-loop answer records which model served and how much prompt it held', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't1', 2)
    const usage = await state($, 'usage')
    // input 100 + cache read 50 + cache write 5 per request, the last request's prompt.
    expect(usage.cache.sonnet.tokens).toBe(155)
    expect(typeof usage.cache.sonnet.at).toBe('number')
    expect(usage.cache.haiku).toBeUndefined()
  })

  it('15d. the recorded cache reaches the routing decision: warm keeps Sonnet, an expired TTL lets Haiku in', async ($, on) => {
    const w = world({ contextTokens: 150_000, requestInput: 150_000 })
    const clock = stub(on, w)
    await boot($)
    await turn($, 'Implement pagination for the users endpoint', 't1')
    const warm = await run($, 'explain Sort these imports alphabetically')
    expect(warm).toMatch(/Stayed on Sonnet: warm cache, switching to Haiku would not be cheaper/)
    expect(warm).not.toMatch(/no cache record/)
    await clock.advance(6 * 60_000)
    const expired = await run($, 'explain Sort these imports alphabetically')
    expect(expired).toMatch(/Switching to Haiku is cheaper/)
    expect(expired).not.toMatch(/Stayed on Sonnet/)
  })

  it('15c. /route cache sets the TTL, rejects anything else, and the status of routing is unchanged', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    expect(await run($, 'cache')).toMatch(/Usage: \/route cache 5m\|1h \(now 5m\)/)
    expect(await run($, 'cache 10m')).toMatch(/Usage/)
    expect(await run($, 'cache 1h')).toMatch(/Cache TTL: 1h/)
    expect((w.store.get('config') as any).cacheTtl).toBe('1h')
  })

  it('12. malformed stored config and a failing $ call never break a prompt', async ($, on) => {
    const w = world()
    w.store.set('config', { mode: 'warp-speed', roles: { light: 42, deep: '../../etc' }, maxHelpers: 99 })
    stub(on, w)
    await boot($)
    expect(await state($, 'mode')).toBe('balanced')
    w.denySessionModel = true
    const r = await submit($, 'Design the architecture')
    expect(r.text).toBe('Design the architecture')
    expect(w.prompts.length).toBe(1)
    expect(w.logs.join(' ')).toMatch(/routing skipped/)
  })

  it('12b. /clear drops the task route; reset clears session history', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Threat model the OAuth flow', 't1')
    await $.session.end({ reason: 'clear', sessionId: 'sess-1', resume: { id: 'sess-1' } } as any)
    expect(await state($, 'active')).toBe(null)
    expect(await state($, 'recent')).toEqual([])
    await turn($, 'continue', 't2')
    expect(w.sent.map(s => s.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
  })

  it('peer and notification prompts do not reclassify the task', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await turn($, 'Threat model the OAuth flow', 't1')
    await submit($, 'Sort these imports alphabetically', { kind: 'peer' })
    expect(await state($, 'pending')).toBe(null)
  })
})

describe('permissions', () => {
  it('11. native denials stay effective and no tool call is replayed', async ($, on) => {
    const w = world({ denyTools: true })
    stub(on, w)
    await boot($)
    await submit($, 'Debug the crash in the upload handler')
    await $.turn.start({ text: 'x', turnId: 't1' })
    const bash = await $.tool.call({ tool: 'Bash', command: 'rm -rf build' } as any)
    const skill = await $.tool.call({ tool: 'Skill', skill: 'engineering:debug' } as any)
    expect(bash.deny).toMatch(/Permission denied/)
    expect(skill.deny).toMatch(/Permission denied/)
    expect(w.toolCalls).toEqual(['Bash', 'Skill'])
    expect((await state($, 'active')).skillsInvoked).toEqual([])
  })
})

describe('interface', () => {
  it('13. the band shows the route and its controls change real routing state', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await submit($, 'Debug the crash in the upload handler')
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND(120), surface } as any)
      expect(await ui.find({ type: 'Text', text: /RouteCraft balanced · sonnet proposed · engineering · skills: debug · helpers 0\/2/ })).toBeDefined()
      await ui.unmount()
    }
    const ui = await $.ui.mount({ ...BAND(120), surface: 'terminal' } as any)
    await ui.press({ key: 'rc-mode' })
    expect(await state($, 'mode')).toBe('economy')
    expect(await ui.find({ type: 'Text', text: /RouteCraft economy/ })).toBeDefined()
    await ui.unmount()
    const narrow = await $.ui.mount({ ...BAND(50), surface: 'terminal' } as any)
    expect(await narrow.find({ type: 'Text', text: /^RC eco · sonnet proposed · engineering · 1sk · 0h$/ })).toBeDefined()
    await narrow.unmount()
  })

  it('13b. the pane explains the route and its buttons switch mode and release locks', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    await $.command.run({ command: 'model', args: 'opus' })
    await turn($, 'Sort these imports alphabetically', 't1', 1, 'claude-opus-5-5')
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...PANE(90), surface } as any)
      expect(await ui.find({ type: 'Text', text: /your \/model choice: claude-opus-5-5/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /No savings figure/ })).toBeDefined()
      await ui.unmount()
    }
    const ui = await $.ui.mount({ ...PANE(40), surface: 'terminal' } as any)
    await ui.press({ key: 'rc-unlock' })
    expect(await state($, 'lock')).toBe(null)
    await ui.press({ key: 'rc-mode-off' })
    expect(await state($, 'mode')).toBe('off')
    await ui.unmount()
    const band = await $.ui.mount({ ...BAND(120), surface: 'terminal' } as any)
    expect(await band.find({ type: 'Text', text: /RouteCraft off: prompts and requests pass through unchanged/ })).toBeDefined()
  })

  it('commands give a text fallback', async ($, on) => {
    const w = world()
    stub(on, w)
    await boot($)
    expect(await run($, '')).toMatch(/RouteCraft — mode balanced/)
    expect(await run($, 'help')).toMatch(/explain <task>/)
    expect(await run($, 'history')).toMatch(/No routes/)
    expect(await run($, 'pane')).toMatch(/opened/)
  })
})
