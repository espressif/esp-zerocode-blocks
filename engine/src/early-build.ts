// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The composition a product's first build starts from, before its own blocks
 * exist: the base firmware, the selected frameworks, one neutral instance (a
 * product needs at least one), and whatever each framework declares under
 * `early_build:`. Built from block data only.
 */
import { loadBlock } from './loader.js'
import { loadBoardFacts, loadPartitionTables, type GeneratorPaths } from './generator.js'
import { minTableFlashMb, pickPartitionTable } from './partitions.js'
import { bmgrBoardOf, type BoardFile, type Instance, type Product } from './types.js'

const NEUTRAL: Instance = { block: 'behaviors/uptime_log', prefix: 'EARLY_UPTIME', cfg: {} }
const MIB = 1024 * 1024

export type EarlyBuildComposition = { product: Product } | { skip: string }

export async function earlyBuildComposition(
  paths: GeneratorPaths,
  input: { frameworks: string[]; chip: string; board?: BoardFile | null },
): Promise<EarlyBuildComposition> {
  const bmgrBoard = bmgrBoardOf(input.board)
  const facts = bmgrBoard ? await loadBoardFacts(paths, bmgrBoard) : null
  const boardTypes = new Set((facts?.devices ?? []).map((d) => d.type))
  const instances: Instance[] = [NEUTRAL]
  const declared: string[] = []
  const need = new Set<string>()

  for (const fw of [...input.frameworks].sort()) {
    const block = await loadBlock(paths, `frameworks/${fw}`)
    for (const p of block.partitions ?? []) need.add(p)
    // The framework's own table, as the full build's framework rules read it.
    const own = block.partition_table ?? block.early_build?.partition_table
    if (own && !declared.includes(own)) declared.push(own)
    const decl = block.early_build
    if (!decl) continue
    if (decl.min_flash_mb && facts?.flashBytes && facts.flashBytes < decl.min_flash_mb * MIB) {
      return { skip: `frameworks/${fw} needs ${decl.min_flash_mb} MB of flash; the board has ${facts.flashBytes / MIB} MB` }
    }
    for (const inst of decl.instances ?? []) {
      if (inst.unless_board_has && boardTypes.has(inst.unless_board_has)) continue
      if (instances.some((i) => i.prefix === inst.prefix)) continue
      instances.push({ block: inst.block, prefix: inst.prefix, cfg: { ...(inst.cfg ?? {}) } })
    }
  }

  // One table for all of them, picked as partitions.ts picks it for a product
  // whenever something is needed: a declared table first, if it holds every
  // needed partition and meets the flash floor (voice beside a big transport
  // needs 16 MB, which voice's own 8mb-voice does not meet), else the smallest
  // bundled one that does.
  let partitionTable = declared.length === 1 ? declared[0] : undefined
  if (declared.length > 1 || need.size) {
    partitionTable = pickPartitionTable(need, declared, await loadPartitionTables(paths), minTableFlashMb(input.frameworks))
    if (!partitionTable) {
      return { skip: `no partition table holds what the frameworks need (${[...need].join(', ')}; they name ${declared.join(', ') || 'none'})` }
    }
  }

  return {
    product: {
      id: 'early-build',
      name: 'Early build',
      description: 'The selected frameworks before the product adds its own blocks.',
      keywords: [],
      frameworks: [...input.frameworks],
      instances,
      ...(partitionTable ? { partition_table: partitionTable } : {}),
    },
  }
}
