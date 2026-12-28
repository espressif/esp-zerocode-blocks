// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Documents somebody else wrote (a product.yml, a product's service files),
 * read once into plain data, which is what is checked and what is generated
 * from: what a parser of YAML or JSON makes, as a finite tree.
 */

export interface PlainCaps {
  /** Levels of nesting. */
  depth: number
  /** Values in all, a shared one counted each time it is reached. */
  nodes: number
  /** Characters in all strings and keys together. */
  chars: number
}

export const PLAIN_CAPS: PlainCaps = { depth: 32, nodes: 50_000, chars: 2_000_000 }

/** A key or a value from a document, for a message: printable, one line,
 *  never long. */
export function shown(v: string): string {
  const t = JSON.stringify(v).slice(1, -1).replace(/[\x7f-\x9f\u2028\u2029]/g, '?')
  return t.length > 60 ? `${t.slice(0, 57)}...` : t
}

/** `v` as plain data, or what about it is not. */
export function plainCopy(v: unknown, caps: PlainCaps = PLAIN_CAPS): { value: unknown; problem?: undefined } | { value?: undefined; problem: string } {
  let nodes = 0
  let chars = 0
  const spend = (s: string): string => {
    chars += s.length
    if (chars > caps.chars) throw new Error(`the document holds over ${caps.chars} characters of text`)
    return s
  }
  const copy = (x: unknown, at: string, depth: number): unknown => {
    if (++nodes > caps.nodes) throw new Error(`the document holds over ${caps.nodes} values`)
    if (x === null || typeof x === 'number' || typeof x === 'boolean') return x
    if (typeof x === 'string') return spend(x)
    const isMapping = typeof x === 'object' && Object.getPrototypeOf(Object.getPrototypeOf(x) ?? Object.prototype) === null
    if (!Array.isArray(x) && !isMapping) throw new Error(`${at || 'the document'} is not text, a number, true, false, a list or a mapping`)
    // A YAML alias can make a document that holds itself: this ends it.
    if (depth >= caps.depth) throw new Error(`${at || 'the document'} is nested over ${caps.depth} levels deep`)
    if (Array.isArray(x)) return x.map((y, i) => copy(y, `${at}[${i}]`, depth + 1))
    // fromEntries: `__proto__` is a key like any other.
    return Object.fromEntries(Object.entries(x as object).filter(([, y]) => y !== undefined)
      .map(([k, y]) => [spend(k), copy(y, at ? `${at}.${shown(k)}` : shown(k), depth + 1)]))
  }
  try {
    return { value: copy(v, '', 0) }
  } catch (e) {
    return { problem: (e as Error).message }
  }
}

/** Every string in plain data, keys included, with where it sits. */
export function* strings(v: unknown, at: string[] = []): Generator<{ at: string[]; text: string; key: boolean }> {
  if (typeof v === 'string') yield { at, text: v, key: false }
  else if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* strings(x, [...at, String(i)])
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      yield { at: [...at, k], text: k, key: true }
      yield* strings(x, [...at, k])
    }
  }
}
