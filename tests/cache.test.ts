import { describe, expect, test } from 'claude-code/testing'

import { DEFAULT_SHAPE, TTL_MS, cacheCheck, isWarm, newestServed, recordServed, turnShapeOf, verdictLine } from '../hooks/cache'
import { DEFAULT_CONFIG, sanitizeConfig } from '../hooks/config'
import { PRICES, priceFor, rateAt } from '../hooks/pricing'

describe('price table', () => {
  test('aliases map to the current row; full ids match their version', () => {
    expect(priceFor('sonnet')?.version).toBe('5-5')
    expect(priceFor('claude-opus-5-5')?.family).toBe('opus')
    expect(priceFor('claude-opus-5-5[1m]')?.family).toBe('opus')
    expect(priceFor('claude-fable-5-2')?.version).toBe('5-2')
  })

  test('a version with no row has no price, never the nearest row', () => {
    expect(priceFor('claude-haiku-4-5-20251001')).toBeUndefined()
    expect(priceFor('claude-sonnet-4-5-20250929')).toBeUndefined()
    expect(priceFor('gpt-4')).toBeUndefined()
    expect(priceFor(null)).toBeUndefined()
  })

  test('Haiku 5.5 switches to its higher tier above 100k prompt tokens', () => {
    const row = priceFor('haiku')!
    expect(rateAt(row, 100_000).read).toBe(0.01)
    expect(rateAt(row, 100_001).read).toBe(0.05)
  })

  test('every row keeps the published 1.25x / 2x write multiples of its own input rate', () => {
    for (const row of PRICES) {
      for (const t of row.tiers) {
        expect(Math.abs(t.rate.write5m - t.rate.input * 1.25) < 1e-9).toBe(true)
        expect(Math.abs(t.rate.write1h - t.rate.input * 2) < 1e-9).toBe(true)
      }
    }
  })
})

describe('cache tracking', () => {
  test('warm only inside the TTL', () => {
    const e = { at: 1_000, tokens: 10 }
    expect(isWarm(e, 1_000 + TTL_MS['5m'], '5m')).toBe(true)
    expect(isWarm(e, 1_000 + TTL_MS['5m'] + 1, '5m')).toBe(false)
    expect(isWarm(e, 1_000 + TTL_MS['5m'] + 1, '1h')).toBe(true)
    expect(isWarm(undefined, 0, '5m')).toBe(false)
  })

  test('recordServed keys by family and ignores empty requests', () => {
    expect(recordServed(undefined, 'claude-sonnet-5-5', 90_000, 5)).toEqual({ sonnet: { at: 5, tokens: 90_000, model: 'claude-sonnet-5-5' } })
    expect(recordServed({ sonnet: { at: 1, tokens: 1 } }, 'claude-haiku-5-5', 0, 5)).toEqual({ sonnet: { at: 1, tokens: 1 } })
    expect(recordServed(undefined, 'mystery', 100, 5)).toBeUndefined()
  })

  test('newestServed is whoever answered last inside the TTL, as the id that answered', () => {
    const map = { sonnet: { at: 100, tokens: 1, model: 'claude-sonnet-5-5' }, haiku: { at: 200, tokens: 1, model: 'claude-haiku-5-5' } }
    expect(newestServed(map, 250, '5m')).toBe('claude-haiku-5-5')
    expect(newestServed(map, 200 + TTL_MS['5m'] + 1, '5m')).toBeUndefined()
    expect(newestServed(map, 200 + TTL_MS['5m'] + 1, '1h')).toBe('claude-haiku-5-5')
    expect(newestServed(undefined, 0, '5m')).toBeUndefined()
  })

  test('turn shape is measured only with enough history, else the labeled defaults', () => {
    expect(turnShapeOf(null, [])).toEqual(DEFAULT_SHAPE)
    const shape = turnShapeOf({ byModel: { sonnet: { output: 3_000, requests: 5 } } }, [{ steps: 2 }, { steps: 4 }, { steps: 6 }])
    expect(shape).toEqual({ steps: 4, outputPerStep: 600, observed: true })
    const partial = turnShapeOf({ byModel: { sonnet: { output: 3_000, requests: 5 } } }, [{ steps: 2 }])
    expect(partial.observed).toBe(false)
    expect(partial.outputPerStep).toBe(600)
  })

  test('cacheCheck returns nothing for an unpriced model', () => {
    const v = cacheCheck({ current: 'claude-haiku-4-5-20251001', candidate: 'haiku', now: 0, ttl: '5m', cache: undefined, prefixTokens: 1000, promptTokens: 10, shape: undefined })
    expect(v).toBeUndefined()
  })
})

describe('explanation wording', () => {
  const line = (prefixTokens: number) =>
    verdictLine(cacheCheck({ current: 'sonnet', candidate: 'haiku', now: 1000, ttl: '5m', cache: undefined, prefixTokens, promptTokens: 10, shape: undefined })!)

  test('the prefix size is never rounded down to 0k', () => {
    expect(line(0)).toMatch(/\(0-token prefix;/)
    expect(line(850)).toMatch(/\(850-token prefix;/)
    expect(line(4_000)).toMatch(/\(4\.0k-token prefix;/)
    expect(line(150_000)).toMatch(/\(150k-token prefix;/)
  })
})

describe('config', () => {
  test('cacheTtl defaults to 5m and only accepts 5m or 1h', () => {
    expect(DEFAULT_CONFIG.cacheTtl).toBe('5m')
    expect(sanitizeConfig({ cacheTtl: '1h' }).cacheTtl).toBe('1h')
    expect(sanitizeConfig({ cacheTtl: '10m' }).cacheTtl).toBe('5m')
  })
})
