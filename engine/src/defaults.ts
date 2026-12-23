// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Default blocks: what every product gets without listing it. The base list
 * (behaviors) lives in `base_firmware/defaults.yml`; each framework block adds
 * its own under `defaults:` — behaviors, or a device type with usable defaults
 * (vision's camera). A product that lists a default keeps its own instance,
 * and `exclude:` in product.yml leaves one out.
 */
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { Block, Instance, Product } from './types.js'

export const BASE_DEFAULTS_FILE = 'defaults.yml'

/** The base default list from `<baseFirmwareDir>/defaults.yml`; [] when absent. */
export async function loadBaseDefaults(baseFirmwareDir: string): Promise<string[]> {
  let text: string
  try {
    text = await fs.readFile(path.join(baseFirmwareDir, BASE_DEFAULTS_FILE), 'utf-8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  const doc = (parseYaml(text) ?? {}) as { defaults?: unknown }
  if (doc.defaults === undefined || doc.defaults === null) return []
  if (!Array.isArray(doc.defaults) || doc.defaults.some((d) => typeof d !== 'string')) {
    throw new Error(`${BASE_DEFAULTS_FILE}: 'defaults' must be a list of block ids`)
  }
  return doc.defaults as string[]
}

/** Every default that applies to `product`: the base list, then each selected
 *  framework's, without repeats. `frameworkBlocks` is keyed by framework name. */
export function defaultBlockIds(
  product: Product,
  frameworkBlocks: Map<string, Block>,
  baseDefaults: string[],
): string[] {
  const ids = [...baseDefaults]
  for (const name of product.frameworks ?? []) ids.push(...(frameworkBlocks.get(name)?.defaults ?? []))
  return [...new Set(ids)]
}

/** A product's own value for a Kconfig key, or undefined when it sets none. */
export type KeyValue = (key: string) => unknown

/** The keys a product sets itself: what its frameworks' rules derive, its
 *  sdkconfig_fragments (`fragments`, the fragment blocks by id), then
 *  extra_sdkconfig, later wins. Instance blocks are
 *  not read — defaults decide which instances exist. */
export function productKeyLookup(product: Product, fragments: Map<string, Block> = new Map()): KeyValue {
  return (key) => {
    let value: unknown = product.derived_sdkconfig?.[key]
    for (const frag of product.sdkconfig_fragments ?? []) {
      const v = fragments.get(`sdkconfig-fragments/${frag}`)?.sdkconfig?.[key]
      if (v !== undefined) value = v
    }
    const extra = product.extra_sdkconfig?.[key]
    return extra !== undefined ? extra : value
  }
}

/** The prefix of an instance the engine adds itself (a default, a required
 *  block): the block's name in upper case, `_2`, `_3`… when taken. */
export function autoPrefix(blockId: string, used: Set<string>): string {
  const base = (blockId.split('/').pop() ?? blockId).toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  let prefix = base
  for (let n = 2; used.has(prefix); n++) prefix = `${base}_${n}`
  return prefix
}

/** Why `block` cannot be added to a product with no cfg of its own, or [] —
 *  it must exist, apply on every chip and need no cfg. What KIND it must be
 *  is the caller's rule (defaults and requires_blocks differ). */
export function autoAddProblems(id: string, block: Block | undefined): string[] {
  if (!block) return [`'${id}' is not a block`]
  if (block.target) return [`'${id}' is for ${block.target} only`]
  return Object.entries(block.params ?? {})
    .filter(([, p]) => p.required && p.default === undefined)
    .map(([name]) => `'${id}' needs cfg.${name}`)
}

/** `product` with its defaults appended as ordinary instances (default cfg).
 *  A default the product already lists, under any prefix, is not added again. */
export function withDefaults(
  product: Product,
  frameworkBlocks: Map<string, Block>,
  baseDefaults: string[],
): Product {
  const instances = product.instances ?? []
  const listed = new Set(instances.map((i) => i.block))
  const excluded = new Set(product.exclude ?? [])
  const used = new Set(instances.map((i) => i.prefix))
  const added: Instance[] = []
  for (const id of defaultBlockIds(product, frameworkBlocks, baseDefaults)) {
    if (listed.has(id) || excluded.has(id)) continue
    const prefix = autoPrefix(id, used)
    used.add(prefix)
    added.push({ block: id, prefix, cfg: {} })
  }
  return added.length ? { ...product, instances: [...instances, ...added] } : product
}

/** Names in `exclude:` that are not a default of this product. */
export function unknownExcludes(
  product: Product,
  frameworkBlocks: Map<string, Block>,
  baseDefaults: string[],
): string[] {
  const defaults = new Set(defaultBlockIds(product, frameworkBlocks, baseDefaults))
  return (product.exclude ?? []).filter((id) => !defaults.has(id))
}

/** Problems with a default list: each id must be a chip-agnostic behavior (or,
 *  in a framework's list, device type) in `blocks` that needs no cfg. `owner`
 *  names the list in messages. */
export function validateDefaults(ids: string[], blocks: Map<string, Block>, owner: string): string[] {
  const problems: string[] = []
  for (const id of ids) {
    const block = blocks.get(id)
    if (block && block.kind !== 'behavior' && !(block.kind === 'device_type' && owner.startsWith('frameworks/'))) {
      problems.push(`${owner}: default '${id}' is a ${block.kind}, not a behavior`)
    } else {
      problems.push(...autoAddProblems(id, block).map((p) => `${owner}: default ${p}`))
    }
  }
  return problems
}
