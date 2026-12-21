// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Device data a block declares with a `source` (the flash form mints the value,
 * or the host writes the flashed product's id) and the two RainMaker slots a
 * behavior can fill (node attributes, the proof of possession). Both are
 * inert until a block uses them: a product without such a row or slot gets
 * the device_data.csv and the RainMaker glue it always had.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const rm = await import(join(ROOT, 'engine/dist/frameworks/rainmaker.js'))

const row = (key, extra = {}) => ({ namespace: 'zc_id', key, type: 'data', encoding: 'string', label: key, required: true, ...extra })

test('device_data.csv keeps its six columns when no row has a source', () => {
  const csv = eng.deviceDataCsv([row('token')])
  assert.ok(csv.includes('\nkey,type,encoding,value,label,required\n'))
  assert.ok(csv.includes('\nzc_id,namespace,,,,\n'))
  assert.ok(csv.endsWith('\ntoken,data,string,,token,yes\n'))
})

test('device_data.csv gains source and generate once a row has a source', () => {
  const csv = eng.deviceDataCsv([row('product', { source: 'product' }), row('pop', { source: 'generated', generate: 'hex8' }), row('note')])
  assert.ok(csv.includes('\nkey,type,encoding,value,label,required,source,generate\n'))
  assert.ok(csv.includes('\nzc_id,namespace,,,,,,\n'))
  assert.ok(csv.includes('\nproduct,data,string,,product,yes,product,\n'))
  assert.ok(csv.includes('\npop,data,string,,pop,yes,generated,hex8\n'))
  assert.ok(csv.endsWith('\nnote,data,string,,note,yes,,\n'))
})

test('a generated or product key is checked: a required data/string with no default', () => {
  const decl = (k) => ({ device_data: { namespace: 'zc_id', keys: [k] } })
  assert.deepEqual(eng.checkDeviceDataDecl(decl({ key: 'pop', type: 'data', encoding: 'string', source: 'generated', generate: 'hex8' })), [])
  assert.deepEqual(eng.checkDeviceDataDecl(decl({ key: 'product', type: 'data', encoding: 'string', source: 'product' })), [])
  assert.ok(eng.checkDeviceDataDecl(decl({ key: 'pop', type: 'data', encoding: 'string', source: 'generated' })).length > 0, 'no generate shape')
  assert.ok(eng.checkDeviceDataDecl(decl({ key: 'pop', type: 'data', encoding: 'u8', source: 'generated', generate: 'hex8' })).length > 0, 'not a string')
  assert.ok(eng.checkDeviceDataDecl(decl({ key: 'pop', type: 'data', encoding: 'string', source: 'generated', generate: 'hex8', default: 'x' })).length > 0, 'a default')
  assert.ok(eng.checkDeviceDataDecl(decl({ key: 'x', type: 'data', encoding: 'string', generate: 'hex8' })).length > 0, 'generate without a source')
})

test('the RainMaker glue is unchanged until a behavior fills the node-attribute or PoP slot', () => {
  const plain = rm.genAppRainmakerCpp([])
  assert.ok(plain.includes('esp_err_t err = app_network_start(POP_TYPE_RANDOM);'))
  assert.ok(!plain.includes('zc_pop_type'))
  assert.ok(!plain.includes('Node attributes contributed'))
  const filled = rm.genAppRainmakerCpp([{ slots: { rainmaker_node_attributes: 'esp_rmaker_node_add_attribute(node, "k", "v");', rainmaker_prov_pop: 'zc_pop_type = POP_TYPE_CUSTOM;' } }])
  const at = (s) => { const i = filled.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i }
  assert.ok(at('esp_rmaker_node_add_attribute(node, "k", "v");') < at('Node-level features contributed'))
  assert.ok(at('auto zc_pop_type = POP_TYPE_RANDOM;') < at('zc_pop_type = POP_TYPE_CUSTOM;'))
  assert.ok(at('zc_pop_type = POP_TYPE_CUSTOM;') < at('app_network_start(zc_pop_type)'))
})
