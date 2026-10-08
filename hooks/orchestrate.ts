// Bounded delegation: the specialist roles, the handoff contract, which
// spawns are admitted, and how a helper's end becomes a status. Pure.

import type { RoutecraftCategory, RoutecraftHelper, RoutecraftRole, RoutecraftSkillPick } from '../types'
import type { RouterConfig } from './config'
import { classify } from './policy'

export type HelperRole = 'scout' | 'builder' | 'reviewer' | 'verifier'
export const HELPER_ROLES: readonly HelperRole[] = ['scout', 'builder', 'reviewer', 'verifier']

const RESULT_CONTRACT =
  'End your final message with one line exactly like:\n' +
  'ROUTECRAFT_RESULT {"status":"done|partial|blocked|failed","changed_files":[],"checks":[{"cmd":"...","outcome":"pass|fail|not-run"}],"unresolved":[]}\n' +
  'Report real outcomes only: a check you did not run is "not-run", and anything incomplete is "partial", "blocked" or "failed", never "done".'

const READ_ONLY = ['Edit', 'Write', 'NotebookEdit', 'Agent']

export type HelperSpec = {
  name: HelperRole
  description: string
  prompt: string
  disallowedTools: string[]
  /** The role model the helper starts from; the spawn hook adjusts it per work unit. */
  baseRole: RoutecraftRole
  maxTurns: number
}

export const HELPERS: Record<HelperRole, HelperSpec> = {
  scout: {
    name: 'scout',
    description: 'RouteCraft Scout: read-only investigation that returns evidence with file:line references. Never edits.',
    prompt:
      'You are RouteCraft Scout, a read-only investigator. Answer the OBJECTIVE with evidence: cite file paths with line numbers, ' +
      'quote only the lines that matter, and separate facts from inferences. Do not edit files, do not run commands that change state ' +
      '(no installs, writes, commits, or network side effects), and do not start other agents. ' + RESULT_CONTRACT,
    disallowedTools: READ_ONLY,
    baseRole: 'light',
    maxTurns: 25,
  },
  builder: {
    name: 'builder',
    description: 'RouteCraft Builder: implements one clearly scoped change, only in the files it was assigned.',
    prompt:
      'You are RouteCraft Builder. Implement exactly the OBJECTIVE. Edit only the OWNED FILES (and new files under the owned paths); ' +
      'if the change needs other files, stop and report it as unresolved instead of editing them. Run the checks listed in ACCEPTANCE ' +
      'when you can and report their real outcomes. Do not commit, push, publish, or start other agents. ' + RESULT_CONTRACT,
    disallowedTools: ['Agent'],
    baseRole: 'engineering',
    maxTurns: 40,
  },
  reviewer: {
    name: 'reviewer',
    description: 'RouteCraft Reviewer: read-only review of a diff or contract with actionable, located findings.',
    prompt:
      'You are RouteCraft Reviewer, read-only. Review the diff or contract named in the OBJECTIVE. Report findings ordered by severity, ' +
      'each with file:line, the failure it causes, and a concrete fix. Do not edit files or start other agents; say so when you find nothing. ' +
      RESULT_CONTRACT,
    disallowedTools: READ_ONLY,
    baseRole: 'engineering',
    maxTurns: 20,
  },
  verifier: {
    name: 'verifier',
    description: 'RouteCraft Verifier: runs the relevant checks and reports real outcomes, without cleanup or publishing.',
    prompt:
      'You are RouteCraft Verifier. Run the checks named in ACCEPTANCE (tests, type checks, linters) and report each real outcome. ' +
      'Do not fix, reformat, clean up, commit, push, or publish anything, and do not start other agents. ' + RESULT_CONTRACT,
    disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'Agent'],
    baseRole: 'light',
    maxTurns: 20,
  },
}

export function helperRoleOf(subagentType: string): HelperRole | undefined {
  const m = /^routecraft:(scout|builder|reviewer|verifier)$/.exec(subagentType)
  return m ? (m[1] as HelperRole) : undefined
}

/** The model role for one helper given the work unit's difficulty. */
export function helperModelRole(role: HelperRole, category: RoutecraftCategory): RoutecraftRole {
  if (category === 'deep') return role === 'verifier' ? 'engineering' : role === 'scout' ? 'engineering' : 'deep'
  if (category === 'routine') return 'light'
  return HELPERS[role].baseRole === 'light' && role === 'scout' ? 'light' : 'engineering'
}

export type RunPlan = { steps: string[]; helpers: { role: HelperRole; parallel: boolean; focus: string }[] }

/** What `/route run` asks for: the smallest helper set that helps, never a fixed team. */
export function planRun(category: RoutecraftCategory, text: string, maxHelpers: number): RunPlan {
  // The classifier's own signals: negated, quoted or merely mentioned words ("the add function") do not count.
  const s = classify(text).signals
  const readOnly = /\bread[- ]only\b|\bdon'?t (?:change|modify|edit)\b|\bwithout (?:changing|editing)\b/i.test(text)
  const wantsReview = s.engineering.includes('review')
  const wantsChange = !readOnly && s.engineering.some(x => x === 'implement' || x === 'fix' || x === 'change' || x === 'refactor' || x === 'broad-edit')
  const helpers: RunPlan['helpers'] = []
  if (category === 'routine' || category === 'uncertain' || category === 'continuation') {
    return { steps: ['Small or unclear task: handle it directly in the main session; no helpers.'], helpers }
  }
  if (category === 'deep') {
    helpers.push({ role: 'scout', parallel: true, focus: 'map the relevant code paths and constraints' })
    if (maxHelpers >= 2) helpers.push({ role: 'scout', parallel: true, focus: 'gather counter-evidence, risks and prior decisions' })
    if (wantsChange) helpers.push({ role: 'builder', parallel: false, focus: 'implement the agreed change after synthesis' })
    if (wantsChange || wantsReview) helpers.push({ role: 'reviewer', parallel: false, focus: 'review the resulting diff' })
  } else if (wantsReview && !wantsChange) {
    helpers.push({ role: 'reviewer', parallel: false, focus: 'review the named diff or contract' })
  } else if (wantsChange) {
    helpers.push({ role: 'builder', parallel: false, focus: 'implement the scoped change in owned files' })
    helpers.push({ role: 'verifier', parallel: false, focus: 'run the relevant checks on the result' })
  } else {
    helpers.push({ role: 'scout', parallel: false, focus: 'investigate and report evidence' })
  }
  const steps = [
    ...helpers.map((h, i) => `${i + 1}. routecraft:${h.role}${h.parallel ? ' (parallel, read-only)' : ''}: ${h.focus}`),
    `${helpers.length + 1}. Main session synthesizes the results and owns completion.`,
  ]
  return { steps, helpers }
}

export function orchestrationContext(plan: RunPlan, skills: readonly RoutecraftSkillPick[], maxHelpers: number): string {
  const skillLine = skills.length ? skills.map(s => s.name).join(', ') : 'none selected'
  return [
    'RouteCraft orchestration (the user asked for this via /route run). Plan:',
    ...plan.steps,
    `Rules: at most ${maxHelpers} helpers at a time; helpers never start helpers; never give two builders overlapping files.`,
    'Dispatch each helper with the Agent tool, subagent_type exactly as listed (e.g. "routecraft:scout"). Each handoff prompt must contain these headed sections:',
    'OBJECTIVE, SKILLS, EVIDENCE, ACCEPTANCE, ALLOWED TOOLS, OWNED FILES (builders: the exact files or directories they may edit; read-only roles: "none").',
    `SKILLS for handoffs (guidance): ${skillLine}.`,
    'A helper whose ROUTECRAFT_RESULT is failed, blocked or partial, or that was canceled, is not a success: say so in your summary. You own synthesis and completion.',
    'If the task turns out small, skip the helpers and do it directly.',
  ].join('\n')
}

const SECTIONS = ['OBJECTIVE', 'SKILLS', 'EVIDENCE', 'ACCEPTANCE', 'ALLOWED TOOLS', 'OWNED FILES'] as const

export function missingSections(prompt: string): string[] {
  return SECTIONS.filter(s => !new RegExp(`(^|\\n)\\s*(?:#+\\s*)?\\**${s}\\**\\s*:?`, 'i').test(prompt))
}

/** Files a builder handoff claims, from its OWNED FILES section. */
export function ownedFiles(prompt: string): string[] {
  const m = /(?:^|\n)\s*(?:#+\s*)?\**OWNED FILES\**\s*:?\s*([\s\S]*?)(?=\n\s*(?:#+\s*)?\**(?:OBJECTIVE|SKILLS|EVIDENCE|ACCEPTANCE|ALLOWED TOOLS)\**\s*:|$)/i.exec(prompt)
  if (!m) return []
  return (m[1] ?? '')
    .split(/[\n,]+/)
    .map(s => s.replace(/^[\s*\-•`]+|[\s`]+$/g, ''))
    .filter(s => s.length > 0 && !/^none\.?$/i.test(s))
    .slice(0, 50)
}

function overlaps(a: string, b: string): boolean {
  const x = a.replace(/\/+$/, '')
  const y = b.replace(/\/+$/, '')
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
}

export type SpawnRequest = {
  subagentType: string
  prompt: string
  parentAgentId?: string
  /** True while the main turn is a /route run orchestration. */
  orchestrated: boolean
}

export type Admission =
  | { ok: true; role?: HelperRole; prompt: string; owns: string[]; notes: string[] }
  | { ok: false; reason: string }

/** Whether a spawn is admitted, and the handoff it runs with. Only RouteCraft's helpers (or a capped run) are held to the limits. */
export function admit(req: SpawnRequest, running: readonly RoutecraftHelper[], cfg: RouterConfig): Admission {
  const role = helperRoleOf(req.subagentType)
  const governed = role !== undefined || req.orchestrated || cfg.capAllAgents
  const notes: string[] = []
  if (!governed) return { ok: true, prompt: req.prompt, owns: [], notes }
  const live = running.filter(h => h.status === 'running')
  if (req.parentAgentId && !cfg.allowNested) {
    return { ok: false, reason: 'RouteCraft: helpers may not start helpers (nesting is off). Return your findings to the main session instead.' }
  }
  if (live.length >= cfg.maxHelpers) {
    return { ok: false, reason: `RouteCraft: ${live.length} helpers are already running (limit ${cfg.maxHelpers}). Wait for one to finish, then dispatch this one.` }
  }
  let prompt = req.prompt
  const owns = role === 'builder' ? ownedFiles(prompt) : []
  if (role === 'builder') {
    if (owns.length === 0) {
      return { ok: false, reason: 'RouteCraft: a builder handoff needs an OWNED FILES section naming the files or directories it may edit.' }
    }
    for (const h of live.filter(x => x.role === 'builder')) {
      const clash = owns.find(f => h.owns.some(g => overlaps(f, g)))
      if (clash) return { ok: false, reason: `RouteCraft: builder ${h.agentId.slice(0, 8)} already owns ${clash}. Serialize the edits: wait for it to finish.` }
      if (owns.length === 0 || h.owns.length === 0) return { ok: false, reason: 'RouteCraft: another builder is running without declared ownership; serialize builders.' }
    }
  }
  if (role) {
    const missing = missingSections(prompt)
    if (missing.length) notes.push(`handoff lacked ${missing.join(', ')}`)
    if (!/ROUTECRAFT_RESULT/.test(prompt)) prompt = `${prompt}\n\n${RESULT_CONTRACT}`
  }
  return { ok: true, role, prompt, owns, notes }
}

export type HelperOutcome = NonNullable<RoutecraftHelper['result']> | undefined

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

/** A helper's end as a status: canceled or errored runs are never successes. */
export function helperStatus(e: { isAborted: boolean; reason?: string; answer: string }): { status: RoutecraftHelper['status']; result: HelperOutcome } {
  if (e.isAborted || e.reason === 'aborted') return { status: 'canceled', result: parseResult(e.answer) }
  if (e.reason === 'error' || e.reason === 'refusal') return { status: 'failed', result: parseResult(e.answer) }
  const result = parseResult(e.answer)
  if (!result) return { status: 'unknown', result }
  const s = result.status.toLowerCase()
  const status: RoutecraftHelper['status'] = s === 'done' ? 'done' : s === 'partial' ? 'partial' : s === 'blocked' ? 'blocked' : s === 'failed' ? 'failed' : 'unknown'
  return { status, result }
}

/** Keep running helpers and the most recent finished ones, bounded. */
export function pruneHelpers(list: readonly RoutecraftHelper[], keepDone = 6): RoutecraftHelper[] {
  const running = list.filter(h => h.status === 'running')
  const done = list.filter(h => h.status !== 'running').sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, keepDone)
  return [...running, ...done]
}
