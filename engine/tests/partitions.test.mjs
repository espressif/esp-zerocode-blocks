// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A framework's partition needs (`partitions:`) are checked against what the
// product's table carries (`provides_partitions:`), so a named table missing
// one is refused with the table that would do — instead of a boot with no
// voice models.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const table = (name, mb, parts) => [name, {
  id: `partition-tables/${name}`, kind: 'partition_table', description: name,
  sdkconfig: { [`CONFIG_ESPTOOLPY_FLASHSIZE_${mb}MB`]: 'y' }, provides_partitions: parts,
}]
const TABLES = new Map([
  table('8mb', 8, ['nvs', 'ota_0', 'ota_1']),
  table('8mb-voice', 8, ['nvs', 'ota_0', 'ota_1', 'model']),
  table('16mb-voice', 16, ['nvs', 'ota_0', 'ota_1', 'model']),
])
const FW = new Map([
  ['audio', { id: 'frameworks/audio', kind: 'framework', partitions: ['model'] }],
  ['rainmaker', { id: 'frameworks/rainmaker', kind: 'framework' }],
])
const need = (frameworks) => eng.neededPartitions(frameworks, (f) => FW.get(f))

test('a table missing a needed partition is refused, naming who needs it and the table that would do', () => {
  assert.equal(eng.partitionTableProblem('8mb-voice', need(['audio']), TABLES), null)
  assert.equal(eng.partitionTableProblem('8mb', need(['audio']), TABLES),
    "partition table '8mb' has no 'model' (audio) partition — set partition_table: 8mb-voice")
  assert.match(eng.partitionTableProblem(undefined, need(['audio']), TABLES), /'\(default\)' has no 'model' \(audio\) partition/)
  // the suggested table meets the 16 MB floor, so following it ends the refusals
  assert.match(eng.partitionTableProblem('8mb', need(['audio', 'rainmaker']), TABLES, eng.minTableFlashMb(['audio', 'rainmaker'])), /set partition_table: 16mb-voice$/)
  // nothing needed, nothing to say
  assert.equal(eng.partitionTableProblem(undefined, need(['rainmaker']), TABLES), null)
  // the base layout carries fctry: a framework needing only it is fine with no table
  assert.equal(eng.partitionTableProblem(undefined, new Map([['fctry', ['fx']]]), TABLES), null)
})

test('a named table is matched by its normalized name, and one that is not bundled carries nothing', () => {
  assert.equal(eng.partitionTableProblem('partition-tables/8mb-voice', need(['audio']), TABLES), null)
  assert.equal(eng.partitionTableProblem('code_blocks/partition-tables/8mb-voice/partitions.csv', need(['audio']), TABLES), null)
  assert.match(eng.partitionTableProblem('partition-tables/8mb', need(['audio']), TABLES), /has no 'model' \(audio\) partition/)
  assert.match(eng.partitionTableProblem('nope', need(['audio']), TABLES), /'nope' has no 'model' \(audio\) partition — set partition_table: 8mb-voice/)
  // a caller that loaded no tables cannot judge a named one
  assert.equal(eng.partitionTableProblem('nope', need(['audio']), new Map()), null)
})

test('the bundled tables declare what their partitions.csv carries, and audio needs model', () => {
  const dir = join(ROOT, 'code_blocks/partition-tables')
  const bundled = new Map()
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, 'block.yml')
    if (existsSync(file)) bundled.set(name, parse(readFileSync(file, 'utf-8')))
  }
  // The flash size lives in each table's sdkconfig.defaults; fold it in as
  // scripts/assemble_blocks.py does, so the suggestion is the one users see.
  for (const [name, block] of bundled) {
    const defaults = join(dir, name, 'sdkconfig.defaults')
    if (!existsSync(defaults)) continue
    const sdkconfig = {}
    for (const line of readFileSync(defaults, 'utf-8').split('\n')) {
      const m = /^(CONFIG_[A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (m) sdkconfig[m[1]] = m[2]
    }
    block.sdkconfig = { ...sdkconfig, ...(block.sdkconfig ?? {}) }
  }
  const audio = parse(readFileSync(join(ROOT, 'code_blocks/frameworks/audio/block.yml'), 'utf-8'))
  const voice = eng.neededPartitions(['audio'], () => audio)
  // the same tables main accepted for voice, and no others
  const accepted = [...bundled.keys()].filter((t) => eng.partitionTableProblem(t, voice, bundled) === null).sort()
  assert.deepEqual(accepted, ['16mb-voice', '8mb-voice'])
  assert.notEqual(eng.partitionTableProblem(undefined, voice, bundled), null)
  // the table a refusal suggests, on the real tables
  assert.match(eng.partitionTableProblem('8mb', voice, bundled), /set partition_table: 8mb-voice$/)
  assert.match(eng.partitionTableProblem('8mb', voice, bundled, eng.minTableFlashMb(['audio', 'matter'])), /set partition_table: 16mb-voice$/)
})
