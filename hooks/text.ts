// Separates what a prompt instructs from what it merely quotes, negates or
// offers as a hypothetical, so a trigger word only counts where it is asked for.

export type Clause = { text: string; isHypothetical: boolean }

export type Analysis = {
  /** The prompt with code, quotes and block quotes replaced by a marker. */
  instruction: string
  clauses: Clause[]
  words: number
  instructionWords: number
  quoted: number
  codeBlocks: number
}

export type Hit = 'yes' | 'negated' | 'no'

const MARK = ' ⟨q⟩ '

export function stripQuoted(text: string): { text: string; quoted: number; codeBlocks: number } {
  let quoted = 0
  let codeBlocks = 0
  let out = text.replace(/```[\s\S]*?(```|$)/g, () => {
    codeBlocks += 1
    return MARK
  })
  out = out.replace(/~~~[\s\S]*?(~~~|$)/g, () => {
    codeBlocks += 1
    return MARK
  })
  out = out.replace(/^\s*>.*$/gm, () => {
    quoted += 1
    return MARK
  })
  out = out.replace(/`[^`\n]+`/g, () => {
    quoted += 1
    return MARK
  })
  out = out.replace(/"[^"\n]{1,400}"|“[^”\n]{1,400}”/g, () => {
    quoted += 1
    return MARK
  })
  out = out.replace(/(^|[\s(:])'([^'\n]{2,200})'(?=[\s.,;:!?)]|$)/g, (_m, lead: string) => {
    quoted += 1
    return lead + MARK
  })
  return { text: out, quoted, codeBlocks }
}

const HYPOTHETICAL =
  /\b(for example|for instance|e\.g\.|suppose|imagine|hypothetically|such as|if (someone|a user|the user|i|you) (says?|asks?|types?|writes?|wrote|said)|a prompt like|phrases? like|the word)\b/i

const CLAUSE_SPLIT = /[.!?;\n]+|\b(?:and then|then|also|after that|afterwards|plus)\b|,\s*(?:and|but)\b/i

export function analyze(raw: string): Analysis {
  const text = (raw ?? '').slice(0, 20_000)
  const stripped = stripQuoted(text)
  const clauses = stripped.text
    .split(CLAUSE_SPLIT)
    .map(c => (c ?? '').trim())
    .filter(c => c.length > 0 && c.replace(/⟨q⟩/g, '').trim().length > 0)
    .map(c => ({ text: c, isHypothetical: HYPOTHETICAL.test(c) }))
  const count = (s: string) => (s.match(/[A-Za-z0-9_'-]+/g) ?? []).length
  return {
    instruction: stripped.text,
    clauses,
    words: count(text),
    instructionWords: count(stripped.text.replace(/⟨q⟩/g, ' ')),
    quoted: stripped.quoted,
    codeBlocks: stripped.codeBlocks,
  }
}

const NEGATOR =
  /\b(?:don'?t|do not|does not|doesn'?t|didn'?t|never|no need to|not|without|avoid|skip|stop|rather than|instead of|no|nor|neither)\b/i

/** Whether `re` is asked for in an instruction clause, only negated, or absent. */
export function hit(a: Analysis, re: RegExp): Hit {
  let negated = false
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g'
  for (const clause of a.clauses) {
    if (clause.isHypothetical) continue
    const g = new RegExp(re.source, flags)
    let m: RegExpExecArray | null
    while ((m = g.exec(clause.text)) !== null) {
      const before = clause.text.slice(0, m.index).split(/\s+/).filter(Boolean).slice(-6).join(' ')
      if (NEGATOR.test(before)) negated = true
      else return 'yes'
      if (m[0].length === 0) g.lastIndex += 1
    }
  }
  return negated ? 'negated' : 'no'
}

export function asked(a: Analysis, re: RegExp): boolean {
  return hit(a, re) === 'yes'
}

const CONTINUE =
  /^(?:please\s+)?(?:continue|go on|go ahead|keep going|carry on|proceed|resume|yes|yep|yeah|y|ok|okay|sure|do it|do that|fix it|fix that|sounds good|lgtm|next|finish it|finish up|try again|retry|again|same|that works|yes please|go for it|ship it|continue please|please do|and the rest|what's next)[\s.!,]*(?:please|thanks|thank you)?[\s.!]*$/i

/** A brief reply that only makes sense as part of the task already under way. */
export function isContinuation(raw: string): boolean {
  const t = (raw ?? '').trim()
  if (t.length === 0 || t.length > 60) return false
  return CONTINUE.test(t)
}

/** Lowercase word tokens of length >= 3, light suffix folding, for skill matching. */
export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9+#-]{2,}/g) ?? []).map(stem)
}

export function stem(w: string): string {
  return w
    .replace(/(?:ing|ings)$/, '')
    .replace(/(?:ies)$/, 'y')
    .replace(/(?:es|s)$/, '')
    .replace(/ed$/, '')
}
