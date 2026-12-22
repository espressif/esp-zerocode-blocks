// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Ids that become directory names. A product.yml and a board.yaml may be
 * written by an agent, so what they name is checked here before it is joined
 * to a path: every id is one plain name (a block's is `<kind>/<name>`), and
 * the path it makes is a direct child of its root. The loaders call the
 * joins; validateProduct() and generate() both start with
 * productIdProblems(), so they refuse the same ids in the same words.
 */
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { type BoardFile, type Product, DIR_TO_BLOCK_KIND } from './types.js'
import { normalizePartitionTableName } from './partitions.js'

/** Prefix marking a block ref as product-local rather than catalog. */
export const LOCAL_BLOCK_PREFIX = 'local/'

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** An id for a message: quoted, one line, never long. */
function quoted(id: unknown): string {
  if (typeof id !== 'string') return Array.isArray(id) ? 'a list' : id === null ? 'null' : typeof id
  const t = JSON.stringify(id).slice(1, -1)
  return `'${t.length > 60 ? `${t.slice(0, 57)}...` : t}'`
}

/** Why `id` is not a plain name for `what` ('framework', 'board'), or null. */
export function plainNameProblem(what: string, id: unknown): string | null {
  return typeof id === 'string' && NAME.test(id) ? null : `${quoted(id)} is not a ${what} name (letters, digits, - and _, at most 64)`
}

/** Why `id` is not a block id, or null: `<kind>/<name>` or `local/<name>`. */
export function blockIdProblem(id: unknown): string | null {
  if (typeof id === 'string') {
    const at = id.indexOf('/')
    const dir = id.slice(0, Math.max(at, 0))
    if ((dir === 'local' || Object.hasOwn(DIR_TO_BLOCK_KIND, dir)) && NAME.test(id.slice(at + 1))) return null
  }
  return `${quoted(id)} is not a block id (<kind>/<name>, like drivers/relay)`
}

/** `root/name` for a name that passes its check; throws for any other. */
export function childOf(root: string, what: string, name: unknown): string {
  const bad = plainNameProblem(what, name)
  if (bad) throw new Error(bad)
  const child = path.resolve(root, name as string)
  if (path.dirname(child) !== path.resolve(root)) throw new Error(`${quoted(name)} leaves ${root}`)
  return path.join(root, name as string)
}

/** Throws when `file`, links followed, is not inside `root`, links followed.
 *  A missing file passes: opening it says so better. */
export async function assertInside(root: string, file: string): Promise<void> {
  const real = await fs.realpath(file).catch(() => null)
  if (real === null) return
  const rel = path.relative(await fs.realpath(root), real)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${file} leaves ${root}: it is, or is under, a link to somewhere else`)
}

/** Every id in a product, and its board's, that could not be a directory
 *  name; [] when all could. Says nothing about whether each one exists. */
export function productIdProblems(product: Product, board?: BoardFile | null): string[] {
  const out: string[] = []
  const add = (at: string, problem: string | null) => {
    if (problem) out.push(`${at} ${problem}`)
  }
  const each = (key: string, list: unknown, check: (v: unknown) => string | null) => {
    if (Array.isArray(list)) list.forEach((v, i) => add(`${key}[${i}]`, check(v)))
  }
  const p = product as unknown as Record<string, unknown>
  if (Array.isArray(p.instances)) {
    p.instances.forEach((inst, i) => add(`instances[${i}].block`, blockIdProblem((inst as { block?: unknown } | null)?.block)))
  }
  each('exclude', p.exclude, blockIdProblem)
  each('frameworks', p.frameworks, (v) => plainNameProblem('framework', v))
  each('sdkconfig_fragments', p.sdkconfig_fragments, (v) => plainNameProblem('fragment', v))
  if (p.partition_table !== undefined && p.partition_table !== null) {
    const t = p.partition_table
    add('partition_table', plainNameProblem('partition table', typeof t === 'string' ? normalizePartitionTableName(t) : t))
  }
  if (board?.bmgr?.board) add('bmgr.board', plainNameProblem('board', board.bmgr.board))
  return out
}
