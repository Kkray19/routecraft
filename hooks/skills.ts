// Installed-skill registry and matching: pure functions over what the engine
// lists, so a skill is only suggested when it is really installed and enabled.

import type { RoutecraftCategory, RoutecraftRegistry, RoutecraftSkillEntry, RoutecraftSkillPick } from '../types'
import type { Analysis } from './text'
import { analyze, hit, tokens } from './text'

export type CommandLike = { name: string; description: string; source: string; plugin?: string }

/** Registry from `$.command.list()` and `enabledPlugins`; never reads SKILL.md bodies. */
export function buildRegistry(commands: readonly CommandLike[], enabledPlugins: unknown, now: number, self = 'routecraft'): RoutecraftRegistry {
  const enabled: RoutecraftSkillEntry[] = []
  const seen = new Set<string>()
  for (const c of commands) {
    if (!c || typeof c.name !== 'string' || seen.has(c.name)) continue
    if (c.plugin === self || c.name === 'route' || c.name === 'routecraft') continue
    if (c.source === 'mcp') continue
    seen.add(c.name)
    enabled.push({ name: c.name, description: String(c.description ?? '').slice(0, 600), source: c.source, plugin: c.plugin })
  }
  const disabledPlugins: string[] = []
  if (enabledPlugins && typeof enabledPlugins === 'object') {
    for (const [id, on] of Object.entries(enabledPlugins as Record<string, unknown>)) if (on === false) disabledPlugins.push(id)
  }
  return { scannedAt: now, enabled, disabledPlugins: disabledPlugins.sort() }
}

/** `builtin`: a built-in command may match; otherwise only installed user/plugin skills do (built-in `debug` is session logging, not code debugging). */
type Candidate = { match: RegExp; builtin?: true }
type Recommendation = { name: string; source: string }

type IntentRule = {
  intent: string
  when: RegExp
  prefer: Candidate[]
  /** A description hint used when no preferred name is installed. */
  describes?: RegExp
  recommend?: Recommendation[]
  categories?: readonly RoutecraftCategory[]
  /** Platform/task-required: outside the recommendation cap. */
  required?: boolean
}

const WORK: readonly RoutecraftCategory[] = ['engineering', 'deep', 'uncertain']

// The shortlist's candidate mappings, applied only to skills that are installed.
const RULES: IntentRule[] = [
  {
    intent: 'mods',
    when: /\bclaude code mods?\b|\bmods? (?:api|hooks?)\b|\bhooks module\b|\bplugin-authoring\b|\b(?:write|build|create|make|fix|debug) (?:a |the |this |my )?mod\b/i,
    prefer: [{ match: /^plugin-authoring$/, builtin: true }],
    required: true,
  },
  {
    intent: 'skill-authoring',
    when: /\bskill\.md\b|\b(?:write|create|author|build|make|draft) (?:a |an |new |the )?(?:claude )?skills?\b|\bskill authoring\b/i,
    prefer: [{ match: /(?:^|:)writing-skills$/ }, { match: /(?:^|:)skill-creator$/ }],
    recommend: [{ name: 'superpowers:writing-skills', source: 'obra/superpowers' }],
  },
  {
    intent: 'fastapi',
    when: /\bfastapi\b/i,
    prefer: [{ match: /(?:^|:)fastapi-conventions$/ }, { match: /(?:^|:)fastapi[\w-]*$/ }],
    recommend: [{ name: 'fastapi-plugin:fastapi-conventions', source: 'AratKruglik/claude-sdlc' }],
  },
  {
    intent: 'ai-eval',
    when: /\b(?:agent|llm|model|prompt|rag) (?:evals?|evaluations?|reliability)\b|\bevals? (?:for|of) (?:the |our |an? )?(?:agent|llm|model|prompt)s?\b|\bred[- ]?team\w*\b|\bguardrails?\b|\bllm-as-(?:a-)?judge\b/i,
    prefer: [{ match: /(?:^|:)agent-evaluation$/ }, { match: /(?:^|:)red-?team(?:ing)?$/ }, { match: /(?:^|:)guardrails$/ }],
    describes: /\b(?:agent evaluation|red-?team|guardrail)/i,
    recommend: [{ name: 'claude-for-ai-platforms:agent-evaluation', source: 'BrendenKennedy/claude-for-ai-platforms' }],
  },
  {
    intent: 'ai-architecture',
    when: /\b(?:ai|llm|agent(?:ic)?|rag) (?:app(?:lication)?|system|platform|product)s?\b[^.]{0,60}\b(?:architecture|design|stack|blueprint|adrs?)\b|\b(?:architecture|stack|blueprint|adrs?)\b[^.]{0,60}\b(?:ai|llm|agent(?:ic)?|rag) (?:app(?:lication)?|system|platform)s?\b/i,
    prefer: [{ match: /(?:^|:)ai-app-blueprints$/ }],
    recommend: [{ name: 'ai-app-blueprints', source: 'julescyb/ai-app-blueprints' }],
    categories: WORK,
  },
  {
    intent: 'security',
    when: /\bsecurity\b|\bprompt injection\b|\bsecrets?\b|\bauthori[sz]ation\b|\bauth[nz]\b|\bxss\b|\bcsrf\b|\bssrf\b|\bsql injection\b|\bvulnerab\w*\b|\bharden\w*\b|\bthreat model\w*\b/i,
    prefer: [
      { match: /(?:^|:)prompt-injection-defense$/ },
      { match: /(?:^|:)secret-hygiene$/ },
      { match: /(?:^|:)auth-hardening$/ },
      { match: /(?:^|:)security-review$/, builtin: true },
    ],
    recommend: [{ name: 'claude-security-skills (prompt-injection-defense, secret-hygiene, auth-hardening)', source: 'GoldenWing-360/claude-security-skills' }],
    categories: WORK,
  },
  {
    intent: 'debugging',
    when: /\bdebug\w*\b|\broot cause\b|\bstack ?trace\b|\btraceback\b|\bexception\b|\bcrash\w*\b|\bfailing\b|\bfails\b|\bbroken\b|\bbug\b|\bregression\b|\bflaky\b|\bintermittent\w*\b/i,
    prefer: [{ match: /^superpowers:systematic-debugging$/ }, { match: /(?:^|:)systematic-debugging$/ }, { match: /(?:^|:)debug$/ }],
    describes: /\bdebugg?ing\b/i,
    recommend: [{ name: 'superpowers:systematic-debugging', source: 'obra/superpowers' }],
    categories: WORK,
  },
  {
    intent: 'testing',
    when: /\btests?\b|\btdd\b|\btest (?:plan|strategy|suite)\b|\bcoverage\b/i,
    prefer: [
      { match: /^superpowers:test-driven-development$/ },
      { match: /(?:^|:)test-driven-development$/ },
      { match: /(?:^|:)testing-strategy$/ },
      { match: /(?:^|:)pytest-testing$/ },
    ],
    recommend: [{ name: 'superpowers:test-driven-development', source: 'obra/superpowers' }],
    categories: WORK,
  },
  {
    intent: 'review',
    when: /\bcode review\b|\breview (?:this|the|my|our) (?:pr|pull request|diff|change|changes|code|branch|patch)\b|\breview\b/i,
    prefer: [{ match: /(?:^|:)code-review$/ }, { match: /^code-review$/, builtin: true }, { match: /(?:^|:)requesting-code-review$/ }],
    categories: WORK,
  },
  {
    intent: 'architecture',
    when: /\barchitecture\b|\badrs?\b|\bdesign decision\b|\bsystem design\b|\btrade-?offs?\b/i,
    prefer: [{ match: /(?:^|:)architecture$/ }, { match: /(?:^|:)system-design$/ }],
    categories: WORK,
  },
  {
    intent: 'frontend',
    when: /\bfrontend\b|\bfront-end\b|\breact\b|\bnext\.?js\b|\bcss\b|\btailwind\b|\blanding page\b|\bui component\b/i,
    prefer: [{ match: /(?:^|:)frontend-design$/ }],
    recommend: [{ name: 'example-skills:frontend-design', source: 'anthropics/skills' }],
    categories: WORK,
  },
  {
    intent: 'browser-check',
    when: /\bplaywright\b|\bin (?:the |a )?browser\b|\be2e\b|\bend-to-end\b|\bclick through\b|\bbrowser checks?\b/i,
    prefer: [{ match: /(?:^|:)webapp-testing$/ }, { match: /(?:^|:)built-in-browser$/ }],
    recommend: [{ name: 'example-skills:webapp-testing', source: 'anthropics/skills' }],
    categories: WORK,
  },
  {
    intent: 'planning',
    when: /\bwrite (?:a |an |the )?plan\b|\bimplementation plan\b|\bplan (?:out|this|the)\b|\bbreak (?:this|it) down\b|\broadmap\b|\bspec (?:out|this)\b/i,
    prefer: [{ match: /^superpowers:writing-plans$/ }, { match: /(?:^|:)writing-plans$/ }],
    recommend: [{ name: 'superpowers:writing-plans', source: 'obra/superpowers' }],
    categories: WORK,
  },
  {
    intent: 'verification',
    when: /\bverify\b|\bverification\b|\bmake sure (?:it|this|that) works\b|\bconfirm (?:it|that|this) works\b|\bdouble-?check\b/i,
    prefer: [{ match: /^superpowers:verification-before-completion$/ }, { match: /(?:^|:)verification-before-completion$/ }, { match: /^verify$/, builtin: true }],
    recommend: [{ name: 'superpowers:verification-before-completion', source: 'obra/superpowers' }],
    categories: WORK,
  },
  {
    intent: 'docs',
    // Writing docs, not reading them: "read the README" is not a documentation task.
    when: /\b(?:write|writing|update|create|draft|improve|rewrite|add)\b[^.]{0,30}\b(?:readme|docs|documentation|runbook)\b|\bdocument (?:this|the|our)\b/i,
    prefer: [{ match: /(?:^|:)documentation$/ }],
    categories: WORK,
  },
]

// Names too generic to match on their own words.
const GENERIC = new Set([
  'review', 'debug', 'init', 'run', 'setup', 'test', 'status', 'model', 'help', 'schedule', 'loop', 'docs', 'simplify',
  'standup', 'morning', 'plan', 'build', 'check', 'config', 'memory', 'compact', 'clear', 'cost', 'export', 'context',
  'architecture', 'documentation', 'industry', 'initiate', 'inflection', 'setup', 'deploy', 'agents', 'project-agents',
])

export type SkillMatch = {
  picks: RoutecraftSkillPick[]
  missing: { intent: string; name: string; source: string }[]
  excluded: { name: string; why: string }[]
}

function exclusionTokens(description: string): string[] {
  const m = /(?:do not use|don't use|not for|skip (?:it )?(?:when|if|for)|never use)\b([^.]{3,200})/i.exec(description)
  return m ? tokens(m[1] ?? '') : []
}

function excludedBy(entry: RoutecraftSkillEntry, asked: Set<string>): string | undefined {
  const toks = exclusionTokens(entry.description).filter(t => t.length >= 4)
  const overlap = toks.filter(t => asked.has(t))
  return overlap.length >= 2 ? `its description excludes: ${overlap.slice(0, 3).join(', ')}` : undefined
}

function base(name: string): string {
  return name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name
}

/** Pick at most `cap` complementary installed skills for one work unit (required ones beyond it). */
export function matchSkills(
  text: string | Analysis,
  category: RoutecraftCategory,
  registry: RoutecraftRegistry | null,
  cap = 3,
): SkillMatch {
  const a = typeof text === 'string' ? analyze(text) : text
  const out: SkillMatch = { picks: [], missing: [], excluded: [] }
  if (category === 'continuation') return out
  const entries = registry?.enabled ?? []
  const asked = new Set(tokens(a.clauses.filter(c => !c.isHypothetical).map(c => c.text).join(' ')))
  const takenBases = new Set<string>()
  const optional: RoutecraftSkillPick[] = []

  const take = (entry: RoutecraftSkillEntry, intent: string, why: string, required?: boolean) => {
    const b = base(entry.name)
    if (takenBases.has(b)) return true
    const ex = excludedBy(entry, asked)
    if (ex) {
      out.excluded.push({ name: entry.name, why: ex })
      return false
    }
    takenBases.add(b)
    const pick: RoutecraftSkillPick = { name: entry.name, intent, why, ...(required ? { required: true } : {}) }
    if (required) out.picks.push(pick)
    else optional.push(pick)
    return true
  }

  for (const rule of RULES) {
    if (rule.categories && !rule.categories.includes(category)) continue
    if (hit(a, rule.when) !== 'yes') continue
    let found = false
    for (const cand of rule.prefer) {
      const entry = entries.find(e => cand.match.test(e.name) && (e.source !== 'builtin' || cand.builtin === true))
      if (entry && take(entry, rule.intent, `asked for ${rule.intent}; installed`, rule.required)) {
        found = true
        break
      }
    }
    if (!found && rule.describes) {
      const entry = entries.find(e => e.source !== 'builtin' && rule.describes!.test(e.description))
      if (entry && take(entry, rule.intent, `asked for ${rule.intent}; its description fits`)) found = true
    }
    if (!found) for (const r of rule.recommend ?? []) out.missing.push({ intent: rule.intent, name: r.name, source: r.source })
  }

  // Domain skills named outright (e.g. "dcf", "cockroachdb") by their own name.
  for (const entry of entries) {
    if (entry.source === 'builtin') continue
    const b = base(entry.name).toLowerCase()
    if (GENERIC.has(b) || takenBases.has(b) || b.length < 3) continue
    const parts = b.split(/[-_]/).filter(p => p.length >= 3)
    if (parts.length === 0 || parts.length > 3) continue
    const phrase = new RegExp(`\\b${b.replace(/[-_]/g, '[- _]?')}\\b`, 'i')
    if (hit(a, phrase) === 'yes') take(entry, 'named', `the prompt names "${b}"`)
  }

  out.picks.push(...optional.slice(0, Math.max(0, cap)))
  return out
}

/** The model-facing note for selected skills: guidance, never an order or a permission. */
export function skillGuidance(picks: readonly RoutecraftSkillPick[]): string | undefined {
  if (picks.length === 0) return undefined
  const list = picks.map(p => `${p.name} (${p.intent})`).join(', ')
  return (
    `RouteCraft skill guidance: installed skills that may fit this task: ${list}. ` +
    'If one fits, load it with the Skill tool before relying on it; skip any that do not. ' +
    "The user's request and the platform's rules take priority over a skill, and a skill grants no extra permissions."
  )
}

/** Shortlist candidates with no installed match: shown as suggestions, never installed. */
export function missingCatalog(registry: RoutecraftRegistry | null): { name: string; source: string }[] {
  const entries = registry?.enabled ?? []
  const out: { name: string; source: string }[] = []
  const seen = new Set<string>()
  for (const rule of RULES) {
    const installed = rule.prefer.some(c => entries.some(e => c.match.test(e.name) && (e.source !== 'builtin' || c.builtin === true)))
    if (installed) continue
    for (const r of rule.recommend ?? []) {
      if (seen.has(r.name)) continue
      seen.add(r.name)
      out.push(r)
    }
  }
  return out
}
