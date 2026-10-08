import { describe, expect, test } from 'claude-code/testing'

import type { RoutecraftModelStatus } from '../types'
import { DEFAULT_CONFIG } from '../hooks/config'
import type { RouteContext } from '../hooks/policy'
import { classify, decide, policyFor } from '../hooks/policy'
import { isContinuation } from '../hooks/text'
import { DATASET } from './dataset'

const MODELS: RoutecraftModelStatus[] = [
  { role: 'light', alias: 'haiku', policy: 'unrestricted', probe: 'unprobed' },
  { role: 'engineering', alias: 'sonnet', policy: 'unrestricted', probe: 'unprobed' },
  { role: 'deep', alias: 'opus', policy: 'unrestricted', probe: 'unprobed' },
]

function ctx(over: Partial<RouteContext> = {}): RouteContext {
  return {
    mode: 'balanced',
    config: DEFAULT_CONFIG,
    now: 1_000_000,
    prev: null,
    sessionModel: 'claude-sonnet-5-5',
    lock: null,
    models: MODELS,
    policy: {},
    contextTokens: 5_000,
    ...over,
  }
}

describe('labeled dataset (balanced)', () => {
  for (const item of DATASET) {
    test(`${item.id}: ${item.category} → ${item.model ?? 'keep'}${item.note ? ` (${item.note})` : ''}`, () => {
      const d = decide(item.text, ctx())
      const c = classify(item.text)
      expect(c.category, `${item.id} category; reasons ${d.reasons.join(',')}; ${d.explain.join(' | ')}`).toBe(item.category)
      expect(d.model, `${item.id} model; ${d.explain.join(' | ')}`).toBe(item.model)
    })
  }
})

describe('acceptance', () => {
  test('1. a bounded stateless task selects the lightweight model', () => {
    const d = decide('Convert this list to JSON: a, b, c', ctx())
    expect(d.model).toBe('haiku')
    expect(d.reasons).toContain('POLICY_BALANCED_ROUTINE')
  })

  test('2. a normal implementation task selects the engineering model', () => {
    expect(decide('Implement retry logic in the HTTP client', ctx()).model).toBe('sonnet')
  })

  test('3. a difficult architecture task selects the reasoning model', () => {
    expect(decide('Design a new system architecture for event sourcing across services', ctx()).model).toBe('opus')
  })

  test('4. "continue" keeps a difficult route; a new unrelated task resets it', () => {
    const deep = decide('Find the root cause of the intermittent deadlock', ctx())
    expect(deep.model).toBe('opus')
    const prev = { taskCategory: deep.taskCategory, role: deep.role, model: deep.model, at: 999_000 }
    for (const word of ['continue', 'yes', 'fix it', 'go ahead.', 'ok']) {
      const d = decide(word, ctx({ prev }))
      expect(d.category).toBe('continuation')
      expect(d.model).toBe('opus')
      expect(d.reasons).toContain('CONTINUATION')
    }
    const fresh = decide('Sort these imports alphabetically', ctx({ prev }))
    expect(fresh.category).toBe('routine')
    expect(fresh.model).toBe('haiku')
  })

  test('4b. a stale continuation does not inherit a route', () => {
    const prev = { taskCategory: 'deep' as const, role: 'deep' as const, model: 'opus', at: 0 }
    const d = decide('continue', ctx({ prev, now: DEFAULT_CONFIG.continuationTtlMs + 10 }))
    expect(d.reasons).toContain('CONTINUATION_NO_TASK')
    expect(d.model).toBe(null)
  })

  test('5. an explicit override wins over economy preferences', () => {
    const d = decide('Use opus to summarize this paragraph', ctx({ mode: 'economy' }))
    expect(d.model).toBe('opus')
    expect(d.reasons).toContain('EXPLICIT_REQUEST')
    const locked = decide('Sort this list', ctx({ mode: 'economy', lock: { source: 'user', model: 'claude-opus-5-5', since: 0 } }))
    expect(locked.action).toBe('preserve')
    expect(locked.model).toBe(null)
    expect(locked.reasons).toContain('USER_MODEL_LOCK')
    const routeLock = decide('Sort this list', ctx({ lock: { source: 'route', model: 'sonnet', since: 0 } }))
    expect(routeLock.model).toBe('sonnet')
    expect(routeLock.reasons).toContain('ROUTE_LOCK')
  })

  test('5b. managed restrictions come first: a blocked explicit request is kept, not downgraded', () => {
    const d = decide('Use opus for this design review', ctx({ policy: { available: ['sonnet', 'haiku'] } }))
    expect(d.action).toBe('preserve')
    expect(d.model).toBe(null)
    expect(d.reasons).toContain('EXPLICIT_UNAVAILABLE')
  })

  test('6. an unavailable role model is reported, not substituted or retried', () => {
    const models = MODELS.map(m => (m.alias === 'haiku' ? { ...m, probe: 'unavailable' as const } : m))
    const d = decide('Convert this to YAML', ctx({ models }))
    expect(d.action).toBe('preserve')
    expect(d.reasons).toContain('MODEL_UNAVAILABLE')
    expect(d.explain.join(' ')).toMatch(/haiku probe: unavailable/)
    const failed = MODELS.map(m => (m.alias === 'opus' ? { ...m, failedInSession: true } : m))
    expect(decide('Threat model the new OAuth flow', ctx({ models: failed })).model).toBe(null)
  })

  test('6b. account-level probe errors are not model verdicts', () => {
    const models = MODELS.map(m => (m.alias === 'haiku' ? { ...m, probe: 'rate-limited' as const } : m))
    const d = decide('Convert this to YAML', ctx({ models }))
    expect(d.model).toBe('haiku')
    expect(d.explain.join(' ')).toMatch(/rate limited/)
  })

  test('off mode passes through', () => {
    const d = decide('Design the architecture', ctx({ mode: 'off' }))
    expect(d.action).toBe('passthrough')
    expect(d.model).toBe(null)
  })

  test('economy and quality shift roles without bypassing anything', () => {
    expect(decide('Find the root cause of this crash', ctx({ mode: 'economy' })).model).toBe('sonnet')
    expect(decide('Threat model the new OAuth flow', ctx({ mode: 'economy' })).model).toBe('opus')
    expect(decide('Sort this list', ctx({ mode: 'quality' })).model).toBe('sonnet')
    expect(decide('Refactor the payment handler', ctx({ mode: 'quality' })).model).toBe('opus')
  })

  test('cache stickiness holds back a downgrade in a long conversation', () => {
    const prev = { taskCategory: 'deep' as const, role: 'deep' as const, model: 'opus', at: 999_000 }
    const d = decide('Sort these imports alphabetically', ctx({ prev, contextTokens: 150_000 }))
    expect(d.model).toBe('opus')
    expect(d.reasons).toContain('CACHE_STICKY')
  })

  test('low confidence keeps the current model', () => {
    const d = decide('maybe add something', ctx())
    expect(d.action).toBe('preserve')
  })

  test('continuation detection is narrow', () => {
    expect(isContinuation('continue')).toBe(true)
    expect(isContinuation('Yes please')).toBe(true)
    expect(isContinuation('continue with the database migration across all services')).toBe(false)
    expect(isContinuation('yes, but redesign the auth model')).toBe(false)
  })

  test('policyFor matches families, prefixes and ids', () => {
    expect(policyFor('haiku', {})).toBe('unrestricted')
    expect(policyFor('haiku', { available: ['sonnet'] })).toBe('blocked')
    expect(policyFor('claude-sonnet-5-5', { available: ['sonnet'] })).toBe('allowed')
    expect(policyFor('sonnet', { available: ['claude-sonnet-5'] })).toBe('allowed')
    expect(policyFor('opus', { denied: ['opus'] })).toBe('blocked')
  })
})
