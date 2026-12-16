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

  describe('cache-aware downgrade check', () => {
    const NOW = 1_000_000
    const SORT = 'Sort these imports alphabetically'
    const prevSonnet = { taskCategory: 'engineering' as const, role: 'engineering' as const, model: 'sonnet', at: NOW - 60_000 }
    const warmSonnet = (tokens: number, ageMs = 60_000) => ({ sonnet: { at: NOW - ageMs, tokens } })

    test('warm current model + cold cheaper model on a long context: stays, and says why', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache: warmSonnet(150_000) }))
      expect(d.model).toBe('sonnet')
      expect(d.reasons).toContain('CACHE_COST')
      expect(d.explain.join(' ')).toMatch(/Stayed on Sonnet: warm cache, switching to Haiku would not be cheaper/)
    })

    test('short context: the cold write is small, so the cheaper model wins', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 5_000, cache: warmSonnet(5_000) }))
      expect(d.model).toBe('haiku')
      expect(d.reasons).not.toContain('CACHE_COST')
    })

    test('expired TTL: the current prefix is cold too, so the cheaper model wins', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache: warmSonnet(150_000, 10 * 60_000) }))
      expect(d.model).toBe('haiku')
      expect(d.reasons).not.toContain('CACHE_COST')
    })

    test('the 1-hour TTL keeps a ten-minute-old prefix warm; the 5-minute TTL does not', () => {
      const old = warmSonnet(150_000, 10 * 60_000)
      const oneHour = decide(SORT, ctx({ now: NOW, config: { ...DEFAULT_CONFIG, cacheTtl: '1h' }, prev: prevSonnet, contextTokens: 150_000, cache: old }))
      expect(oneHour.model).toBe('sonnet')
      expect(oneHour.reasons).toContain('CACHE_COST')
      const fiveMin = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache: old }))
      expect(fiveMin.model).toBe('haiku')
    })

    test('a model named in the prompt is always honored, warm cache or not', () => {
      const d = decide('Use haiku for this: sort these imports alphabetically', ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache: warmSonnet(150_000) }))
      expect(d.model).toBe('haiku')
      expect(d.reasons).toContain('EXPLICIT_REQUEST')
      expect(d.reasons).not.toContain('CACHE_COST')
    })

    test('a route lock is honored too', () => {
      const lock = { source: 'route' as const, model: 'haiku', since: NOW - 1000 }
      const d = decide(SORT, ctx({ now: NOW, lock, prev: prevSonnet, contextTokens: 150_000, cache: warmSonnet(150_000) }))
      expect(d.model).toBe('haiku')
    })

    test('an upgrade for quality is never blocked by cache cost', () => {
      const prevHaiku = { taskCategory: 'routine' as const, role: 'light' as const, model: 'haiku', at: NOW - 60_000 }
      const d = decide('Design a new system architecture for event sourcing across services', ctx({ now: NOW, prev: prevHaiku, contextTokens: 150_000, cache: { haiku: { at: NOW - 30_000, tokens: 150_000 } } }))
      expect(d.model).toBe('opus')
      expect(d.reasons).not.toContain('CACHE_COST')
    })

    test('"continue" stays on the active route without any cache check', () => {
      const d = decide('continue', ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache: warmSonnet(150_000) }))
      expect(d.model).toBe('sonnet')
      expect(d.reasons).toContain('CONTINUATION')
    })

    test('a model with no price row falls back to the fixed threshold, and says so', () => {
      const prevOld = { ...prevSonnet, model: 'claude-sonnet-4-5-20250929' }
      const d = decide(SORT, ctx({ now: NOW, prev: prevOld, contextTokens: 150_000 }))
      expect(d.model).toBe('claude-sonnet-4-5-20250929')
      expect(d.reasons).toContain('CACHE_STICKY')
      expect(d.explain.join(' ')).toMatch(/no price known/)
    })

    test('no cache record yet: the current model is assumed warm, and the line says so', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000 }))
      expect(d.model).toBe('sonnet')
      expect(d.explain.join(' ')).toMatch(/no cache record yet, Sonnet assumed warm/)
    })

    test('a warm cheaper model that holds only a small prefix still pays to catch up on a long context', () => {
      const cache = { ...warmSonnet(150_000), haiku: { at: NOW - 30_000, tokens: 5_000 } }
      const d = decide(SORT, ctx({ now: NOW, prev: prevSonnet, contextTokens: 150_000, cache }))
      expect(d.model).toBe('sonnet')
      expect(d.reasons).toContain('CACHE_COST')
    })

    test('with no active route on record, the model that served last inside the TTL counts as current', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: null, contextTokens: 150_000, cache: warmSonnet(150_000) }))
      expect(d.model).toBe('sonnet')
      expect(d.reasons).toContain('CACHE_COST')
    })

    test('with no route and no record at all, the session model is the one assumed warm', () => {
      const d = decide(SORT, ctx({ now: NOW, prev: null, sessionModel: 'claude-sonnet-5-5', contextTokens: 150_000 }))
      expect(d.model).toBe('claude-sonnet-5-5')
      expect(d.reasons).toContain('CACHE_COST')
      expect(d.explain.join(' ')).toMatch(/no cache record yet, Sonnet assumed warm/)
    })

    test('a large downgrade can still pay off: Opus output costs enough that a cold Haiku turn is cheaper', () => {
      const prevOpus = { taskCategory: 'deep' as const, role: 'deep' as const, model: 'opus', at: NOW - 60_000 }
      const d = decide(SORT, ctx({ now: NOW, prev: prevOpus, contextTokens: 150_000, cache: { opus: { at: NOW - 60_000, tokens: 150_000 } } }))
      expect(d.model).toBe('haiku')
      expect(d.explain.join(' ')).toMatch(/is cheaper even after its cold-cache write/)
    })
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
