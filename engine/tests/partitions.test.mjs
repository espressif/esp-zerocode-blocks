// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The partition table comes from what the frameworks need (`partitions:`)
// against what each table carries (`provides_partitions:`), so voice beside a
// camera stream lands on a table holding both, and a named table missing one
// is refused with the table that would do — instead of a CMake failure on a
// SPIFFS image with no partition, or a boot with no voice models.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { parse } from 'yaml'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const table = (name, mb, parts) => [name, {
  id: `partition-tables/${name}`, kind: 'partition_table', description: name,
  sdkconfig: { [`CONFIG_ESPTOOLPY_FLASHSIZE_${mb}MB`]: 'y' }, provides_partitions: parts,
}]
const TABLES = new Map([
  table('8mb-camera', 8, ['nvs', 'ota_0', 'ota_1', 'storage']),
  table('8mb-voice', 8, ['nvs', 'ota_0', 'ota_1', 'model']),
  table('16mb-voice', 16, ['nvs', 'ota_0', 'ota_1', 'model']),
  table('16mb-voice-camera', 16, ['nvs', 'ota_0', 'ota_1', 'model', 'storage']),
])
const FW = new Map([
  ['audio', { id: 'frameworks/audio', kind: 'framework', partitions: ['model'] }],
  ['webrtc', { id: 'frameworks/webrtc', kind: 'framework', partitions: ['storage'], partition_table: '8mb-camera' }],
  ['vision', { id: 'frameworks/vision', kind: 'framework', partition_table: '8mb-camera' }],
  ['rainmaker', { id: 'frameworks/rainmaker', kind: 'framework' }],
])
const product = (frameworks, over = {}) => ({ id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks, instances: [], ...over })
const ruled = (frameworks, over) => eng.applyFrameworkRules(product(frameworks, over), FW, TABLES).partition_table

test('the table holds every partition the frameworks need, a framework\'s own first', () => {
  assert.equal(ruled(['vision', 'webrtc']), '8mb-camera')          // its own table already holds storage
  assert.equal(ruled(['audio']), '8mb-voice')                      // the smallest that holds model
  assert.equal(ruled(['audio', 'vision', 'webrtc']), '16mb-voice-camera')
  assert.equal(ruled(['vision']), '8mb-camera')                     // nothing needed: the framework's table
  assert.equal(ruled(['audio', 'webrtc'], { partition_table: '16mb-voice' }), '16mb-voice') // a named table stays
})

test('voice beside a big transport gets a 16 MB table, the one the generator and validator demand', () => {
  assert.equal(ruled(['audio', 'rainmaker']), '16mb-voice')
  assert.equal(eng.minTableFlashMb(['audio', 'rainmaker']), 16)
  assert.equal(eng.minTableFlashMb(['audio']), 0)
  assert.equal(eng.minTableFlashMb(['rainmaker']), 0)
  // the table a refusal names holds every partition: beside a stream, the camera one
  assert.equal(eng.voiceTable16(['audio', 'rainmaker'], (f) => FW.get(f), TABLES), '16mb-voice')
  assert.equal(eng.voiceTable16(['audio', 'rainmaker', 'webrtc'], (f) => FW.get(f), TABLES), '16mb-voice-camera')
})

test('a table missing a needed partition is refused, naming who needs it and the table that would do', () => {
  const need = eng.neededPartitions(['audio', 'webrtc'], (f) => FW.get(f))
  assert.equal(eng.partitionTableProblem('16mb-voice-camera', need, TABLES), null)
  assert.equal(eng.partitionTableProblem('16mb-voice', need, TABLES),
    "partition table '16mb-voice' has no 'storage' (webrtc) partition — use partition_table: 16mb-voice-camera, or name none and the engine picks it")
  assert.match(eng.partitionTableProblem(undefined, need, TABLES), /'\(default\)' has no 'model' \(audio\) and 'storage' \(webrtc\) partition/)
  // the base layout carries fctry: a framework needing only it is fine with no table
  assert.equal(eng.partitionTableProblem(undefined, new Map([['fctry', ['fx']]]), TABLES), null)
  // the suggested table meets the 16 MB floor, so following it ends the refusals
  const voice = eng.neededPartitions(['audio'], (f) => FW.get(f))
  assert.match(eng.partitionTableProblem('8mb-camera', voice, TABLES, 16), /use partition_table: 16mb-voice,/)
  assert.match(eng.partitionTableProblem('8mb-camera', voice, TABLES), /use partition_table: 8mb-voice,/)
  assert.equal(eng.partitionTableProblem(undefined, new Map(), TABLES), null)
})

test('a named table is matched by its normalized name, and one that is not bundled carries nothing', () => {
  assert.equal(eng.partitionTableProblem('partition-tables/8mb-voice', eng.neededPartitions(['audio'], (f) => FW.get(f)), TABLES), null)
  assert.equal(eng.partitionTableProblem('code_blocks/partition-tables/8mb-voice/partitions.csv', eng.neededPartitions(['audio'], (f) => FW.get(f)), TABLES), null)
  assert.match(eng.partitionTableProblem('partition-tables/8mb', eng.neededPartitions(['audio'], (f) => FW.get(f)), TABLES), /has no 'model' \(audio\) partition/)
  assert.match(eng.partitionTableProblem('nope', eng.neededPartitions(['audio'], (f) => FW.get(f)), TABLES), /'nope' has no 'model' \(audio\) partition — use partition_table: 8mb-voice,/)
  // a caller that loaded no tables cannot judge a named one
  assert.equal(eng.partitionTableProblem('nope', eng.neededPartitions(['audio'], (f) => FW.get(f)), new Map()), null)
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
  // the same tables main accepted for voice, plus 16mb-voice-camera (voice beside a stream), and no others
  const accepted = [...bundled.keys()].filter((t) => eng.partitionTableProblem(t, voice, bundled) === null).sort()
  assert.deepEqual(accepted, ['16mb-voice', '16mb-voice-camera', '8mb-voice'])
  assert.notEqual(eng.partitionTableProblem(undefined, voice, bundled), null)
  // the table a refusal suggests, on the real tables
  assert.match(eng.partitionTableProblem('8mb', voice, bundled), /use partition_table: 8mb-voice,/)
  assert.match(eng.partitionTableProblem('8mb', voice, bundled, eng.minTableFlashMb(['audio', 'matter'])), /use partition_table: 16mb-voice,/)
})
