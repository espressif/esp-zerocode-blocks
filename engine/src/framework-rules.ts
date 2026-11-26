// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * What a framework says about the OTHER frameworks in a product, applied before
 * validation and generation alike — so a composer (a person or an agent) lists
 * the frameworks it wants, in any order, and the engine works out the rest:
 *
 *   init order       `frameworks:` is init order. A framework inits after every
 *                    framework it requires (`requires_frameworks`), and the
 *                    list is reordered — stably, so a product that already has
 *                    it right is untouched.
 *   sdkconfig        what a pairing needs is added as a layer under the
 *                    product's own keys (Product.derived_sdkconfig): a key the
 *                    product sets wins.
 *   network          a framework that declares `network:` and has an earlier
 *                    one in the Wi-Fi owner list beside it (network.ts) inits
 *                    after it and takes its borrow_sdkconfig — it waits for the
 *                    owner's IP instead of starting Wi-Fi itself.
 *   partition table  when the product names none: the first table holding
 *                    every partition its frameworks need (partitions.ts), else
 *                    a framework's own table.
 *
 * Each of these used to be a validator error telling the composer to fix it by
 * hand — the same fix every time.
 */
import { networkLenders } from './network.js'
import { minTableFlashMb, neededPartitions, pickPartitionTable } from './partitions.js'
import type { Block, Product } from './types.js'

/** `product` with its frameworks' rules applied. `frameworkBlocks` is keyed by
 *  framework name; a framework missing from it contributes nothing (the
 *  validator reports it). */
export function applyFrameworkRules(
  product: Product,
  frameworkBlocks: Map<string, Block>,
  /** The bundled partition tables by name; with them, a product that names no
   *  table gets one holding every partition its frameworks need. */
  tables?: Map<string, Block>,
): Product {
  const given = product.frameworks ?? []
  const present = new Set(given)
  const after = new Map<string, Set<string>>()        // framework -> frameworks it inits after
  const derived: Record<string, string> = {}

  for (const name of given) {
    // Built on what it requires: after it.
    const needs = (frameworkBlocks.get(name)?.requires_frameworks ?? []).filter(f => f !== name && present.has(f))
    if (needs.length) {
      const set = after.get(name) ?? new Set<string>()
      for (const r of needs) set.add(r)
      after.set(name, set)
    }
    // Riding another framework's network: after it, with what borrowing needs.
    // Only a framework that declares `network:` rides; every other framework
    // keeps the place the product gave it.
    const lenders = frameworkBlocks.get(name)?.network ? networkLenders(name, given) : []
    if (lenders.length) {
      const set = after.get(name) ?? new Set<string>()
      for (const l of lenders) set.add(l)
      after.set(name, set)
      for (const [k, v] of Object.entries(frameworkBlocks.get(name)?.network?.borrow_sdkconfig ?? {})) derived[k] = String(v)
    }
    for (const rule of frameworkBlocks.get(name)?.with_frameworks ?? []) {
      if (!(rule.any ?? []).some(f => f !== name && present.has(f))) continue
      for (const [k, v] of Object.entries(rule.extra_sdkconfig ?? {})) derived[k] = String(v)
    }
  }

  const frameworks = orderFrameworks(given, after)
  let partition = product.partition_table
  if (!partition) {
    const own = frameworks.map(f => frameworkBlocks.get(f)?.partition_table).filter((t): t is string => !!t)
    const need = new Set(neededPartitions(frameworks, (f) => frameworkBlocks.get(f)).keys())
    partition = (tables && pickPartitionTable(need, own, tables, minTableFlashMb(frameworks))) || own[0]
  }
  // The derived keys are their own layer, below the product's fragments and
  // extra_sdkconfig: merged into extra_sdkconfig, a product key that overrides
  // one would keep the derived key's place, and a later member of the same
  // Kconfig choice that a rule sets would still win.
  const hasDerived = Object.keys(derived).length > 0
  // derived_sdkconfig is the engine's: a value the product wrote itself is
  // dropped (the validator warns that it is not a product key).
  const changed = frameworks.some((f, i) => f !== given[i]) ||
    partition !== product.partition_table || hasDerived || product.derived_sdkconfig !== undefined
  if (!changed) return product
  const out: Product = { ...product, frameworks }
  if (partition) out.partition_table = partition
  if (hasDerived) out.derived_sdkconfig = derived
  else delete out.derived_sdkconfig
  return out
}

/** Stable topological order: each framework after every one it names, and
 *  otherwise where the product put it. A cycle (two frameworks each asking to
 *  come second) keeps the product's order for the frameworks in it. */
function orderFrameworks(given: string[], after: Map<string, Set<string>>): string[] {
  const out: string[] = []
  const placed = new Set<string>()
  const pending = [...given]
  while (pending.length > 0) {
    const i = pending.findIndex(f => [...(after.get(f) ?? [])].every(d => placed.has(d) || !pending.includes(d)))
    const next = pending.splice(i === -1 ? 0 : i, 1)[0]
    out.push(next)
    placed.add(next)
  }
  return out
}
