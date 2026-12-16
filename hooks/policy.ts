// The routing policy: pure functions from a prompt and the router's context
// to a decision. No model calls, no I/O, so every rule is testable offline.

import type {
  RoutecraftAction,
  RoutecraftCategory,
  RoutecraftLock,
  RoutecraftMode,
  RoutecraftModelStatus,
  RoutecraftRole,
} from '../types'
import type { CacheMap, TurnShape } from './cache'
import { cacheCheck, newestServed, verdictLine } from './cache'
import type { Family, RouterConfig } from './config'
import { familyOf, tierOf } from './config'
import type { Analysis } from './text'
import { priceFor } from './pricing'
import { analyze, hit, isContinuation } from './text'

type Rule = readonly [label: string, re: RegExp]

const ROUTINE: Rule[] = [
  ['format', /\b(?:re)?format(?:ting)?\b|\bprettify\b|\bpretty[- ]print\b|\bre-?indent\b/i],
  ['convert', /\bconvert\b[^.]{0,80}\b(?:to|into)\b[^.]{0,30}\b(?:json|yaml|yml|csv|markdown|table|toml|xml|list|bullets?)\b|\b(?:as|into) (?:a )?(?:json|yaml|csv|markdown table)\b/i],
  ['extract', /\bextract\b|\bpull out\b/i],
  ['typo', /\b(?:fix|correct)\b[^.]{0,30}\b(?:typos?|spelling|grammar|punctuation)\b|\bproofread\b/i],
  ['rename', /\brename\b/i],
  ['sort', /\b(?:sort|alphabeti[sz]e|dedupe|deduplicate|count the)\b/i],
  ['summarize', /\bsummar(?:y|ies|i[sz]e)\b|\btl;?dr\b/i],
  ['translate', /\btranslate\b/i],
]

const LOOKUP: Rule[] = [
  ['lookup', /\b(?:where is|where's|where are|which files?|what files?|find (?:the )?(?:definition|file|usages?|callers?)|look up|show me|list (?:all )?(?:the )?(?:[\w.-]+ )?(?:files|functions|endpoints|routes|exports)|what does \S+ (?:return|do|mean)|what version)\b/i],
]

const ENGINEERING: Rule[] = [
  ['implement', /\b(?:implement|build|wire up|hook up|integrate|scaffold)\b|\b(?:add|create|write|make)\b[^.]{0,40}\b(?:functions?|methods?|class(?:es)?|modules?|endpoints?|routes?|components?|features?|flags?|options?|scripts?|cli|commands?|api|handlers?|pages?|screens?|migrations?|hooks?|services?|support|validation|fields?|buttons?|logging|retr(?:y|ies)|caching|pagination)\b/i],
  ['fix', /\b(?:fix|debug|diagnose|troubleshoot|repair|resolve)\b(?![^.]{0,25}\b(?:typos?|spelling|grammar|indent|formatting|punctuation)\b)/i],
  ['tests', /\b(?:unit |integration |e2e |end-to-end )?tests?\b|\btest suite\b|\bcoverage\b|\bspecs?\b/i],
  ['refactor', /\brefactor\w*\b|\bclean up\b|\bsimplify\b|\bdecouple\b/i],
  ['review', /\b(?:code )?review\b|\baudit\b/i],
  ['change', /\b(?:update|upgrade|bump|modify|migrate|port|optimi[sz]e|deprecate)\b/i],
]

const SYMPTOM: Rule[] = [
  ['symptom', /\b(?:error|exception|stack ?trace|traceback|failing|fails|failed|broken|crash(?:es|ed)?|bug|regression|500s?|timeout)\b/i],
]

const DEEP_STRONG: Rule[] = [
  ['system-design', /\bsystem design\b|\bdesign (?:a|an|the|our) (?:new )?(?:system|architecture|platform|service|protocol|data model|schema|pipeline)\b|\b(?:re-?)?architect(?:ing)?\b(?! (?:diagram|doc))|\barchitectur(?:e|al) (?:for|of|decision|review|change|proposal)\b|\badrs?\b|\btrade-?offs? (?:between|of|for)\b/i],
  ['cross-repo', /\b(?:across|between|spanning) (?:all |multiple |several |every |our |the )?(?:repos|repositories|services|microservices|packages|codebases)\b|\bcross-(?:repo|repository|service)\b|\bmonorepo-wide\b/i],
  ['large-migration', /\bmigrat\w* (?:the |our )?(?:entire|whole|all|database|platform|framework|monolith|infrastructure)\b/i],
  ['unknown-root-cause', /\broot cause\b|\bintermittent(?:ly)?\b|\bflaky\b|\brace condition\b|\bdeadlocks?\b|\bmemory leak\b|\bheisenbug\b|\bnon-?deterministic\b|\bsporadic(?:ally)?\b|\bcan'?t reproduce\b|\bonly (?:happens|fails|breaks) in prod(?:uction)?\b/i],
  ['security-design', /\bthreat model\w*\b|\bsecurity (?:architecture|design|model)\b|\bauth(?:entication|orization|n|z)? (?:design|architecture|model)\b|\bpermission model\b|\bmulti-?tenan\w* isolation\b|\brow[- ]level security\b|\bkey management\b|\bzero[- ]trust\b|\bcryptographic (?:design|protocol)\b/i],
  ['hard-reasoning', /\bformal(?:ly)? (?:verif\w*|proof)\b|\bprove (?:that|the)\b|\bconcurrency model\b|\bconsistency model\b|\bdistributed (?:consensus|transactions?|locking)\b|\bscalab\w* (?:plan|strategy)\b/i],
  ['redesign', /\b(?:redesign|rewrite) (?:the |our )?(?:core|engine|architecture|whole|entire|system|platform)\b/i],
]

const DEEP_WEAK: Rule[] = [
  ['architecture', /\barchitecture\b/i],
  ['security', /\bsecurity\b|\bvulnerab\w*\b/i],
  ['migration', /\bmigration\b/i],
  ['distributed', /\bdistributed\b|\bconcurren\w*\b/i],
  ['performance', /\bperformance\b|\blatency\b|\bscalab\w*\b/i],
]

const RISK: Rule[] = [
  ['risk', /\b(?:auth\w*|security|secrets?|credentials?|tokens?|payments?|billing|pii|gdpr|hipaa|production|prod|data loss|encrypt\w*|permissions?|vulnerab\w*|injection|migration)\b/i],
]

const UNCERTAINTY: Rule[] = [
  ['uncertain-cause', /\bnot sure (?:why|how|what)\b|\bno idea (?:why|how)\b|\bfigure out why\b|\bsometimes\b|\brandomly\b|\bmysterious\w*\b|\bunexpected(?:ly)?\b|\bwhy (?:does|is|do|would|did)\b/i],
]

const SCOPE: Rule[] = [
  ['broad-scope', /\b(?:entire|whole) (?:codebase|repo|repository|project|system|app)\b|\bevery (?:file|module|service|package)\b|\ball (?:files|modules|services|repos|repositories|packages)\b|\bacross the (?:codebase|repo|project)\b/i],
]

const STATELESS = /\b(?:just|only|quick(?:ly)?|simple|single|one-?liner|no code changes|read-?only|don'?t (?:change|modify|edit|touch) (?:anything|any files|the code))\b/i

const EXPLICIT_MODEL =
  /\b(?:use|using|with|on|switch(?:ing)? to|run (?:this |it )?(?:on|with)|via|ask)\s+(?:the\s+)?(haiku|sonnet|opus|fable)\b|\b(haiku|sonnet|opus|fable)\s+(?:model|please|for this)\b/i

export type Signals = {
  routine: string[]
  lookup: string[]
  engineering: string[]
  symptom: string[]
  deepStrong: string[]
  deepWeak: string[]
  risk: string[]
  uncertainty: string[]
  scope: string[]
  stateless: boolean
  negated: string[]
  explicitModel?: Family
  explicitModelNegated?: Family
}

function collect(a: Analysis, rules: Rule[], negated: string[]): string[] {
  const out: string[] = []
  for (const [label, re] of rules) {
    const h = hit(a, re)
    if (h === 'yes') out.push(label)
    else if (h === 'negated') negated.push(label)
  }
  return out
}

export function signalsOf(a: Analysis): Signals {
  const negated: string[] = []
  const s: Signals = {
    routine: collect(a, ROUTINE, negated),
    lookup: collect(a, LOOKUP, negated),
    engineering: collect(a, ENGINEERING, negated),
    symptom: collect(a, SYMPTOM, negated),
    deepStrong: collect(a, DEEP_STRONG, negated),
    deepWeak: collect(a, DEEP_WEAK, negated),
    risk: collect(a, RISK, []),
    uncertainty: collect(a, UNCERTAINTY, []),
    scope: collect(a, SCOPE, negated),
    stateless: STATELESS.test(a.instruction),
    negated,
  }
  // "rename"/"format" are routine only while the scope stays small.
  if (s.scope.length > 0 && s.routine.length > 0) s.engineering.push('broad-edit')
  const m = EXPLICIT_MODEL.exec(a.instruction)
  if (m) {
    const fam = familyOf(m[1] ?? m[2]) as Family | undefined
    if (fam) {
      if (hit(a, new RegExp(`\\b${fam}\\b`, 'i')) === 'yes') s.explicitModel = fam
      else s.explicitModelNegated = fam
    }
  }
  return s
}

export type Classification = {
  category: Exclude<RoutecraftCategory, 'continuation'>
  confidence: number
  signals: Signals
  analysis: Analysis
}

const clamp = (n: number) => Math.max(0, Math.min(0.95, Math.round(n * 100) / 100))

export function classify(text: string): Classification {
  const analysis = analyze(text)
  const s = signalsOf(analysis)
  const deepStrong = s.deepStrong.length
  const eng = s.engineering.length
  const routine = s.routine.length + s.lookup.length
  const symptom = s.symptom.length
  const unknownCause = s.uncertainty.length > 0 && (symptom > 0 || s.engineering.includes('fix'))
  const broad = s.scope.length > 0 && eng > 0

  const deepScore = 3 * deepStrong + (unknownCause ? 3 : 0) + (broad ? 2 : 0) + (s.deepWeak.length > 0 && eng > 0 ? 1 : 0)
  const engScore = 2 * eng + symptom
  const routineScore = 2 * routine + (s.stateless ? 1 : 0)

  let category: Classification['category']
  let confidence: number
  if (deepScore >= 3) {
    category = 'deep'
    confidence = 0.6 + 0.1 * Math.min(3, deepStrong + (unknownCause ? 1 : 0)) + (broad ? 0.05 : 0) + (s.risk.length > 0 ? 0.05 : 0)
  } else if (engScore >= 2 && engScore >= routineScore) {
    category = 'engineering'
    confidence = 0.55 + 0.08 * Math.min(4, eng + (symptom > 0 ? 1 : 0)) - (routine > 0 ? 0.05 : 0)
  } else if (routineScore >= 2 && eng === 0) {
    category = 'routine'
    const bulky = analysis.instructionWords > 300
    confidence = 0.62 + 0.1 * Math.min(3, routine) + (s.stateless ? 0.1 : 0) - (bulky ? 0.15 : 0) - (symptom > 0 ? 0.1 : 0)
  } else if (routineScore >= 2 && eng > 0) {
    // Several intents: the hardest one sets the route.
    category = 'engineering'
    confidence = 0.6
  } else if (engScore > 0) {
    category = 'engineering'
    confidence = 0.5
  } else {
    category = 'uncertain'
    confidence = 0.3
  }
  return { category, confidence: clamp(confidence), signals: s, analysis }
}

export function roleFor(mode: RoutecraftMode, c: Classification): RoutecraftRole | null {
  const s = c.signals
  switch (c.category) {
    case 'routine':
      return mode === 'quality' ? 'engineering' : 'light'
    case 'engineering':
      if (mode === 'quality' && (s.risk.length > 0 || s.uncertainty.length > 0 || s.scope.length > 0 || s.deepWeak.length > 0)) return 'deep'
      return 'engineering'
    case 'deep':
      if (mode === 'economy' && s.deepStrong.length < 2 && !s.deepStrong.includes('security-design')) return 'engineering'
      return 'deep'
    default:
      return null
  }
}

export type ModelPolicy = { available?: readonly string[]; denied?: readonly string[] }

/** What settings allow for `model`; family names, version prefixes and ids all match. */
export function policyFor(model: string, policy: ModelPolicy): 'unrestricted' | 'allowed' | 'blocked' {
  const m = model.toLowerCase()
  const fam = familyOf(m)
  const matches = (entry: string) => {
    const e = entry.toLowerCase()
    return m === e || m.startsWith(e) || e.startsWith(m) || (fam !== undefined && e === fam) || (familyOf(e) === fam && m === fam)
  }
  if (policy.denied?.some(matches)) return 'blocked'
  if (!policy.available || policy.available.length === 0) return 'unrestricted'
  return policy.available.some(matches) ? 'allowed' : 'blocked'
}

export type Availability = { ok: boolean; why: string; warn?: string }

export function availability(model: string, statuses: readonly RoutecraftModelStatus[], policy: ModelPolicy): Availability {
  const p = policyFor(model, policy)
  if (p === 'blocked') return { ok: false, why: `${model} is not in the allowed models (settings)` }
  const st = statuses.find(x => x.alias === model) ?? statuses.find(x => familyOf(x.alias) === familyOf(model) && familyOf(model) !== undefined)
  if (st?.probe === 'unavailable') return { ok: false, why: `${model} probe: unavailable to this account` }
  if (st?.failedInSession) return { ok: false, why: `${model} failed before streaming earlier this session` }
  const note = st?.observedId ? `observed ${st.observedId}` : st?.probe === 'ok' ? 'probe ok' : 'allowed by settings; unverified until probed or observed'
  const warn =
    st?.probe === 'auth' ? 'probe hit an authentication error (account-level, not a model verdict)'
    : st?.probe === 'rate-limited' ? 'probe was rate limited (account-level, not a model verdict)'
    : st?.probe === 'billing' ? 'probe hit a billing/quota error (account-level)'
    : undefined
  return { ok: true, why: note, warn }
}

export type PrevRoute = {
  taskCategory: RoutecraftCategory
  role: RoutecraftRole | null
  model: string | null
  at: number
}

export type RouteContext = {
  mode: RoutecraftMode
  config: RouterConfig
  now: number
  prev: PrevRoute | null
  /** The model the engine would send without RouteCraft (the session's). */
  sessionModel: string
  lock: RoutecraftLock | null
  models: readonly RoutecraftModelStatus[]
  policy: ModelPolicy
  contextTokens?: number
  /** When each model last served this conversation, and how much prompt it held. */
  cache?: CacheMap
  /** Requests per turn and output per request, measured from this session when it can be. */
  turnShape?: TurnShape
}

export type Decision = {
  category: RoutecraftCategory
  taskCategory: RoutecraftCategory
  role: RoutecraftRole | null
  /** What turn.step sends; null leaves the engine's model as is. */
  model: string | null
  action: RoutecraftAction
  confidence: number
  reasons: string[]
  explain: string[]
  signals?: Signals
}

function describeSignals(s: Signals): string {
  const parts = [
    ...s.deepStrong.map(x => `deep:${x}`),
    ...s.engineering.map(x => `eng:${x}`),
    ...s.symptom,
    ...s.routine.map(x => `routine:${x}`),
    ...s.lookup,
    ...s.uncertainty,
    ...s.scope,
    ...(s.risk.length ? ['risk'] : []),
    ...(s.stateless ? ['bounded'] : []),
  ]
  return parts.length ? parts.join(', ') : 'none'
}

export function decide(text: string, ctx: RouteContext): Decision {
  if (ctx.mode === 'off') {
    return { category: 'uncertain', taskCategory: 'uncertain', role: null, model: null, action: 'passthrough', confidence: 0, reasons: ['MODE_OFF'], explain: ['Routing is off: prompts and requests pass through unchanged.'] }
  }
  const explain: string[] = []
  const reasons: string[] = []
  const prevLive = ctx.prev && ctx.now - ctx.prev.at < ctx.config.continuationTtlMs ? ctx.prev : null

  let category: RoutecraftCategory
  let taskCategory: RoutecraftCategory
  let role: RoutecraftRole | null
  let confidence: number
  let signals: Signals | undefined
  let target: string | null = null
  let explicit = false

  if (isContinuation(text)) {
    if (prevLive) {
      category = 'continuation'
      taskCategory = prevLive.taskCategory
      role = prevLive.role
      confidence = 0.9
      target = prevLive.model
      reasons.push('CONTINUATION')
      explain.push(`Brief continuation: keeps the active ${prevLive.taskCategory} task's route (${prevLive.model ?? 'current model'}).`)
    } else {
      category = 'uncertain'
      taskCategory = 'uncertain'
      role = null
      confidence = 0.3
      reasons.push('CONTINUATION_NO_TASK')
      explain.push('Brief continuation with no active task on record: keeps the current model.')
    }
  } else {
    const c = classify(text)
    signals = c.signals
    category = c.category
    taskCategory = c.category
    confidence = c.confidence
    role = roleFor(ctx.mode, c)
    explain.push(`Category ${c.category} (confidence ${c.confidence.toFixed(2)}); signals: ${describeSignals(c.signals)}.`)
    if (c.signals.negated.length) explain.push(`Ignored negated triggers: ${[...new Set(c.signals.negated)].join(', ')}.`)
    if (c.analysis.quoted + c.analysis.codeBlocks > 0) explain.push(`Ignored ${c.analysis.quoted + c.analysis.codeBlocks} quoted/code span(s) when reading intent.`)
    if (c.signals.explicitModelNegated) explain.push(`"${c.signals.explicitModelNegated}" appears negated, so it is not treated as a request.`)
    if (c.signals.explicitModel) {
      explicit = true
      target = c.signals.explicitModel
      reasons.push('EXPLICIT_REQUEST')
      explain.push(`The prompt explicitly asks for ${c.signals.explicitModel}.`)
    } else if (role) {
      target = ctx.config.roles[role]
      reasons.push(`POLICY_${ctx.mode.toUpperCase()}_${c.category.toUpperCase()}`)
      explain.push(`${ctx.mode} maps ${c.category} work to the ${role} role (${target}).`)
    } else {
      reasons.push('UNCERTAIN_PRESERVE')
      explain.push('Not enough evidence to classify: keeps the current model.')
    }
  }

  // Precedence below managed restrictions: the person's explicit choice, then a RouteCraft lock, then policy.
  if (!explicit && ctx.lock?.source === 'user') {
    reasons.push('USER_MODEL_LOCK')
    explain.push(`Your /model choice (${ctx.lock.model}) holds until /route model auto.`)
    return { category, taskCategory, role, model: null, action: 'preserve', confidence, reasons, explain, signals }
  }
  if (!explicit && ctx.lock?.source === 'route') {
    target = ctx.lock.model
    reasons.push('ROUTE_LOCK')
    explain.push(`RouteCraft lock: ${ctx.lock.model} (release with /route model auto).`)
  } else if (!explicit && target !== null && category !== 'continuation' && confidence < ctx.config.minConfidence) {
    reasons.push('LOW_CONFIDENCE')
    explain.push(`Confidence ${confidence.toFixed(2)} is under ${ctx.config.minConfidence}: keeps the current model.`)
    target = prevLive?.model ?? null
  }

  if (target === null) {
    return { category, taskCategory, role, model: null, action: 'preserve', confidence, reasons, explain, signals }
  }

  const avail = availability(target, ctx.models, ctx.policy)
  if (!avail.ok) {
    reasons.push(explicit ? 'EXPLICIT_UNAVAILABLE' : 'MODEL_UNAVAILABLE')
    explain.push(`Wanted ${target}, but ${avail.why}: keeps ${ctx.sessionModel} (no silent substitute).`)
    return { category, taskCategory, role, model: null, action: 'preserve', confidence, reasons, explain, signals }
  }
  if (avail.warn) explain.push(`Note: ${avail.warn}.`)

  // Switching models re-caches the conversation; do not churn without cause.
  const isLockOrExplicit = explicit || reasons.includes('ROUTE_LOCK')
  if (!isLockOrExplicit && category !== 'continuation') {
    // The model the conversation is warm on: the active route, else whoever served last inside the TTL, else the session's.
    const current = prevLive?.model ?? newestServed(ctx.cache, ctx.now, ctx.config.cacheTtl) ?? ctx.sessionModel
    // Only a downgrade is checked: an upgrade for quality is never blocked by cache cost.
    if (current && familyOf(current) !== familyOf(target) && tierOf(target) < tierOf(current)) {
      const verdict = cacheCheck({
        current,
        candidate: target,
        now: ctx.now,
        ttl: ctx.config.cacheTtl,
        cache: ctx.cache,
        prefixTokens: ctx.contextTokens ?? 0,
        promptTokens: Math.ceil(text.length / 4),
        shape: ctx.turnShape,
      })
      if (verdict) {
        explain.push(verdictLine(verdict))
        if (verdict.keepCurrent) {
          reasons.push('CACHE_COST')
          target = current
        }
      } else if ((ctx.contextTokens ?? 0) > ctx.config.cacheStickyTokens) {
        // No price row for one of the two models: the old fixed threshold, said as such.
        reasons.push('CACHE_STICKY')
        explain.push(`Keeps ${current}: no price known for ${priceFor(current) ? target : current}, so the fixed threshold applies, and ${ctx.contextTokens} context tokens would be re-cached by a downgrade (threshold ${ctx.config.cacheStickyTokens}).`)
        target = current
      }
    }
    if (prevLive?.model && familyOf(prevLive.model) !== familyOf(target) && confidence < 0.7) {
      reasons.push('STICKY_LOW_CONFIDENCE')
      explain.push(`Keeps ${prevLive.model}: confidence ${confidence.toFixed(2)} is too low to justify a model switch.`)
      target = prevLive.model
    }
  }
  explain.push(`Availability: ${target} — ${availability(target, ctx.models, ctx.policy).why}.`)
  return { category, taskCategory, role, model: target, action: 'route', confidence, reasons, explain, signals }
}
