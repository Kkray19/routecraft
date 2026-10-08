// RouteCraft's hooks module: wires the pure policy, skill registry and
// orchestration rules to the engine's events, state and interface.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  RoutecraftActive,
  RoutecraftHelper,
  RoutecraftMode,
  RoutecraftModelStatus,
  RoutecraftRecord,
  RoutecraftRole,
  RoutecraftUsageView,
} from '../types'
import type { RouterConfig } from './config'
import { MODES, familyOf, sanitizeConfig } from './config'
import { HELP, explainText, helpersLines, historyText, lockLabel, routeLabel, skillsText, statusText, usageLines } from './format'
import { HELPERS, HELPER_ROLES, admit, helperModelRole, helperRoleOf, helperStatus, orchestrationContext, planRun, pruneHelpers } from './orchestrate'
import type { ModelPolicy, PrevRoute } from './policy'
import { availability, classify, decide, policyFor, roleFor } from './policy'
import { buildRegistry, matchSkills, missingCatalog, skillGuidance } from './skills'
import { ZERO, add, addByModel, fmtUsage, fromApi, turnUsage } from './usage'

const modeA = atom({ plugin: 'routecraft', key: 'mode' } as const, 'balanced')
const activeA = atom({ plugin: 'routecraft', key: 'active' } as const, null)
const pendingA = atom({ plugin: 'routecraft', key: 'pending' } as const, null)
const lockA = atom({ plugin: 'routecraft', key: 'lock' } as const, null)
const baselineA = atom({ plugin: 'routecraft', key: 'baselineModel' } as const, null)
const modelsA = atom({ plugin: 'routecraft', key: 'models' } as const, [])
const helpersA = atom({ plugin: 'routecraft', key: 'helpers' } as const, [])
const recentA = atom({ plugin: 'routecraft', key: 'recent' } as const, [])
const registryA = atom({ plugin: 'routecraft', key: 'registry' } as const, null)
const usageA = atom({ plugin: 'routecraft', key: 'usage' } as const, null)
const runA = atom({ plugin: 'routecraft', key: 'run' } as const, null)
const noticeA = atom({ plugin: 'routecraft', key: 'notice' } as const, null)

const PANE = 'routecraft'
const CMD = 'route'
const RECENT_LIMIT = 30
/** Origins whose text is the person's own request (or this plugin's /route run). */
const CLASSIFIED_ORIGINS = new Set(['composer', 'bridge', 'sdk', 'scheduled-trigger', 'auto-continuation'])
/** Built-in agent types that inherit the parent's model, so routing them overrides nothing they chose. */
const INHERITING_TYPES = new Set(['general-purpose'])

type $ = EngineInterface

let ownsCommand = false

async function loadConfig($: $): Promise<RouterConfig> {
  try {
    return sanitizeConfig(await $.store.get('config'))
  } catch {
    return sanitizeConfig(undefined)
  }
}

async function saveConfig($: $, patch: Partial<RouterConfig>): Promise<RouterConfig> {
  const cfg = { ...(await loadConfig($)), ...patch }
  await $.store.set('config', { mode: cfg.mode, roles: cfg.roles, minConfidence: cfg.minConfidence, cacheStickyTokens: cfg.cacheStickyTokens, maxSkills: cfg.maxSkills, maxHelpers: cfg.maxHelpers, allowNested: cfg.allowNested, capAllAgents: cfg.capAllAgents, historyLimit: cfg.historyLimit })
  return cfg
}

async function modelPolicy($: $): Promise<{ policy: ModelPolicy; enabledPlugins: unknown }> {
  try {
    const s = await $.settings.read()
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)
    return { policy: { available: list(s.availableModels), denied: list(s.deniedModels) }, enabledPlugins: s.enabledPlugins }
  } catch {
    return { policy: {}, enabledPlugins: undefined }
  }
}

function modelStatuses(cfg: RouterConfig, policy: ModelPolicy, prev: readonly RoutecraftModelStatus[]): RoutecraftModelStatus[] {
  return (['light', 'engineering', 'deep'] as const).map(role => {
    const alias = cfg.roles[role]
    const old = prev.find(p => p.role === role && p.alias === alias)
    return {
      role,
      alias,
      policy: policyFor(alias, policy),
      probe: old?.probe ?? 'unprobed',
      ...(old?.observedId ? { observedId: old.observedId } : {}),
      ...(old?.failedInSession ? { failedInSession: true } : {}),
    }
  })
}

async function refreshUsage($: $) {
  try {
    const u = await $.session.usage()
    const now = await $.clock.now()
    await update($, usageA, prev => ({
      byModel: prev?.byModel ?? {},
      contextPercent: u.context.percent,
      contextTokens: u.context.tokens,
      contextWindow: u.context.window,
      rateLimits: u.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, ...(r.resetsAt ? { resetsAt: r.resetsAt } : {}) })),
      ...(u.cost ? { costLedgerUsd: u.cost.usd } : {}),
      measuredAt: now,
    }))
  } catch {
    // Usage stays "unknown" in the views.
  }
}

async function refreshRegistry($: $, probe: boolean): Promise<string[]> {
  const notes: string[] = []
  const cfg = await loadConfig($)
  const { policy, enabledPlugins } = await modelPolicy($)
  const now = await $.clock.now()
  try {
    const cmds = await $.command.list()
    await update($, registryA, () => buildRegistry(cmds, enabledPlugins, now))
  } catch (err) {
    notes.push(`skill scan failed: ${String(err).slice(0, 120)}`)
  }
  let statuses = modelStatuses(cfg, policy, await read($, modelsA))
  if (probe) {
    const probed: RoutecraftModelStatus[] = []
    for (const st of statuses) {
      if (st.policy === 'blocked') {
        probed.push(st)
        continue
      }
      let verdict: RoutecraftModelStatus['probe'] = 'error'
      try {
        const r = await $.model.complete({ model: st.alias, prompt: 'Reply with the single word OK.', maxTokens: 5, timeoutMs: 30_000 })
        if (r.isAnswered || r.reason === 'empty-reply') verdict = 'ok'
        else if (r.reason === 'api-error') {
          const kind = String(r.error)
          verdict =
            kind === 'rate_limit' || r.status === 429 ? 'rate-limited'
            : kind === 'authentication_failed' || r.status === 401 || r.status === 403 ? 'auth'
            : r.status === 402 || /billing|credit|quota/.test(kind) ? 'billing'
            : r.status === 404 || kind === 'invalid_request' || kind === 'not_found' ? 'unavailable'
            : 'error'
        }
      } catch {
        // The engine refused to send it (a blocked model): unavailable here.
        verdict = 'unavailable'
      }
      const { failedInSession, ...rest } = st
      probed.push({ ...rest, probe: verdict, ...(failedInSession && verdict !== 'ok' ? { failedInSession } : {}) })
      notes.push(`${st.role} → ${st.alias}: ${verdict}`)
    }
    statuses = probed
  }
  await update($, modelsA, () => statuses)
  await refreshUsage($)
  return notes
}

function snapshotActive(d: ReturnType<typeof decide>, now: number, skills: RoutecraftActive['skills'], orchestrated: boolean): RoutecraftActive {
  return {
    turnId: null,
    category: d.category,
    taskCategory: d.taskCategory,
    role: d.role,
    model: d.model,
    action: d.action,
    status: 'proposed',
    confidence: d.confidence,
    reasons: d.reasons,
    explain: d.explain,
    skills,
    skillsInvoked: [],
    orchestrated,
    startedAt: now,
    steps: 0,
    usage: { ...ZERO },
  }
}

/** Everything `decide` needs, read without writing anything (explain shares it). */
async function routeContext($: $) {
  const cfg = await loadConfig($)
  const mode = (await read($, modeA)) as RoutecraftMode
  const active = await read($, activeA)
  const lock = await read($, lockA)
  const models = await read($, modelsA)
  const usage = await read($, usageA)
  const { policy } = await modelPolicy($)
  const sessionModel = await $.session.model()
  const now = await $.clock.now()
  const prev: PrevRoute | null = active ? { taskCategory: active.taskCategory, role: active.role, model: active.model, at: active.startedAt } : null
  return { cfg, ctx: { mode, config: cfg, now, prev, sessionModel, lock, models, policy, contextTokens: usage?.contextTokens }, active }
}

async function detectUserLock($: $) {
  const baseline = await read($, baselineA)
  const current = await $.session.model()
  const lock = await read($, lockA)
  if (baseline === null) {
    await update($, baselineA, () => current)
    return
  }
  if (current !== baseline) {
    if (lock?.source !== 'user' || lock.model !== current) {
      const now = await $.clock.now()
      await update($, lockA, () => ({ source: 'user' as const, model: current, since: now }))
    }
  } else if (lock?.source === 'user') {
    await update($, lockA, () => null)
  }
}

async function persistRecord($: $, rec: RoutecraftRecord, limit: number) {
  try {
    const sid = await $.session.id()
    const key = `history:${sid}`
    const prev = await $.store.get(key)
    const list = Array.isArray(prev) ? (prev as RoutecraftRecord[]) : []
    await $.store.set(key, [rec, ...list].slice(0, limit))
    const idx = await $.store.get('sessions')
    const sessions = (Array.isArray(idx) ? (idx as string[]) : []).filter(s => s !== sid)
    const keep = [sid, ...sessions].slice(0, 20)
    for (const old of sessions.slice(19)) await $.store.delete(`history:${old}`)
    await $.store.set('sessions', keep)
  } catch {
    // History is a convenience: a failed write never affects routing.
  }
}

async function resetSession($: $) {
  await update($, activeA, () => null)
  await update($, pendingA, () => null)
  await update($, runA, () => null)
  await update($, recentA, () => [])
  await update($, helpersA, list => list.filter(h => h.status === 'running'))
  await update($, noticeA, () => null)
}

async function setMode($: $, mode: RoutecraftMode) {
  await saveConfig($, { mode })
  await update($, modeA, () => mode)
  if (mode === 'off') {
    await update($, pendingA, () => null)
    await update($, runA, () => null)
  }
}

async function releaseLock($: $) {
  const current = await $.session.model()
  await update($, lockA, () => null)
  await update($, baselineA, () => current)
}

async function openPane($: $) {
  await $.ui.open({ id: PANE, title: 'RouteCraft' })
}

/** Sends a /route run task: the plan as a model-only note, then the task text as typed. */
async function startRun($: $, task: string, note: string) {
  let text = task
  if (note) {
    try {
      const appended = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } })
      if ('deny' in appended && appended.deny) throw new Error(appended.deny)
    } catch {
      // Where the note cannot be appended on its own, it follows the task, labeled, never replacing it.
      text = `${task}\n\n[RouteCraft /route run note]\n${note}`
    }
  }
  try {
    await $.prompt.submit({ text, asUser: true })
  } catch (err) {
    await update($, runA, () => null)
    await update($, pendingA, () => null)
    $.ui.toast(`RouteCraft: the run was not started (${String(err).slice(0, 120)})`)
  }
}

async function runCommand($: $, args: string): Promise<string> {
  const [sub = 'status', ...restParts] = args.trim().split(/\s+/)
  const rest = args.trim().slice(sub.length).trim()
  const cfg = await loadConfig($)
  switch (sub.toLowerCase()) {
    case '':
    case 'status': {
      await refreshUsage($)
      const now = await $.clock.now()
      return statusText({
        mode: (await read($, modeA)) as RoutecraftMode,
        cfg,
        active: await read($, activeA),
        pending: await read($, pendingA),
        lock: await read($, lockA),
        models: await read($, modelsA),
        helpers: await read($, helpersA),
        usage: await read($, usageA),
        registry: await read($, registryA),
        sessionModel: await $.session.model(),
        now,
        command: CMD,
      })
    }
    case 'explain': {
      if (!rest) return `Usage: /${CMD} explain <task>`
      const { ctx } = await routeContext($)
      const d = decide(rest, ctx)
      const skills = d.action === 'passthrough' ? { picks: [], missing: [], excluded: [] } : matchSkills(rest, d.taskCategory, await read($, registryA), cfg.maxSkills)
      return explainText(rest, d, skills, planRun(d.taskCategory, rest, cfg.maxHelpers), ctx.sessionModel)
    }
    case 'mode': {
      const m = restParts[0]?.toLowerCase()
      if (!m || !(MODES as readonly string[]).includes(m)) return `Usage: /${CMD} mode ${MODES.join('|')} (now ${await read($, modeA)})`
      await setMode($, m as RoutecraftMode)
      return m === 'off' ? 'RouteCraft is off: prompts and model requests pass through unchanged and no helpers start.' : `RouteCraft mode: ${m}.`
    }
    case 'model': {
      const m = restParts[0]
      if (!m) return `Usage: /${CMD} model auto|<alias or id>. Current override: ${lockLabel(await read($, lockA))}`
      if (m === 'auto') {
        await releaseLock($)
        return 'Released: RouteCraft routes by task again, and the current /model choice becomes the new baseline.'
      }
      if (!/^[A-Za-z0-9._\-[\]]{2,80}$/.test(m)) return 'That does not look like a model alias or id.'
      const { policy } = await modelPolicy($)
      const av = availability(m, await read($, modelsA), policy)
      if (!av.ok) return `Not locked: ${av.why}.`
      const now = await $.clock.now()
      await update($, lockA, () => ({ source: 'route' as const, model: m, since: now }))
      return `Locked main-session turns to ${m} (${av.why}). /${CMD} model auto releases it. A later /model choice takes precedence.`
    }
    case 'skills': {
      const reg = await read($, registryA)
      return skillsText(reg, missingCatalog(reg))
    }
    case 'refresh': {
      const probe = restParts.includes('--probe')
      const notes = await refreshRegistry($, probe)
      return [
        `Rescanned installed skills and model settings${probe ? ' and probed each role with one tiny request' : ' (no model calls; add --probe to verify availability)'}.`,
        ...notes,
      ].join('\n')
    }
    case 'run': {
      if (!rest) return `Usage: /${CMD} run <task>`
      if ((await read($, modeA)) === 'off') return `Routing is off, so /${CMD} run starts nothing. Send the task directly, or /${CMD} mode balanced first.`
      await detectUserLock($)
      const { ctx } = await routeContext($)
      const d = decide(rest, ctx)
      const match = matchSkills(rest, d.taskCategory, await read($, registryA), cfg.maxSkills)
      const plan = planRun(d.taskCategory, rest, cfg.maxHelpers)
      // The route is set here, not by prompt.submit: a plugin's own submission may not pass its own hooks.
      await update($, pendingA, () => snapshotActive(d, ctx.now, match.picks, plan.helpers.length > 0))
      await update($, runA, () => ({ text: rest, plan: plan.steps, createdAt: ctx.now }))
      const notes = plan.helpers.length > 0 ? [orchestrationContext(plan, match.picks, cfg.maxHelpers)] : []
      const guidance = skillGuidance(match.picks)
      if (guidance) notes.push(guidance)
      // The host refuses a submit made inside command.run (it would wait on this turn): start it from a timer.
      $.clock.after(0, () => {
        void startRun($, rest, notes.join('\n\n'))
      })
      return [`Routing this task (${d.category}, model ${d.model ?? 'unchanged'}); your text is sent as typed:`, ...plan.steps.map(s => `  ${s}`)].join('\n')
    }
    case 'history':
      return historyText(await read($, recentA))
    case 'reset': {
      await resetSession($)
      if (restParts.includes('--all')) {
        for (const k of await $.store.keys()) if (k.startsWith('history:') || k === 'sessions' || k === 'config') await $.store.delete(k)
        await update($, modeA, () => 'balanced')
        await releaseLock($)
        return 'Cleared this session\'s routes and all stored RouteCraft history and settings (mode back to balanced).'
      }
      return 'Cleared this session\'s route, pending plan and recent history. Running helpers are kept until they finish.'
    }
    case 'pane':
      await openPane($)
      return 'RouteCraft pane opened.'
    case 'help':
      return HELP(CMD)
    default:
      return `Unknown subcommand "${sub}".\n${HELP(CMD)}`
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      const cfg = await loadConfig($)
      await update($, modeA, () => cfg.mode)
      const existing = (await $.command.list()).find(c => c.name === CMD)
      if (!existing || existing.plugin === 'routecraft') {
        ownsCommand = true
        await $.command.register({ name: CMD, description: 'RouteCraft: model, skill and agent routing (status, explain, mode, model, skills, refresh, run, history, reset)', argumentHint: '[status|explain <task>|mode <m>|model <m>|skills|refresh|run <task>|history|reset|pane]', immediate: true })
      } else {
        $.ui.log(`/${CMD} belongs to ${existing.plugin ?? existing.source}; RouteCraft's command is not registered`)
      }
      for (const role of HELPER_ROLES) {
        const h = HELPERS[role]
        try {
          await $.agent.register({ name: h.name, description: h.description, prompt: h.prompt, disallowedTools: h.disallowedTools, model: cfg.roles[h.baseRole], maxTurns: h.maxTurns })
        } catch (err) {
          $.ui.log(`agent routecraft:${role} not registered: ${String(err).slice(0, 120)}`)
        }
      }
      await detectUserLock($)
      await refreshRegistry($, false)
      $.clock.every(15_000, () => {
        void reconcileHelpers($)
      })
    } catch (err) {
      $.ui.log(`setup incomplete: ${String(err).slice(0, 160)}`)
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      try {
        await resetSession($)
      } catch {
        // A stale route is also cleared by its turn id never matching again.
      }
    }
    return next(e)
  })

  on('command.run', { command: 'model' }, async ($, e, next) => {
    const result = await next(e)
    try {
      await detectUserLock($)
    } catch {
      // The /model command itself has already run.
    }
    return result
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    let input = e
    try {
      const mode = (await read($, modeA)) as RoutecraftMode
      const origin = (e.origin ?? { kind: 'unclassified' }) as { kind: string; name?: string }
      const run = await read($, runA)
      const now = await $.clock.now()
      // /route run already set this prompt's route and orchestration note; keep them.
      const isOwnRun = run !== null && e.text.startsWith(run.text) && now - run.createdAt < 10 * 60_000
      if (run !== null) await update($, runA, () => null)
      if (mode === 'off') {
        await update($, pendingA, () => null)
      } else if (isOwnRun) {
        // Nothing to add: the pending route and the appended note stand.
      } else if (CLASSIFIED_ORIGINS.has(origin.kind)) {
        await detectUserLock($)
        const { cfg, ctx, active } = await routeContext($)
        const d = decide(e.text, ctx)
        const match = d.category === 'continuation' ? { picks: active?.skills ?? [], missing: [], excluded: [] } : matchSkills(e.text, d.taskCategory, await read($, registryA), cfg.maxSkills)
        const context: string[] = []
        const guidance = d.category === 'continuation' ? undefined : skillGuidance(match.picks)
        if (guidance) context.push(guidance)
        await update($, pendingA, () => snapshotActive(d, ctx.now, match.picks, false))
        if (context.length) input = { ...e, context: [...(e.context ?? []), ...context] }
      }
    } catch (err) {
      $.ui.log(`routing skipped for this prompt: ${String(err).slice(0, 120)}`)
      input = e
    }
    return next(input)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    try {
      const mode = await read($, modeA)
      const pending = await read($, pendingA)
      const active = await read($, activeA)
      const now = await $.clock.now()
      if (mode === 'off') {
        await update($, activeA, () => null)
      } else if (pending) {
        await update($, activeA, () => ({ ...pending, turnId: e.turnId, startedAt: now }))
      } else if (active) {
        // A turn with no classified prompt (a notification, a continuation) keeps the task's route.
        await update($, activeA, () => ({
          ...active,
          turnId: e.turnId,
          category: 'continuation' as const,
          reasons: [...active.reasons.filter(r => r !== 'CARRIED'), 'CARRIED'],
          status: 'proposed' as const,
          startedAt: now,
          steps: 0,
          usage: { ...ZERO },
          skillsInvoked: [],
          orchestrated: false,
        }))
      }
      await update($, pendingA, () => null)
    } catch {
      // Without a bound route the turn runs on the engine's model.
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    let target: string | null = null
    try {
      if (e.agentId === undefined && (await read($, modeA)) !== 'off') {
        const a = await read($, activeA)
        if (a && a.turnId === e.turnId && a.action === 'route' && a.model) {
          const models = await read($, modelsA)
          const failed = models.some(m => m.failedInSession && familyOf(m.alias) === familyOf(a.model))
          if (!failed && (familyOf(a.model) === undefined || familyOf(a.model) !== familyOf(e.model))) target = a.model
        }
      }
    } catch {
      target = null
    }

    const sent = target ? { ...e, model: target } : e
    let chunks = 0
    let fellBack = false
    let result
    const stream = next(sent)
    let settled = false
    try {
      while (true) {
        const r = await stream.next()
        if (r.done) {
          result = r.value
          break
        }
        chunks += 1
        yield r.value
      }
      settled = true
    } catch (err) {
      settled = true
      // Only a request that failed before anything streamed is retried, once, on the engine's own model.
      if (!target || chunks > 0 || next.signal.aborted) throw err
      fellBack = true
    } finally {
      // Closed from above mid-stream (an interrupt): close the request beneath too, never replay it.
      if (!settled) await stream.return(undefined as never).catch(() => undefined)
    }
    if (!fellBack && target && chunks === 0 && result && result.stopReason === null && result.usage === null && !next.signal.aborted) fellBack = true
    if (fellBack) result = yield* next(e)

    try {
      const now = await $.clock.now()
      const u = fromApi(result?.usage ?? null)
      const answered = result?.usage?.model
      if (answered) await update($, usageA, v => addByModel(v, answered, u, now))
      if (e.agentId === undefined) {
        await update($, activeA, a => {
          if (!a || a.turnId !== e.turnId) return a
          const observed = answered ?? a.observedModel
          const status = fellBack ? ('fallback' as const) : target && answered ? ('observed' as const) : target ? ('applied' as const) : a.status
          return {
            ...a,
            steps: a.steps + 1,
            usage: add(a.usage, u),
            ...(a.originalModel ? {} : { originalModel: e.model }),
            ...(observed ? { observedModel: observed } : {}),
            status: a.status === 'fallback' ? a.status : status,
            reasons: fellBack && !a.reasons.includes('FALLBACK_ORIGINAL') ? [...a.reasons, 'FALLBACK_ORIGINAL'] : a.reasons,
          }
        })
        if (fellBack && target) {
          await update($, modelsA, list => list.map(m => (familyOf(m.alias) === familyOf(target) ? { ...m, failedInSession: true } : m)))
          $.ui.toast(`RouteCraft: ${target} failed before streaming; this request went to ${e.model}. ${target} is skipped for the rest of the session.`)
        } else if (target && answered) {
          await update($, modelsA, list => list.map(m => (familyOf(m.alias) === familyOf(answered) ? { ...m, observedId: answered } : m)))
        }
      }
    } catch {
      // Bookkeeping never disturbs the response already streamed.
    }
    return result!
  })

  on('turn.complete', async ($, e, next) => {
    try {
      const now = await $.clock.now()
      if (e.agentId !== undefined) {
        const helpers = await read($, helpersA)
        if (helpers.some(h => h.agentId === e.agentId && h.status === 'running')) {
          const { status, result } = helperStatus({ isAborted: e.isAborted, reason: (e as { reason?: string }).reason, answer: e.answer })
          await update($, helpersA, list =>
            pruneHelpers(list.map(h => (h.agentId === e.agentId ? { ...h, status, endedAt: now, ...(result ? { result } : {}), ...(e.usage?.model ? { model: e.usage.model } : {}) } : h))),
          )
          if (status !== 'done') $.ui.toast(`RouteCraft: helper ${e.agentId.slice(0, 8)} ended ${status}`)
        }
      } else {
        const a = await read($, activeA)
        if (a && a.turnId === e.turnId) {
          const cfg = await loadConfig($)
          const { usage } = turnUsage(a.usage, a.steps, e.usage)
          const helpers = (await read($, helpersA)).filter(h => h.startedAt >= a.startedAt).length
          const rec: RoutecraftRecord = {
            at: now,
            turn: e.turnId.slice(0, 8),
            category: a.category,
            role: a.role,
            requested: a.action === 'route' ? a.model : null,
            observed: a.observedModel ?? e.usage?.model ?? null,
            action: a.action,
            status: e.isAborted ? 'failed' : a.status,
            reasons: e.isAborted ? [...a.reasons, 'TURN_ABORTED'] : a.reasons,
            confidence: a.confidence,
            durationMs: e.durationMs,
            steps: a.steps,
            usage,
            skills: a.skills.map(s => s.name),
            helpers,
            orchestrated: a.orchestrated,
          }
          await update($, recentA, list => [rec, ...list].slice(0, RECENT_LIMIT))
          await persistRecord($, rec, cfg.historyLimit)
        }
        await refreshUsage($)
        await reconcileHelpers($)
      }
    } catch {
      // The answer is shown as it was either way.
    }
    return next(e)
  })

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const result = await next(e)
    try {
      if (e.agentId === undefined && !result.deny && !result.isError) {
        const name = String((e as { skill?: unknown }).skill ?? '')
        if (name) await update($, activeA, a => (a && !a.skillsInvoked.includes(name) ? { ...a, skillsInvoked: [...a.skillsInvoked, name] } : a))
      }
    } catch {
      // Observation only.
    }
    return result
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    let input = e
    let origin: RoutecraftHelper['origin'] = 'claude'
    let role: string = 'other'
    let owns: string[] = []
    let denied: string | undefined
    try {
      if ((await read($, modeA)) !== 'off' && !e.workflow && !e.fork) {
        const cfg = await loadConfig($)
        const active = await read($, activeA)
        const helpers = await read($, helpersA)
        const orchestrated = Boolean(active?.orchestrated) && e.parentAgentId === undefined
        origin = orchestrated ? 'orchestrated' : 'claude'
        const adm = admit({ subagentType: e.subagentType, prompt: e.prompt, parentAgentId: e.parentAgentId, orchestrated }, helpers, cfg)
        if (!adm.ok) {
          denied = adm.reason
        } else {
          const hr = helperRoleOf(e.subagentType)
          role = hr ?? e.subagentType
          owns = adm.owns
          let model: string | undefined
          if (e.model === undefined && (hr || INHERITING_TYPES.has(e.subagentType))) {
            // The work unit's own difficulty picks the child's model; the parent's route is not copied.
            const c = classify(e.prompt)
            const wanted: RoutecraftRole | null = hr ? helperModelRole(hr, c.category === 'uncertain' ? (active?.taskCategory ?? 'engineering') : c.category) : c.confidence >= cfg.minConfidence ? roleFor(cfg.mode, c) : null
            if (wanted) {
              const alias = cfg.roles[wanted]
              const { policy } = await modelPolicy($)
              if (availability(alias, await read($, modelsA), policy).ok) model = alias
            }
          }
          if (model || adm.prompt !== e.prompt) input = { ...e, prompt: adm.prompt, ...(model ? { model } : {}) }
        }
      }
    } catch {
      input = e
      denied = undefined
    }
    if (denied) {
      $.ui.toast(denied)
      return { deny: denied }
    }
    const out = await next(input)
    try {
      if (!out.deny && out.agentId) {
        const now = await $.clock.now()
        const helper: RoutecraftHelper = { agentId: out.agentId, type: e.subagentType, role, description: e.description.slice(0, 80), model: out.model, origin, status: 'running', startedAt: now, owns }
        await update($, helpersA, list => pruneHelpers([...list.filter(h => h.agentId !== helper.agentId), helper]))
      }
    } catch {
      // The spawn stands; only its row in the pane is missing.
    }
    return out
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'route' }, async ($, e, next) => {
    // Answer /route only when RouteCraft registered it; never another plugin's command.
    if (!ownsCommand) return next(e)
    try {
      return { text: await runCommand($, e.args) }
    } catch (err) {
      return { text: `RouteCraft: ${String(err).slice(0, 300)}` }
    }
  }).catch(($, e, next) => (next.called || !ownsCommand ? next(e) : { text: 'RouteCraft: the command failed; routing is unchanged.' }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const mode = await read($, modeA)
    const active = await read($, activeA)
    const pending = await read($, pendingA)
    const lock = await read($, lockA)
    const helpers = await read($, helpersA)
    const notice = await read($, noticeA)
    const cols = e.props.bodyColumns
    const running = helpers.filter(h => h.status === 'running').length
    const failed = helpers.filter(h => h.status === 'failed' || h.status === 'canceled' || h.status === 'blocked').length
    const shown = pending ?? active
    const model =
      mode === 'off' ? 'off'
      : lock?.source === 'user' && (!shown || shown.action !== 'route') ? `${lock.model} (your /model)`
      : !shown ? '—'
      : shown.action === 'route' ? `${shown.model} ${pending ? 'proposed' : shown.status}`
      : `kept ${shown.observedModel ?? ''}`.trim()
    const cat = shown ? (shown.category === 'continuation' ? `cont:${shown.taskCategory}` : shown.category) : '—'
    const skills = shown?.skills.length ? shown.skills.map(s => s.name.split(':').pop()).join(', ') : 'none'
    const narrow = cols < 72
    const line =
      mode === 'off' ? (narrow ? 'RouteCraft off' : 'RouteCraft off: prompts and requests pass through unchanged')
      : narrow ? `RC ${mode.slice(0, 3)} · ${model} · ${cat} · ${shown?.skills.length ?? 0}sk · ${running}h`
      : `RouteCraft ${mode} · ${model} · ${cat} · skills: ${skills} · helpers ${running}/${(await loadConfig($)).maxHelpers}${failed ? ` (${failed} not ok)` : ''}`
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor={mode === 'off'} wrap="truncate-end">
            {line}
          </Text>
          <Button key="rc-pane" label={narrow ? '≡' : 'Route'} hotkey="r" plain onPress={() => void openPane($)} />
          <Button
            key="rc-mode"
            label={narrow ? 'M' : 'Mode'}
            hotkey="m"
            plain
            dimColor
            onPress={() => void setMode($, MODES[(MODES.indexOf(mode as RoutecraftMode) + 1) % MODES.length]!)}
          />
        </Box>
        {notice ? <Text color="warning" wrap="truncate-end">{notice}</Text> : null}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const cfg = await loadConfig($)
    const mode = (await read($, modeA)) as RoutecraftMode
    const active = await read($, activeA)
    const pending = await read($, pendingA)
    const lock = await read($, lockA)
    const models = await read($, modelsA)
    const helpers = await read($, helpersA)
    const recent = await read($, recentA)
    const usage = (await read($, usageA)) as RoutecraftUsageView | null
    const now = await $.clock.now()
    const cols = Math.max(20, e.props.bodyColumns)
    const cut = (s: string) => (s.length > cols ? `${s.slice(0, cols - 1)}…` : s)
    const shown = pending ?? active
    const section = (title: string) => (
      <Text bold color="claude">
        {title}
      </Text>
    )
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {MODES.map(m => (
            <Button key={`rc-mode-${m}`} label={m} variant={m === mode ? 'primary' : 'secondary'} onPress={() => void setMode($, m)} />
          ))}
        </Box>
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          <Button key="rc-unlock" label="Model: auto" dimColor={!lock} onPress={() => void releaseLock($)} />
          <Button key="rc-refresh" label="Rescan" onPress={() => void refreshRegistry($, false)} />
          <Button key="rc-reset" label="Reset session" onPress={() => void resetSession($)} />
        </Box>
        {section(pending ? 'Proposed route (next turn)' : 'Route')}
        <Text wrap="wrap">{cut(`${routeLabel(shown)} · ${shown ? `${shown.category} · conf ${shown.confidence.toFixed(2)}` : ''}`)}</Text>
        {(shown?.explain ?? []).map((x, i) => (
          <Text key={`rc-why-${i}`} dimColor wrap="wrap">
            · {x}
          </Text>
        ))}
        <Text dimColor wrap="wrap">
          {cut(`Reasons: ${shown?.reasons.join(', ') ?? '—'}`)}
        </Text>
        <Text wrap="wrap">{`Override: ${lockLabel(lock)}`}</Text>
        <Text wrap="wrap">
          {cut(`Skills (guidance): ${shown?.skills.length ? shown.skills.map(s => s.name).join(', ') : 'none'}${shown?.skills.length ? ` · invoked: ${shown.skillsInvoked.join(', ') || 'none yet'}` : ''}`)}
        </Text>
        {section('Models')}
        {(['light', 'engineering', 'deep'] as const).map(role => {
          const st = models.find(m => m.role === role)
          return (
            <Text key={`rc-model-${role}`} wrap="truncate-end">
              {`${role}: ${cfg.roles[role]} · ${st?.policy ?? 'unknown'} · ${st?.failedInSession ? 'failed this session' : st?.observedId ? `observed ${st.observedId}` : st?.probe === 'ok' ? 'probe ok' : `unverified (${st?.probe ?? 'unprobed'})`}`}
            </Text>
          )
        })}
        {section(`Helpers (${helpers.filter(h => h.status === 'running').length}/${cfg.maxHelpers} running)`)}
        {helpersLines(helpers, now).map((l, i) => (
          <Text key={`rc-helper-${i}`} wrap="truncate-end" color={/^\s+(failed|canceled|blocked)/.test(l) ? 'error' : undefined}>
            {l.trim()}
          </Text>
        ))}
        {section('Recent routes')}
        {recent.length === 0 ? <Text dimColor>none yet</Text> : null}
        {recent.slice(0, 6).map((r, i) => (
          <Text key={`rc-recent-${i}`} wrap="truncate-end" dimColor={i > 0}>
            {`${r.category} → ${r.requested ?? 'kept'} (observed ${r.observed ?? 'unknown'}) [${r.status}] ${r.steps} req · ${fmtUsage(r.usage)}`}
          </Text>
        ))}
        {section('Observed usage')}
        {usageLines(usage).map((l, i) => (
          <Text key={`rc-usage-${i}`} dimColor wrap="wrap">
            {l.trim()}
          </Text>
        ))}
      </Box>
    )
  })
}

async function reconcileHelpers($: $) {
  try {
    const helpers = await read($, helpersA)
    if (!helpers.some(h => h.status === 'running')) return
    const live = await $.agent.list()
    const now = await $.clock.now()
    await update($, helpersA, list =>
      pruneHelpers(
        list.map(h => {
          if (h.status !== 'running') return h
          const info = live.find(x => x.id === h.agentId)
          if (!info) return now - h.startedAt > 30 * 60_000 ? { ...h, status: 'unknown' as const, endedAt: now } : h
          if (info.status === 'failed') return { ...h, status: 'failed' as const, endedAt: now }
          if (info.status === 'killed') return { ...h, status: 'canceled' as const, endedAt: now }
          return h
        }),
      ),
    )
  } catch {
    // Reconciling is best effort; turn.complete is the primary signal.
  }
}
