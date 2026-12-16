// Stubs that stand for Claude Code beneath RouteCraft in engine tests: a
// fake session model, a recording model endpoint, and an in-memory store.

import { mock, test } from 'claude-code/testing'

import { COMMANDS, ENABLED_PLUGINS } from './fixtures'

/* eslint-disable @typescript-eslint/no-explicit-any */
export type World = {
  sessionModel: string
  sent: { model: string; agentId?: string; turnId: string }[]
  prompts: { text: string; context?: readonly string[]; origin: { kind: string } }[]
  spawns: { subagentType: string; model?: string; prompt: string }[]
  toasts: string[]
  logs: string[]
  modelCalls: number
  store: Map<string, unknown>
  storeWrites: string[]
  closed: number
  failBeforeStream: Set<string>
  throwBeforeStream: Set<string>
  failAfterChunk: Set<string>
  denySessionModel: boolean
  denyToast: boolean
  settings: Record<string, unknown>
  agentSeq: number
  appended: string[]
  toolCalls: string[]
  denyTools: boolean
  denyAppend: boolean
  agentList: { id: string; status: string }[]
  toolsRegistered: string[]
  toolResult: unknown
  /** What the session reports as its context size (default 4,000). */
  contextTokens?: number
  /** Input tokens each model request reports (default 100). */
  requestInput?: number
}

export const RESOLVE: Record<string, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' }
export const resolveModel = (m: string) => RESOLVE[m] ?? m

export const USAGE = (model: string) => ({ input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 5, model })

export function world(over: Partial<World> = {}): World {
  return {
    sessionModel: 'claude-sonnet-5-5',
    sent: [],
    prompts: [],
    spawns: [],
    toasts: [],
    logs: [],
    modelCalls: 0,
    store: new Map(),
    storeWrites: [],
    closed: 0,
    failBeforeStream: new Set(),
    throwBeforeStream: new Set(),
    failAfterChunk: new Set(),
    denySessionModel: false,
    denyToast: false,
    settings: { enabledPlugins: ENABLED_PLUGINS },
    agentSeq: 0,
    appended: [],
    toolCalls: [],
    denyTools: false,
    denyAppend: false,
    agentList: [],
    toolsRegistered: [],
    toolResult: 'ok',
    ...over,
  }
}

export function stub(on: any, w: World) {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, {})
  on('store.get', ($: any, e: any) => ({ value: w.store.get(e.key) }))
  on('store.set', ($: any, e: any) => {
    w.store.set(e.key, e.value)
    w.storeWrites.push(e.key)
    return { value: undefined }
  })
  on('store.delete', ($: any, e: any) => {
    w.store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...w.store.keys()] }))
  on('session.start', () => ({ cwd: '/work' }))
  on('session.end', ($: any, e: any) => ({ sessionId: e.sessionId }))
  on('command.list', () => ({ value: COMMANDS }))
  on('command.register', ($: any, e: any) => ({ value: { command: e.name } }))
  on('agent.register', ($: any, e: any) => ({ value: { agent: `routecraft:${e.name}` } }))
  on('agent.list', () => ({ value: w.agentList.map(a => ({ ...a, description: '', type: 'x' })) }))
  on('tool.register', ($: any, e: any) => {
    w.toolsRegistered.push(e.name)
    return { value: { tool: `mcp__routecraft__${e.name}` } }
  })
  on('classic.SubagentStart', () => ({}))
  on('classic.SubagentStop', () => ({}))
  on('settings.read', () => ({ value: w.settings }))
  on('session.model', () => (w.denySessionModel ? { deny: 'unavailable in this test' } : { value: w.sessionModel }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200_000, tokens: w.contextTokens ?? 4_000, percent: 2 }, rateLimits: [{ kind: 'five_hour', percentUsed: 12 }], cost: { usd: 0.42 } },
  }))
  on('ui.log', ($: any, e: any) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($: any, e: any) => {
    if (w.denyToast) return { deny: 'toast refused' }
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.append', ($: any, e: any, next: any) => {
    // Kits from 2.1.294 store the row beneath; record it and pass it on.
    if (w.denyAppend) return { deny: 'appends are refused here' }
    w.appended.push(JSON.stringify(e?.message?.content ?? e))
    return next(e)
  })
  on('model.complete', () => {
    w.modelCalls += 1
    return { value: { isAnswered: true, text: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
  })
  on('prompt.submit', ($: any, e: any) => {
    w.prompts.push({ text: e.text, context: e.context, origin: e.origin })
    return { text: e.text }
  })
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', ($: any, e: any) => {
    w.toolCalls.push(e.tool)
    return w.denyTools ? { deny: 'Permission denied by the user' } : { result: w.toolResult }
  })
  on('command.run', ($: any, e: any) => {
    if (e.command === 'model') w.sessionModel = resolveModel(e.args.trim() || 'sonnet')
    return { text: '' }
  })
  on('agent.spawn', ($: any, e: any) => {
    w.spawns.push({ subagentType: e.subagentType, model: e.model, prompt: e.prompt })
    w.agentSeq += 1
    return { model: resolveModel(e.model ?? e.parentModel), agentId: `agent-${w.agentSeq}` }
  })
  on('turn.step', async function* ($: any, e: any) {
    w.sent.push({ model: e.model, agentId: e.agentId, turnId: e.turnId })
    try {
      if (w.throwBeforeStream.has(e.model)) throw new Error('model not found')
      if (w.failBeforeStream.has(e.model)) {
        // What the engine resolves for an unknown model: no content and no usage. (Live, it also
        // streams envelope chunks, which a test stub may not fabricate; the smoke test covers those.)
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      }
      yield { kind: 'text', index: 0, text: 'ok' }
      if (w.failAfterChunk.has(e.model)) throw new Error('stream broke')
      yield { kind: 'text', index: 0, text: ' done' }
      return { turnId: e.turnId, index: e.index, answer: 'ok done', toolUses: [], stopReason: 'end_turn', usage: { ...USAGE(resolveModel(e.model)), input_tokens: w.requestInput ?? 100 } }
    } finally {
      w.closed += 1
    }
  })
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['drawn by Claude Code'] }))
  return clock
}

export async function drain(stream: AsyncGenerator<any, any>) {
  const chunks: any[] = []
  let s = await stream.next()
  while (s.done !== true) {
    chunks.push(s.value)
    s = await stream.next()
  }
  return { chunks, result: s.value }
}

export async function boot($: any) {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
}

export async function submit($: any, text: string, origin: any = { kind: 'composer' }) {
  return $.prompt.submit({ text, origin, wait: false })
}

export async function step($: any, turnId: string, index: number, model = 'claude-sonnet-5-5', agentId?: string) {
  return drain($.turn.step({ turnId, index, model, messageCount: 2 + index, ...(agentId ? { agentId } : {}) }))
}

export async function turn($: any, text: string, turnId: string, steps = 1, model = 'claude-sonnet-5-5') {
  await submit($, text)
  await $.turn.start({ text, turnId })
  const out = []
  for (let i = 0; i < steps; i++) out.push(await step($, turnId, i, model))
  await $.turn.complete({ turnId, answer: 'ok', durationMs: 1200, isAborted: false, reason: 'answer', usage: { ...USAGE('x'), input_tokens: 100 * steps } })
  return out
}

export function spawnInput(over: Record<string, unknown>) {
  return {
    tool_use_id: 'tu-1',
    prompt: 'OBJECTIVE: look',
    description: 'helper',
    subagentType: 'routecraft:scout',
    provider: { plugin: 'routecraft', tier: 'user' },
    parentModel: 'claude-opus-5-5',
    background: true,
    fork: false,
    ...over,
  }
}

// The test's $ stands for the engine and has no state noun, so a tiny inline
// plugin reads RouteCraft's session values the way any plugin may.
const PEEK = {
  name: 'peek',
  register(on: any) {
    on('command.run', { command: 'peek' }, async ($: any, e: any) => {
      if (e.args === 'mode') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'mode' })).value ?? null) }
      if (e.args === 'active') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'active' })).value ?? null) }
      if (e.args === 'pending') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'pending' })).value ?? null) }
      if (e.args === 'lock') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'lock' })).value ?? null) }
      if (e.args === 'baselineModel') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'baselineModel' })).value ?? null) }
      if (e.args === 'models') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'models' })).value ?? null) }
      if (e.args === 'helpers') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'helpers' })).value ?? null) }
      if (e.args === 'recent') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'recent' })).value ?? null) }
      if (e.args === 'registry') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'registry' })).value ?? null) }
      if (e.args === 'usage') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'usage' })).value ?? null) }
      if (e.args === 'run') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'run' })).value ?? null) }
      if (e.args === 'workflow') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'workflow' })).value ?? null) }
      if (e.args === 'expanded') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'expanded' })).value ?? null) }
      if (e.args === 'perf') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'perf' })).value ?? null) }
      if (e.args === 'notice') return { text: JSON.stringify((await $.state.get({ plugin: 'routecraft', key: 'notice' })).value ?? null) }
      return { text: 'null' }
    })
  },
}

export const it = (name: string, body: ($: any, on: any) => unknown) => test(name, { plugins: [PEEK] } as any, body as any)

export const state = async ($: any, key: string) => JSON.parse((await $.command.run({ command: 'peek', args: key })).text)

export const BAND = (columns: number) => ({
  plugin: 'routecraft',
  component: 'AbovePrompt',
  viewport: { columns, rows: 30 },
  props: { hasSurvey: false, isWorking: false, maxRows: 6, bodyColumns: columns - 5, scroll: { offset: 0, bodyRows: 5 }, view: {} },
})

export const PANE = (columns: number) => ({
  plugin: 'routecraft',
  component: 'Pane',
  requestId: 'routecraft',
  viewport: { columns, rows: 40 },
  props: { title: 'RouteCraft', isFocused: true, bodyColumns: columns - 4, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} },
})
