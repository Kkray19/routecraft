import { describe, expect, test } from 'claude-code/testing'

import type { RoutecraftHelper } from '../types'
import { DEFAULT_CONFIG } from '../hooks/config'
import { admit, helperModelRole, helperStatus, missingSections, ownedFiles, parseResult, planRun, pruneHelpers } from '../hooks/orchestrate'

const helper = (over: Partial<RoutecraftHelper>): RoutecraftHelper => ({
  agentId: 'a1',
  type: 'routecraft:scout',
  role: 'scout',
  description: 'x',
  model: 'haiku',
  origin: 'orchestrated',
  status: 'running',
  startedAt: 0,
  owns: [],
  ...over,
})

const HANDOFF = (owned: string) =>
  `OBJECTIVE: add the flag\nSKILLS: none\nEVIDENCE: src/cli.ts:10\nACCEPTANCE: npm test passes\nALLOWED TOOLS: Read, Edit, Bash\nOWNED FILES: ${owned}`

describe('plans', () => {
  test('small tasks get no helpers; deep tasks get bounded parallel scouts', () => {
    expect(planRun('routine', 'sort this', 2).helpers).toEqual([])
    const deep = planRun('deep', 'find the root cause of the deadlock', 2)
    expect(deep.helpers.filter(h => h.parallel).length).toBe(2)
    expect(planRun('deep', 'find the root cause', 1).helpers.length).toBe(1)
    expect(planRun('engineering', 'review this diff', 2).helpers.map(h => h.role)).toEqual(['reviewer'])
    // Live regression: "the add function" is a name, not a request to change code.
    expect(planRun('deep', 'Investigate why the add function could intermittently return wrong results, read-only', 2).helpers.map(h => h.role)).toEqual(['scout', 'scout'])
    expect(planRun('deep', 'Find the root cause of the intermittent deadlock and fix it', 2).helpers.map(h => h.role)).toEqual(['scout', 'scout', 'builder', 'reviewer'])
    expect(planRun('engineering', 'Implement pagination for the users endpoint', 2).helpers.map(h => h.role)).toEqual(['builder', 'verifier'])
  })

  test('helper models follow the work unit, not the parent', () => {
    expect(helperModelRole('scout', 'routine')).toBe('light')
    expect(helperModelRole('builder', 'engineering')).toBe('engineering')
    expect(helperModelRole('builder', 'deep')).toBe('deep')
  })
})

describe('admission', () => {
  test('at most two helpers at once', () => {
    const running = [helper({ agentId: 'a' }), helper({ agentId: 'b' })]
    const r = admit({ subagentType: 'routecraft:scout', prompt: 'OBJECTIVE: x', orchestrated: true }, running, DEFAULT_CONFIG)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toMatch(/limit 2/)
    const done = [helper({ agentId: 'a', status: 'done' }), helper({ agentId: 'b' })]
    expect(admit({ subagentType: 'routecraft:scout', prompt: 'x', orchestrated: true }, done, DEFAULT_CONFIG).ok).toBe(true)
  })

  test('no nested helpers unless configured', () => {
    expect(admit({ subagentType: 'routecraft:scout', prompt: 'x', parentAgentId: 'p', orchestrated: false }, [], DEFAULT_CONFIG).ok).toBe(false)
    expect(admit({ subagentType: 'routecraft:scout', prompt: 'x', parentAgentId: 'p', orchestrated: false }, [], { ...DEFAULT_CONFIG, allowNested: true }).ok).toBe(true)
  })

  test("Claude's own agents are not capped by default", () => {
    const running = [helper({ agentId: 'a' }), helper({ agentId: 'b' })]
    expect(admit({ subagentType: 'Explore', prompt: 'look', orchestrated: false }, running, DEFAULT_CONFIG).ok).toBe(true)
    expect(admit({ subagentType: 'Explore', prompt: 'look', orchestrated: false }, running, { ...DEFAULT_CONFIG, capAllAgents: true }).ok).toBe(false)
  })

  test('builders need ownership and never share files', () => {
    expect(admit({ subagentType: 'routecraft:builder', prompt: 'OBJECTIVE: x', orchestrated: true }, [], DEFAULT_CONFIG).ok).toBe(false)
    const first = admit({ subagentType: 'routecraft:builder', prompt: HANDOFF('src/cli.ts, src/flags/'), orchestrated: true }, [], DEFAULT_CONFIG)
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.owns).toEqual(['src/cli.ts', 'src/flags/'])
    const live = [helper({ agentId: 'b1', type: 'routecraft:builder', role: 'builder', owns: ['src/flags/'] })]
    const clash = admit({ subagentType: 'routecraft:builder', prompt: HANDOFF('src/flags/parse.ts'), orchestrated: true }, live, DEFAULT_CONFIG)
    expect(clash.ok).toBe(false)
    const apart = admit({ subagentType: 'routecraft:builder', prompt: HANDOFF('docs/'), orchestrated: true }, live, DEFAULT_CONFIG)
    expect(apart.ok).toBe(true)
  })

  test('handoffs get the result contract appended and missing sections noted', () => {
    const r = admit({ subagentType: 'routecraft:reviewer', prompt: 'OBJECTIVE: review the diff', orchestrated: true }, [], DEFAULT_CONFIG)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.prompt).toMatch(/ROUTECRAFT_RESULT/)
      expect(r.notes.join(' ')).toMatch(/ACCEPTANCE/)
    }
    expect(missingSections(HANDOFF('a.ts'))).toEqual([])
    expect(ownedFiles(HANDOFF('none'))).toEqual([])
  })
})

describe('results', () => {
  test('a structured result is parsed', () => {
    const r = parseResult('done.\nROUTECRAFT_RESULT {"status":"done","changed_files":["a.ts"],"checks":[{"cmd":"npm test","outcome":"pass"}],"unresolved":[]}')
    expect(r?.status).toBe('done')
    expect(r?.changedFiles).toEqual(['a.ts'])
    expect(r?.checks.length).toBe(1)
  })

  test('canceled, errored and unstructured runs are never successes', () => {
    const ok = 'ROUTECRAFT_RESULT {"status":"done","changed_files":[],"checks":[],"unresolved":[]}'
    expect(helperStatus({ isAborted: true, reason: 'aborted', answer: ok }).status).toBe('canceled')
    expect(helperStatus({ isAborted: false, reason: 'error', answer: ok }).status).toBe('failed')
    expect(helperStatus({ isAborted: false, reason: 'answer', answer: 'all good!' }).status).toBe('unknown')
    expect(helperStatus({ isAborted: false, reason: 'answer', answer: ok.replace('done', 'blocked') }).status).toBe('blocked')
    expect(helperStatus({ isAborted: false, reason: 'answer', answer: ok }).status).toBe('done')
  })

  test('finished helpers are pruned, running ones kept', () => {
    const list = Array.from({ length: 10 }, (_, i) => helper({ agentId: `d${i}`, status: 'done', endedAt: i }))
    const kept = pruneHelpers([...list, helper({ agentId: 'live' })])
    expect(kept.length).toBe(7)
    expect(kept[0]?.agentId).toBe('live')
  })
})
