// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a product's partition table holds what its frameworks need. A
 * framework says `partitions: [model]` (voice); a table says
 * `provides_partitions:`, which check.py holds to its partitions.csv. One
 * answer for the validator and the generator.
 */
import type { Block } from './types.js'

/** Each partition the frameworks need, with the frameworks that need it. */
export function neededPartitions(frameworks: readonly string[], block: (name: string) => Block | undefined): Map<string, string[]> {
  const need = new Map<string, string[]>()
  for (const f of frameworks) {
    for (const p of block(f)?.partitions ?? []) need.set(p, [...(need.get(p) ?? []), f])
  }
  return need
}

/** A table's flash size in MB, from its CONFIG_ESPTOOLPY_FLASHSIZE_<n>MB.
 *  The size lives in the table's sdkconfig.defaults, which only the assembled
 *  catalog (scripts/assemble_blocks.py) folds into the block, so on a raw
 *  authoring tree this is null for every table. */
export function tableFlashMb(table: Block | undefined): number | null {
  for (const k of Object.keys(table?.sdkconfig ?? {})) {
    const m = /^CONFIG_ESPTOOLPY_FLASHSIZE_(\d+)MB$/.exec(k)
    if (m) return Number(m[1])
  }
  return null
}

/** Beside voice, these need a 16 MB table: audio + one of them fills 98% of
 *  8mb-voice's OTA slot (measured, audio + Matter). */
export const VOICE_BIG_TRANSPORTS = ['matter', 'rainmaker', 'ble_mesh'] as const

/** The smallest flash a product's table may have, in MB (0: no floor). */
export function minTableFlashMb(frameworks: readonly string[]): number {
  return frameworks.includes('audio') && VOICE_BIG_TRANSPORTS.some(f => frameworks.includes(f)) ? 16 : 0
}

/** `partition-tables/2mb`, `code_blocks/partition-tables/2mb/partitions.csv`
 *  and `2mb` all name the bundled table `2mb`. */
export function normalizePartitionTableName(name: string): string {
  return name.trim()
    .replace(/^(\.\/)+/, '')
    .replace(/^(code_blocks\/)?partition-tables\//, '')
    .replace(/\/partitions\.csv$/, '')
    .replace(/\/+$/, '')
}

/** The partitions of base_firmware/partitions.csv: the layout of a product that
 *  names no table. check.py keeps the two the same. */
export const BASE_PARTITIONS = ['esp_secure_cert', 'nvs', 'nvs_keys', 'otadata', 'phy_init', 'ota_0', 'ota_1', 'fctry']

/** The partitions in `need` that the layout does not carry: `table` by name
 *  (normalized, so `partition-tables/8mb` is `8mb`), or the base layout when
 *  none is named. A named table that is not in `tables` carries nothing. When
 *  the caller loaded no tables at all, or the table declares no
 *  provides_partitions, it is not judged here (returns []). */
export function partitionsMissing(table: string | undefined, need: Iterable<string>, tables: Map<string, Block>): string[] {
  let has: string[] | undefined = BASE_PARTITIONS
  if (table) {
    if (tables.size === 0) return []
    const block = tables.get(normalizePartitionTableName(table))
    has = block ? block.provides_partitions : []
  }
  if (!has) return []
  return [...need].filter(p => !has.includes(p))
}

/** The smallest bundled table that holds every partition in `need` and has at
 *  least `minFlashMb` (0: any size); undefined when none does. */
export function smallestTableHolding(need: Set<string>, tables: Map<string, Block>, minFlashMb = 0): string | undefined {
  return [...tables.keys()]
    .filter(name => !!tables.get(name)?.provides_partitions && partitionsMissing(name, need, tables).length === 0 &&
      (minFlashMb === 0 || (tableFlashMb(tables.get(name)) ?? 0) >= minFlashMb))
    .sort((a, b) => (tableFlashMb(tables.get(a)) ?? 99) - (tableFlashMb(tables.get(b)) ?? 99) || a.localeCompare(b))[0]
}

/** Why `table` cannot serve frameworks needing `need`, or null. The table it
 *  suggests also meets `minFlashMb` (minTableFlashMb), so following it does
 *  not meet the next refusal. */
export function partitionTableProblem(table: string | undefined, need: Map<string, string[]>, tables: Map<string, Block>, minFlashMb = 0): string | null {
  if (need.size === 0) return null
  const missing = partitionsMissing(table, need.keys(), tables)
  if (missing.length === 0) return null
  const what = missing.map(p => `'${p}' (${need.get(p)!.join(', ')})`).join(' and ')
  const fit = smallestTableHolding(new Set(need.keys()), tables, minFlashMb)
  return `partition table '${table ?? '(default)'}' has no ${what} partition — ` +
    (fit ? `set partition_table: ${fit}` : 'no bundled table holds them all')
}
