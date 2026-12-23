// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * A RainMaker product's identity for the phone app: the identity behaviour
 * (a framework default) puts the product's id and build on the provisioning
 * link and on the node and uses the pairing code from fctry as the PoP, the
 * generated device data declares that code as a generated key, and the config
 * header carries the product id.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-rmid-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }
  let n = 0
  return {
    paths, tpl,
    gen: async (product, chip = 'esp32c6') => {
      const outDir = join(root, `out-${n++}`)
      const result = await eng.generate(paths, { product, board: null, outDir, chip })
      return { result, outDir, read: (p) => readFileSync(join(outDir, p), 'utf8') }
    },
  }
}

const NIGHT_LIGHT = {
  id: 'rainmaker-night-light-test', name: 'Night light', description: 'pilot', frameworks: ['rainmaker'],
  instances: [
    { block: 'drivers/ws2812_strip', prefix: 'LED', cfg: { gpio: 8, num_leds: 1, hue_param: 'APP_DRIVER_PARAM_HUE', saturation_param: 'APP_DRIVER_PARAM_SATURATION', brightness_param: 'APP_DRIVER_PARAM_BRIGHTNESS' } },
    { block: 'device_types/color_light', prefix: 'LIGHT', cfg: { label: 'Night light' } },
    { block: 'behaviors/button_last_press', prefix: 'PRESS', cfg: { device: 'light', trigger_param: 'APP_DRIVER_PARAM_POWER' } },
  ],
}

test('a RainMaker product generates the glue, its identity and its pairing code', async (t) => {
  const { gen } = setup(t)
  const { read } = await gen(NIGHT_LIGHT)
  const cpp = read('components/app_rainmaker/app_rainmaker.cpp')
  // Classic's order: node, start, then provisioning with the PoP a behavior may set.
  const at = (s) => { const i = cpp.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i }
  assert.ok(at('esp_rmaker_node_init(') < at('esp_rmaker_start()'))
  assert.ok(at('esp_rmaker_start()') < at('app_network_start(zc_pop_type)'))
  assert.ok(cpp.includes('RMAKER_COMMON_EVENT'))
  // The identity, a framework default: attributes, the zc proto-ver section, the PoP from fctry.
  // The product is the one that FLASHED the board (fctry), else the built-in id.
  assert.ok(cpp.includes('esp_rmaker_node_add_attribute(node, "zc_product", zc_identity_product())'))
  assert.ok(cpp.includes('"product=%s", zc_identity_product()'))
  assert.ok(cpp.includes('nvs_get_str(h, "product", s_zc_identity_product, &len)'))
  assert.ok(cpp.includes('s_zc_identity_product : APP_PRODUCT_ID'))
  assert.ok(cpp.includes('network_prov_mgr_set_app_info("zc", "1", zc_caps, zc_n)'))
  assert.ok(cpp.includes('app_network_set_custom_pop('))
  assert.ok(cpp.includes('zc_pop_type = POP_TYPE_CUSTOM'))
  // The Time service every product gets.
  assert.ok(cpp.includes('esp_rmaker_timezone_service_enable();'))
  // The last-press param lands on the light's device and reports on the toggled param.
  assert.ok(cpp.includes('esp_rmaker_device_add_param(s_light_device, s_press_last_press)'))
  assert.ok(cpp.includes('param_id == APP_DRIVER_PARAM_POWER && s_press_last_press'))
  // The CMake glue requires the classic SDK from the registry.
  assert.ok(read('components/app_rainmaker/CMakeLists.txt').includes('espressif__esp_rainmaker'))
  // The product id reaches the firmware.
  assert.ok(read('components/app_config/include/app_config.h').includes('#define APP_PRODUCT_ID          "rainmaker-night-light-test"'))
  // The pairing code is a generated device-data key, in the CSV's new columns.
  const csv = read('device_data.csv')
  assert.ok(csv.includes('key,type,encoding,value,label,required,source,generate'))
  assert.ok(csv.includes('zc_id,namespace,,,,,,'))
  assert.ok(csv.includes('product,data,string,,Product,yes,product,'))
  assert.ok(csv.includes('pop,data,string,,Pairing code,yes,generated,hex8'))
  assert.ok(csv.includes('tag,data,string,,Pairing tag,yes,generated,hex4'))
})

test('the catalog declares the phone interface the platform derives from', async (t) => {
  const { paths } = setup(t)
  const blocks = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
  const light = blocks.get('device_types/color_light').interface.rainmaker
  assert.equal(light.device, '{{cfg.label}}')
  assert.deepEqual(light.params.map((p) => p.param), ['Power', 'Brightness', 'Hue', 'Saturation'])
  const press = blocks.get('behaviors/button_last_press').interface.rainmaker
  assert.equal(press.events[0].on_param, 'last_press')
  const fw = blocks.get('frameworks/rainmaker')
  assert.ok(fw.defaults.includes('behaviors/zc_identity'))
  assert.equal(fw.interface.rainmaker.services[0].name, 'Time')
})

test('a generated device-data key is refused when it is not a plain required string', async (t) => {
  const { paths } = setup(t)
  const bad = { id: 'x', kind: 'behavior', description: 'x', device_data: { namespace: 'zc_x', keys: [{ key: 'code', encoding: 'u32', source: 'generated', generate: 'hex8' }] } }
  const problems = eng.checkDeviceDataDecl(bad)
  assert.ok(problems.some((p) => /generated key must be data\/string/.test(p)), problems.join('\n'))
  const stray = { id: 'y', kind: 'behavior', description: 'y', device_data: { namespace: 'zc_y', keys: [{ key: 'code', encoding: 'string', generate: 'hex8' }] } }
  assert.ok(eng.checkDeviceDataDecl(stray).some((p) => /only for a generated key/.test(p)))
})

test('a product device-data key is a required string with no default, the host fills it', async (t) => {
  const { paths } = setup(t)
  const ok = { id: 'p', kind: 'behavior', description: 'p', device_data: { namespace: 'zc_p', keys: [{ key: 'product', encoding: 'string', source: 'product' }] } }
  assert.deepEqual(eng.checkDeviceDataDecl(ok), [])
  const bad = { id: 'q', kind: 'behavior', description: 'q', device_data: { namespace: 'zc_q', keys: [{ key: 'product', encoding: 'u32', source: 'product', default: 3 }] } }
  const problems = eng.checkDeviceDataDecl(bad)
  assert.ok(problems.some((p) => /product key must be data\/string/.test(p)), problems.join('\n'))
  assert.ok(problems.some((p) => /product key has no default/.test(p)), problems.join('\n'))
  const unknown = { id: 'r', kind: 'behavior', description: 'r', device_data: { namespace: 'zc_r', keys: [{ key: 'k', encoding: 'string', source: 'robot' }] } }
  assert.ok(eng.checkDeviceDataDecl(unknown).some((p) => /source must be user, generated or product/.test(p)))
})

test('the firmware advertises the HOST\'s product id when the host names one', async (t) => {
  // A product built from a catalog composition would otherwise advertise the
  // catalog's id (rainmaker-night-light), and the phone refuses it as another project.
  const { paths } = setup(t)
  const outDir = join(paths.templatesDir, '..', 'out-id')
  const result = await eng.generate(paths, { product: NIGHT_LIGHT, board: null, outDir, chip: 'esp32c6', productId: 'night-light-mwz3k9ab' })
  assert.equal(result.productId, 'night-light-mwz3k9ab')
  assert.ok(readFileSync(join(outDir, 'components/app_config/include/app_config.h'), 'utf8').includes('#define APP_PRODUCT_ID          "night-light-mwz3k9ab"'))
})

test('the tag is advertised only beside a pairing code the board uses', async (t) => {
  // A phone that reads a tag sends the code recorded for it; on a board running
  // the random code every such try is a mismatch towards provisioning stopping.
  const { gen } = setup(t)
  const { read } = await gen(NIGHT_LIGHT)
  const cpp = read('components/app_rainmaker/app_rainmaker.cpp')
  // Read from fctry: a malformed code is dropped, and a tag without a usable code goes with it.
  assert.ok(cpp.includes('!zc_identity_is_hex(s_zc_identity_pop, 8)'))
  assert.ok(cpp.includes("if (s_zc_identity_tag[0] && (!s_zc_identity_pop[0] || !zc_identity_is_hex(s_zc_identity_tag, 4))) {"))
  // The code refused by the network helper drops the tag too, before provisioning
  // starts and adds the zc section.
  const failed = cpp.indexOf('could not set the pairing code')
  assert.ok(failed > 0)
  const cleared = cpp.indexOf("s_zc_identity_tag[0] = '\\0';", failed)
  assert.ok(cleared > failed && cleared < cpp.indexOf('app_network_start(zc_pop_type)'))
  // The section counts the tag only when it is still there.
  assert.ok(cpp.includes('size_t zc_n = s_zc_identity_tag[0] ? 3 : 2;'))
})

test('a product id that is not plain cannot break the config header', async (t) => {
  // The fallback is the composition's id:, which can be edited by hand.
  const { paths } = setup(t)
  const outDir = join(paths.templatesDir, '..', 'out-quoted')
  await eng.generate(paths, { product: { ...NIGHT_LIGHT, id: 'lamp "x"\\y\n1' }, board: null, outDir, chip: 'esp32c6' })
  const header = readFileSync(join(outDir, 'components/app_config/include/app_config.h'), 'utf8')
  assert.ok(header.includes('#define APP_PRODUCT_ID          "lamp \\"x\\"\\\\y\\x0a""1"'), header)
})

test('a catalog id keeps its framework: night-light is the Matter light, the pilot is rainmaker-night-light', async (t) => {
  // Products are applied by id, so an id that changes framework hands RainMaker
  // firmware to whoever applied it for a Matter light.
  const { paths, gen } = setup(t)
  const light = await eng.loadProduct(paths, 'night-light')
  assert.deepEqual(light.frameworks, ['matter'])
  assert.equal(await eng.loadBoardFile(paths, 'night-light'), null)
  const matter = await gen(light)
  assert.ok(matter.read('main/idf_component.yml').includes('espressif/esp_matter'))
  assert.throws(() => matter.read('components/app_rainmaker/app_rainmaker.cpp'))

  const pilot = await eng.loadProduct(paths, 'rainmaker-night-light')
  assert.deepEqual(pilot.frameworks, ['rainmaker'])
  assert.equal((await eng.loadBoardFile(paths, 'rainmaker-night-light')).chip, 'esp32c6')

  // The family rule the two ids follow: a RainMaker product says so in its id.
  for (const id of readdirSync(join(ROOT, 'product_configurations'))) {
    const product = await eng.loadProduct(paths, id)
    const fws = product.frameworks ?? []
    if (id.startsWith('rainmaker-')) assert.ok(fws.includes('rainmaker'), `${id}: frameworks [${fws}]`)
    else assert.notDeepEqual(fws, ['rainmaker'], `${id} is a RainMaker product without the rainmaker- prefix`)
  }
})
