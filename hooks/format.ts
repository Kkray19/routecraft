// Plain-text views for /route output: the fallback on surfaces without Mod UI.

import type {
  RoutecraftActive,
  RoutecraftHelper,
  RoutecraftLock,
  RoutecraftPerf,
  RoutecraftWorkflow,
  RoutecraftMode,
  RoutecraftModelStatus,
  RoutecraftRecord,
  RoutecraftRegistry,
  RoutecraftUsageView,
} from '../types'
import type { RouterConfig } from './config'
import type { Decision } from './policy'
import type { SkillMatch } from './skills'
import type { RunPlan } from './orchestrate'
import { bar, cardView, criticalPath, deriveCards, isActive, mainCard, mainPhase, progressOf, workflowSummary } from './progress'
import type { Card } from './progress'
import { fmtTokens, fmtUsage } from './usage'

export function routeLabel(a: RoutecraftActive | null): string {
  if (!a) return 'no route yet'
  if (a.action === 'passthrough') return 'off (pass-through)'
  if (a.action === 'preserve') return `current model kept${a.observedModel ? ` (observed ${a.observedModel})` : ''}`
  const obs = a.observedModel ? ` → observed ${a.observedModel}` : ''
  return `${a.sendModel ?? a.model} [${a.status}]${obs}`
}

export function lockLabel(lock: RoutecraftLock | null): string {
  if (!lock) return 'none'
  return lock.source === 'user' ? `your /model choice: ${lock.model}` : `RouteCraft lock: ${lock.model}`
}

export function modelsTable(models: readonly RoutecraftModelStatus[], cfg: RouterConfig): string[] {
  return (['light', 'engineering', 'deep'] as const).map(role => {
    const alias = cfg.roles[role]
    const st = models.find(m => m.role === role)
    const parts = [
      `sends ${st?.resolvedId ?? 'unresolved'}${st?.resolvedBy ? ` (${st.resolvedBy})` : ''}`,
      `settings: ${st?.policy ?? 'unknown'}`,
      `probe: ${st?.probe ?? 'unprobed'}`,
      st?.observedId ? `observed: ${st.observedId}` : 'observed: not yet',
      ...(st?.failedInSession ? ['FAILED this session'] : []),
    ]
    return `  ${role.padEnd(11)} → ${alias.padEnd(8)} ${parts.join(' · ')}`
  })
}

/** Everything the Progress dashboard shows, as plain text (the fallback on surfaces without Mod UI). */
export function progressText(args: {
  workflow: RoutecraftWorkflow | null
  tasks: readonly RoutecraftHelper[]
  perf: RoutecraftPerf
  now: number
  expectedModel: (role: string) => string
  barWidth?: number
}): string[] {
  const { workflow: wf, tasks, perf, now } = args
  const w = args.barWidth ?? 16
  if (!wf && tasks.length === 0) return ['  no workflow or agents observed in this session yet']
  const cards = deriveCards(wf, tasks, args.expectedModel)
  const path = criticalPath(cards, perf, now)
  const out: string[] = []
  if (wf) {
    const sum = workflowSummary(wf, cards, path, now)
    out.push(`  ${sum.lines[0]}`)
    out.push(`  ${bar(sum.progress.fraction, w)} ${sum.progress.label}${sum.progress.note ? ` (${sum.progress.note})` : ''}`)
    out.push(...sum.lines.slice(2).map(l => `  ${l}`))
    const mc = mainCard(wf, tasks)
    const main = cardView(mc, now, path)
    out.push('', `  ${main.glyph} main session · ${wf.title} · ${mainPhase(wf, tasks)}`)
    out.push(`      ${main.timing}`)
    out.push(`      ${bar(main.progress.fraction, w)} ${main.progress.label}${main.progress.note ? ` (${main.progress.note})` : ''}`)
  }
  if (cards.length === 0) out.push('', '  no helper agents observed')
  for (const c of cards) {
    const v = cardView(c, now, path)
    out.push('', `  ${v.glyph} ${v.head}`, `      ${v.timing}`, `      ${bar(v.progress.fraction, w)} ${v.progress.label}${v.progress.note ? ` (${v.progress.note})` : ''}`)
    for (const d of v.details) out.push(`      · ${d}`)
  }
  return out
}

/** The same dashboard as structured data: what a script, a test or a screenshot-free check can read. */
export function progressSnapshot(args: {
  workflow: RoutecraftWorkflow | null
  tasks: readonly RoutecraftHelper[]
  perf: RoutecraftPerf
  now: number
  expectedModel: (role: string) => string
}) {
  const { workflow: wf, tasks, perf, now } = args
  const cards = deriveCards(wf, tasks, args.expectedModel)
  const path = criticalPath(cards, perf, now)
  const sum = wf ? workflowSummary(wf, cards, path, now) : null
  return {
    workflow: wf && sum
      ? {
          title: wf.title,
          orchestrated: wf.orchestrated,
          mainSession: mainPhase(wf, tasks),
          elapsedMs: (wf.endedAt ?? now) - wf.startedAt,
          ended: wf.endedAt !== undefined,
          progress: { basis: sum.progress.basis, done: sum.progress.done, total: sum.progress.total, fraction: sum.progress.fraction, label: sum.progress.label },
          counts: sum.counts,
          remaining: path.overall,
          longestChain: path.chain,
          scopeChanges: wf.scopeChanges,
          retries: wf.retries,
        }
      : null,
    tasks: cards.map(c => {
      const v = cardView(c, now, path)
      return {
        id: c.id,
        role: c.role,
        name: c.name,
        model: c.model,
        status: c.status,
        evidence: c.evidence,
        phase: c.phase ?? null,
        elapsedMs: c.status === 'pending' ? null : (c.endedAt ?? now) - c.startedAt,
        sinceActivityMs: c.lastActivityAt === undefined ? null : now - c.lastActivityAt,
        progress: { basis: v.progress.basis, done: v.progress.done, total: v.progress.total, fraction: v.progress.fraction, label: v.progress.label },
        remaining: path.perCard[c.id] ?? null,
        milestones: c.milestones.map(m => ({ name: m.name, done: m.doneAt !== undefined })),
        units: c.units ?? null,
        dependsOn: c.deps ?? [],
        waitingOn: c.waitingOn ?? null,
        blocked: c.blockedReason ?? null,
        attempt: c.attempt,
        retries: c.retries,
        scopeChanges: c.scopeChanges,
        outcome: c.outcome ?? null,
      }
    }),
  }
}

export function helpersSummary(tasks: readonly RoutecraftHelper[], max: number): string {
  const live = tasks.filter(isActive).length
  const bad = tasks.filter(t => t.status === 'failed' || t.status === 'canceled' || (t.status === 'blocked' && t.endedAt !== undefined)).length
  const unknown = tasks.filter(t => t.status === 'unknown').length
  return `${live}/${max} active${bad ? ` · ${bad} not ok` : ''}${unknown ? ` · ${unknown} unknown` : ''}`
}

export function usageLines(u: RoutecraftUsageView | null): string[] {
  if (!u) return ['  unknown (no measurement yet)']
  const out: string[] = []
  out.push(
    `  context window: ${u.contextPercent !== undefined ? `${u.contextPercent}%` : 'unknown'}${u.contextTokens !== undefined ? ` (${fmtTokens(u.contextTokens)} of ${fmtTokens(u.contextWindow ?? 0)})` : ''}`,
  )
  out.push(
    `  plan rate limits: ${u.rateLimits.length ? u.rateLimits.map(r => `${r.kind} ${r.percentUsed}%`).join(', ') : 'unknown (none reported; not on a subscription or no reading yet)'}`,
  )
  out.push(`  CLI cost ledger (API list-price estimate, not your bill): ${u.costLedgerUsd !== undefined ? `$${u.costLedgerUsd.toFixed(2)}` : 'unknown'}`)
  const models = Object.entries(u.byModel)
  if (models.length) {
    out.push('  observed per model (this session, API-reported tokens):')
    for (const [m, v] of models) out.push(`    ${m}: ${v.requests} req · ${fmtUsage(v)}`)
  }
  out.push('  No savings figure is shown: there is no measured baseline.')
  return out
}

export function statusText(args: {
  mode: RoutecraftMode
  cfg: RouterConfig
  active: RoutecraftActive | null
  pending: RoutecraftActive | null
  lock: RoutecraftLock | null
  models: readonly RoutecraftModelStatus[]
  helpers: readonly RoutecraftHelper[]
  workflow?: RoutecraftWorkflow | null
  perf?: RoutecraftPerf
  expectedModel?: (role: string) => string
  usage: RoutecraftUsageView | null
  registry: RoutecraftRegistry | null
  sessionModel: string
  now: number
  command: string
}): string {
  const a = args.active
  const lines = [
    `RouteCraft — mode ${args.mode}${args.mode === 'off' ? ' (prompts and requests pass through unchanged; no helpers)' : ''}`,
    `Session model (engine default for this session): ${args.sessionModel}`,
    `Overrides: ${lockLabel(args.lock)}`,
    `Last route: ${routeLabel(a)}`,
  ]
  if (a) {
    lines.push(`  category ${a.category}${a.category === 'continuation' ? ` of ${a.taskCategory}` : ''} · confidence ${a.confidence.toFixed(2)} · reasons ${a.reasons.join(', ')}`)
    for (const x of a.explain) lines.push(`  · ${x}`)
    lines.push(`  skills (guidance): ${a.skills.length ? a.skills.map(s => s.name).join(', ') : 'none'}${a.skills.length ? ` · invoked: ${a.skillsInvoked.length ? a.skillsInvoked.join(', ') : 'none so far'}` : ''}`)
    if (a.steps) lines.push(`  this turn: ${a.steps} request(s) · ${fmtUsage(a.usage)}`)
  }
  if (args.pending) lines.push(`Proposed for the next turn: ${args.pending.model ?? 'current model'} (${args.pending.category})`)
  lines.push('Model roles:', ...modelsTable(args.models, args.cfg))
  lines.push(
    `Progress (helpers ${helpersSummary(args.helpers, args.cfg.maxHelpers)}, nesting ${args.cfg.allowNested ? 'on' : 'off'}; /${args.command} progress for the full dashboard):`,
    ...progressText({ workflow: args.workflow ?? null, tasks: args.helpers, perf: args.perf ?? { v: 1, samples: {} }, now: args.now, expectedModel: args.expectedModel ?? (() => 'sonnet') }).slice(0, 14),
  )
  lines.push('Usage:', ...usageLines(args.usage))
  lines.push(`Skills inventory: ${args.registry ? `${args.registry.enabled.length} enabled commands/skills, ${args.registry.disabledPlugins.length} disabled plugins` : 'not scanned'} (/${args.command} skills)`)
  return lines.join('\n')
}

export function explainText(task: string, d: Decision, skills: SkillMatch, plan: RunPlan, sessionModel: string): string {
  const lines = [
    `Proposed route (dry run: no turn, no model call, no helpers, no settings change)`,
    `Task: ${task.length > 120 ? `${task.slice(0, 117)}...` : task}`,
    `Category: ${d.category}${d.category === 'continuation' ? ` of ${d.taskCategory}` : ''} · confidence ${d.confidence.toFixed(2)}`,
    `Model: ${d.action === 'route' ? d.model : d.action === 'passthrough' ? 'unchanged (routing off)' : `unchanged (${sessionModel})`} · role ${d.role ?? '—'}`,
    `Reasons: ${d.reasons.join(', ')}`,
    ...d.explain.map(x => `  · ${x}`),
    `Skills (guidance, up to 3 + required): ${skills.picks.length ? skills.picks.map(p => `${p.name} — ${p.why}${p.required ? ' (required)' : ''}`).join('; ') : 'none'}`,
  ]
  if (skills.excluded.length) lines.push(`Excluded: ${skills.excluded.map(x => `${x.name} (${x.why})`).join('; ')}`)
  if (skills.missing.length) lines.push(`Recommended but not installed (not installed automatically): ${skills.missing.map(m => `${m.name} from ${m.source}`).join('; ')}`)
  lines.push('Delegation if run with /route run:', ...plan.steps.map(s => `  ${s}`))
  return lines.join('\n')
}

export function historyText(recent: readonly RoutecraftRecord[]): string {
  if (recent.length === 0) return 'No routes recorded in this session yet.'
  return [
    'Recent routes (newest first; metadata only, no prompt text):',
    ...recent.slice(0, 20).map(r => {
      const t = new Date(r.at).toISOString().slice(11, 19)
      return `  ${t} ${r.category.padEnd(12)} ${(r.requested ?? 'kept').padEnd(8)} → ${r.observed ?? 'unknown'}${r.action === 'route' ? ` [${r.status}]` : ''} ${Math.round(r.durationMs / 1000)}s · ${r.steps} req · ${fmtUsage(r.usage)} · ${r.reasons.join(',')}${r.orchestrated ? ' · run' : ''}${r.helpers ? ` · ${r.helpers} helpers` : ''}`
    }),
  ].join('\n')
}

export function skillsText(reg: RoutecraftRegistry | null, missingCatalog: readonly { name: string; source: string }[]): string {
  if (!reg) return 'Skills not scanned yet: run /route refresh.'
  const bySource = new Map<string, string[]>()
  for (const e of reg.enabled) {
    const k = e.source
    bySource.set(k, [...(bySource.get(k) ?? []), e.name])
  }
  const lines = [`Installed and enabled (from the engine's command list, scanned ${new Date(reg.scannedAt).toISOString().slice(11, 19)}):`]
  for (const [src, names] of bySource) lines.push(`  ${src} (${names.length}): ${names.slice(0, 60).join(', ')}${names.length > 60 ? ', …' : ''}`)
  lines.push(`Installed but disabled plugins: ${reg.disabledPlugins.length ? reg.disabledPlugins.join(', ') : 'none'}`)
  lines.push('Recommended by the shortlist but not installed (suggestions only; nothing is installed for you):')
  for (const m of missingCatalog) lines.push(`  ${m.name} — ${m.source}`)
  return lines.join('\n')
}

export const HELP = (c: string) =>
  [
    `/${c} status — active policy, model, skills, helpers`,
    `/${c} explain <task> — side-effect-free proposed route`,
    `/${c} mode balanced|economy|quality|off`,
    `/${c} model auto|<alias or id> — set or release a manual lock`,
    `/${c} cache 5m|1h — the prompt-cache TTL the cost check assumes`,
    `/${c} skills — installed inventory · /${c} refresh [--probe] — rescan (probe makes one tiny request per role)`,
    `/${c} run <task> — run through routing with bounded delegation`,
    `/${c} progress [json|last|samples] — workflow and agent progress, evidence-based; /${c} history [--all] · /${c} reset [--all] · /${c} pane`,
  ].join('\n')
