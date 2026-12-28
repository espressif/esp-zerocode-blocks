// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/** A product.yml as validateProduct() and generate() both read it: plain data
 *  (plain.ts) of the right shape, with ids that can be directory names
 *  (ids.ts). Neither looks at the document it was given again. */
import type { BoardFile, Product } from './types.js'
import { productIdProblems } from './ids.js'
import { plainCopy, shown } from './plain.js'

const TEXT = ['id', 'name', 'description', 'partition_table', 'ui'] as const
const LISTS = ['frameworks', 'exclude', 'sdkconfig_fragments', 'services', 'ci_chips', 'keywords'] as const
const MAPS = ['extra_sdkconfig', 'derived_sdkconfig', 'product_metadata', 'params'] as const

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isScalar = (v: unknown): boolean => v === null || typeof v !== 'object'

/** The product as plain data, or every reason it cannot be read. A key left
 *  empty in the YAML (`exclude:`) is absent; no `frameworks:` is none. */
export function readProduct(given: unknown, board?: BoardFile | null): { product: Product; problems: [] } | { product?: undefined; problems: string[] } {
  const copy = plainCopy(given)
  if (copy.problem !== undefined) return { problems: [copy.problem] }
  if (!isMap(copy.value)) return { problems: ['a product is a mapping (id, name, instances, …)'] }
  const p = copy.value
  for (const k of Object.keys(p)) if (p[k] === null) delete p[k]
  const problems: string[] = []
  for (const k of TEXT) if (p[k] !== undefined && typeof p[k] !== 'string') problems.push(`${k}: must be text`)
  if (p.id === undefined || p.id === '') problems.push('product is missing required `id:` field')
  for (const k of LISTS) {
    const v = p[k]
    if (v !== undefined && (!Array.isArray(v) || !v.every((x) => typeof x === 'string'))) problems.push(`${k}: must be a list of names`)
  }
  for (const k of MAPS) {
    const v = p[k]
    // A list here is only warned about (validateProduct): products already
    // written with one must still re-apply.
    if (k === 'extra_sdkconfig' && !isMap(v)) continue
    if (v !== undefined && (!isMap(v) || !Object.values(v).every(isScalar))) problems.push(`${k}: must be a mapping of plain values`)
  }
  if (p.instances !== undefined && !Array.isArray(p.instances)) problems.push('instances: must be a list')
  for (const [i, inst] of (Array.isArray(p.instances) ? p.instances : []).entries()) {
    if (!isMap(inst)) {
      problems.push(`instances[${i}] must be a mapping: { block, prefix, cfg }`)
      continue
    }
    const at = typeof inst.block === 'string' ? `instances[${i}] (${shown(inst.block)})` : `instances[${i}]`
    if (inst.cfg === null) delete inst.cfg
    if (inst.cfg !== undefined && (!isMap(inst.cfg) || !Object.values(inst.cfg).every(isScalar))) problems.push(`${at}: cfg must be a mapping of plain values`)
    if (typeof inst.prefix !== 'string') problems.push(`${at}: prefix is required, as text`)
  }
  p.frameworks ??= []
  if (problems.length > 0) return { problems }
  const product = p as unknown as Product
  const ids = productIdProblems(product, board)
  return ids.length > 0 ? { problems: ids } : { product, problems: [] }
}
