// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/** `requires_blocks:` — the rules are in CLAUDE.md → Block top-level fields. */
import type { Block, BlockKind, Instance, Product } from './types.js'
import { autoAddProblems, autoPrefix, withDefaults } from './defaults.js'
import { targetMatches } from './hardware.js'

/** The kinds a block may require, each with what such a target must also be.
 *  A kind missing here cannot be required. */
const REQUIRABLE: Partial<Record<BlockKind, (block: Block) => string | null>> = {
  behavior: (block) => (block.singleton ? null : 'is not a singleton'),
  service: () => null,
}

/** Why `id` cannot be a required block, or []: the defaults rule (it exists,
 *  applies on every chip, needs no cfg), plus a requirable kind's own rule. */
export function requiredBlockProblems(id: string, block: Block | undefined): string[] {
  if (!block) return autoAddProblems(id, block)
  const rule = REQUIRABLE[block.kind]
  if (!rule) return [`'${id}' is a ${block.kind}, which cannot be required (${Object.keys(REQUIRABLE).join(', ')} only)`]
  const own = rule(block)
  return [...autoAddProblems(id, block), ...(own ? [`'${id}' ${own}`] : [])]
}

export interface RequiredBlocks {
  product: Product
  /** Each is an error: the validator reports it, generate() throws. */
  problems: string[]
}

/** The instances a product composes: its own, its defaults (withDefaults),
 *  and every block either of them requires, each placed before the first
 *  instance needing it. A default an instance requires moves up to it.
 *  With `chip`, an instance whose `target:` is another chip requires nothing,
 *  as the generator skips it; without one (the validator), every instance's
 *  requirements are followed. Problems are reported once each, in terms of the
 *  instances the product lists. */
export function withDefaultsAndRequired(
  product: Product,
  frameworkBlocks: Map<string, Block>,
  baseDefaults: string[],
  blocks: ReadonlyMap<string, Block>,
  chip?: string,
): RequiredBlocks {
  const given = product.instances ?? []
  const pendingDefaults = new Map(
    (withDefaults(product, frameworkBlocks, baseDefaults).instances ?? []).slice(given.length).map((i) => [i.block, i]),
  )
  const cycles = requiresCycles([...given, ...pendingDefaults.values()].map((i) => i.block), blocks)
  // Defaults still apply, so a check that relies on one reports nothing beside the cycle.
  if (cycles.length > 0) return { product: withDefaults(product, frameworkBlocks, baseDefaults), problems: cycles }
  const listedAt = new Map<string, number>()
  given.forEach((inst, i) => { if (!listedAt.has(inst.block)) listedAt.set(inst.block, i) })
  const excluded = new Set(product.exclude ?? [])
  const used = new Set([...given, ...pendingDefaults.values()].map((i) => i.prefix))
  const placed = new Set<string>()
  const problems = new Set<string>()
  const out: Instance[] = []

  /** Put `id`, which `parent` requires on behalf of `root` (the instance being
   *  placed), into `out`. Returns false when it could not be. */
  const place = (id: string, parent: string, root: { desc: string; at: number }): boolean => {
    const via = parent === root.desc ? root.desc : `${parent} (required by ${root.desc})`
    const block = blocks.get(id)
    const bad = requiredBlockProblems(id, block)
    if (bad.length > 0) {
      for (const p of bad) problems.add(`${via} requires ${id}, but ${p}`)
      return false
    }
    const at = listedAt.get(id)
    if (at !== undefined) {
      if (at > root.at) {
        problems.add(
          `${id} is required by ${parent === root.desc ? root.desc : `${parent}, which ${root.desc} requires`}, ` +
          `so it must come before ${root.desc} in instances: (it is at position ${at + 1}, ${root.desc} at ${root.at + 1}). ` +
          'Init order is instance order — move it up, or drop it and the engine adds it in place')
      }
      return true
    }
    if (placed.has(id)) return true
    if (excluded.has(id)) {
      problems.add(`exclude: '${id}' is required by ${via} — drop it from exclude:, or drop ${root.desc}`)
      return false
    }
    for (const dep of block!.requires_blocks ?? []) {
      if (!place(dep, id, root)) return false
    }
    placed.add(id)
    const asDefault = pendingDefaults.get(id)
    pendingDefaults.delete(id)
    const prefix = asDefault?.prefix ?? autoPrefix(id, used)
    used.add(prefix)
    out.push(asDefault ?? { block: id, prefix, cfg: {} })
    return true
  }

  const withRequirements = (inst: Instance, root: { desc: string; at: number }): void => {
    const block = blocks.get(inst.block)
    if (block && (chip === undefined || targetMatches(block, chip))) {
      for (const dep of block.requires_blocks ?? []) place(dep, root.desc, root)
    }
    out.push(inst)
  }
  given.forEach((inst, at) => withRequirements(inst, { desc: `${inst.block} (prefix=${inst.prefix})`, at }))
  while (pendingDefaults.size > 0) {
    const [id, inst] = pendingDefaults.entries().next().value as [string, Instance]
    pendingDefaults.delete(id)
    placed.add(id)
    withRequirements(inst, { desc: `${id} (a default of this product)`, at: given.length })
  }
  const changed = out.length !== given.length
  return { product: changed ? { ...product, instances: out } : product, problems: [...problems] }
}

/** Each requires_blocks cycle reachable from `ids`, once, starting at its
 *  smallest id. */
function requiresCycles(ids: string[], blocks: ReadonlyMap<string, Block>): string[] {
  const found = new Set<string>()
  const done = new Set<string>()
  const walk = (id: string, chain: string[]): void => {
    const at = chain.indexOf(id)
    if (at >= 0) {
      const cycle = chain.slice(at)
      const start = cycle.indexOf([...cycle].sort()[0])
      const rotated = [...cycle.slice(start), ...cycle.slice(0, start)]
      found.add(`requires_blocks cycle: ${[...rotated, rotated[0]].join(' → ')}`)
      return
    }
    if (done.has(id)) return
    for (const dep of blocks.get(id)?.requires_blocks ?? []) walk(dep, [...chain, id])
    done.add(id)
  }
  for (const id of ids) walk(id, [])
  return [...found]
}

/** Every block id `ids` require, transitively, beside `ids` themselves — what
 *  a caller that loads blocks one at a time must load before
 *  withDefaultsAndRequired. A cycle stops at the first repeat. */
export async function requiredClosure(
  ids: Iterable<string>,
  load: (id: string) => Promise<Block | undefined>,
): Promise<Map<string, Block>> {
  const out = new Map<string, Block>()
  const seen = new Set<string>()
  const queue = [...ids]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const block = await load(id)
    if (!block) continue
    out.set(id, block)
    queue.push(...(block.requires_blocks ?? []))
  }
  return out
}

/** Whether `block` needs the internet: it says so (`needs_internet`), or a
 *  block it requires does, at any depth. */
export function needsInternet(block: Block, blocks: ReadonlyMap<string, Block>, seen = new Set<string>()): boolean {
  if (block.needs_internet) return true
  for (const id of block.requires_blocks ?? []) {
    if (seen.has(id)) continue
    seen.add(id)
    const dep = blocks.get(id)
    if (dep && needsInternet(dep, blocks, seen)) return true
  }
  return false
}
