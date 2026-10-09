import { describe, expect, test } from 'claude-code/testing'

import { buildRegistry, matchSkills, missingCatalog, skillGuidance } from '../hooks/skills'
import { COMMANDS, ENABLED_PLUGINS } from './fixtures'

const REG = buildRegistry(COMMANDS, ENABLED_PLUGINS, 1)
const names = (text: string, category: 'routine' | 'engineering' | 'deep' = 'engineering') =>
  matchSkills(text, category, REG, 3).picks.map(p => p.name)

describe('registry', () => {
  test('lists enabled skills and commands, drops itself and MCP prompts, records disabled plugins', () => {
    const n = REG.enabled.map(e => e.name)
    expect(n).toContain('engineering:debug')
    expect(n).not.toContain('route')
    expect(n).not.toContain('mcp__x__y')
    expect(REG.disabledPlugins).toEqual(['old-thing@x'])
  })
})

describe('matching', () => {
  test('debugging maps to the installed debug skill, not the built-in session-logging /debug', () => {
    expect(names('Debug the crash in the upload handler')).toEqual(['engineering:debug'])
  })

  test('a built-in is used only where it fits the intent', () => {
    expect(names('Verify the fix works end to end')).toEqual(['verify'])
    expect(names('Review this PR for correctness')).toEqual(['engineering:code-review'])
  })

  test('LIVE REGRESSION (desktop): reading a README is not a documentation task; writing one is', () => {
    expect(names("Use two scouts to read the project's main entry file and its README. Read-only.")).toEqual([])
    expect(names('Update the README install section')).toEqual(['engineering:documentation'])
  })

  test('a generic code change triggers no security, architecture or governance skills', () => {
    expect(names('Add a --verbose flag to the CLI')).toEqual([])
  })

  test('quoted and negated triggers do not select skills', () => {
    expect(names('Rename the `securityReview` helper to `check`', 'routine')).toEqual([])
    expect(names('Add pagination; no security review needed and do not write tests')).toEqual([])
    expect(names('For example, a user might say "threat model this". Add logging to the worker')).toEqual([])
  })

  test('at most three complementary skills, required platform skills beyond the cap', () => {
    const m = matchSkills(
      'Debug the failing tests, review the diff, document the fix in the README, and verify the security of the auth flow in this Claude Code mod',
      'deep',
      REG,
      3,
    )
    const optional = m.picks.filter(p => !p.required)
    expect(optional.length).toBe(3)
    expect(m.picks.find(p => p.name === 'plugin-authoring')?.required).toBe(true)
  })

  test('overlapping skills are deduplicated by base name', () => {
    const p = names('Review this PR and do a code review of the diff')
    expect(p.filter(x => x.endsWith('code-review')).length).toBe(1)
  })

  test('domain skills match their own name, not loose description words', () => {
    expect(names('Build a DCF for this company', 'deep')).toContain('daloopa:dcf')
    expect(names('Reconcile the cash flow in this function', 'engineering')).not.toContain('finance:reconciliation')
  })

  test('a description exclusion removes a skill', () => {
    const m = matchSkills('Run OCR on these scanned pdf images with handwriting recognition', 'engineering', REG, 3)
    expect(m.picks.map(p => p.name)).not.toContain('anthropic-skills:pdf')
    expect(m.excluded.map(x => x.name)).toContain('anthropic-skills:pdf')
  })

  test('missing shortlist skills become suggestions, never picks', () => {
    const m = matchSkills('Write evals for our agent and red-team the guardrails', 'deep', REG, 3)
    expect(m.picks.length).toBe(0)
    expect(m.missing.map(x => x.source)).toContain('BrendenKennedy/claude-for-ai-platforms')
    expect(missingCatalog(REG).map(x => x.source)).toContain('obra/superpowers')
  })

  test('routine work does not pull process skills', () => {
    expect(names('Format the test fixtures file', 'routine')).toEqual([])
  })

  test('guidance text is guidance, with priority stated', () => {
    const g = skillGuidance([{ name: 'engineering:debug', intent: 'debugging', why: 'x' }]) ?? ''
    expect(g).toMatch(/Skill tool/)
    expect(g).toMatch(/grants no extra permissions/)
    expect(skillGuidance([])).toBeUndefined()
  })
})
