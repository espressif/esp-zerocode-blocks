// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The display framework's scene mode (`ui: scene`): the tree it generates, what
// it refuses, and that a cards product is left as it was.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const { boardPanelSize } = await import(join(ROOT, 'engine/dist/frameworks/display.js'))
const { panelMaskNote, sceneReadme } = await import(join(ROOT, 'engine/dist/frameworks/display-scene.js'))

let work, tpl, boards
before(() => {
  work = mkdtempSync(join(tmpdir(), 'zc-scene-'))
  tpl = join(work, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  boards = join(work, 'boards')
  const board = (name, devices) => {
    const dir = join(boards, 'pack', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'board_info.yaml'), `board: ${name}\nchip: esp32s3\n`)
    writeFileSync(join(dir, 'sdkconfig.defaults.board'), 'CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y\n')
    writeFileSync(join(dir, 'board_devices.yaml'), devices)
  }
  board('round_board', [
    'devices:',
    '  - name: display_lcd',
    '    type: display_lcd',
    '    chip: co5300',
    '    config: { x_max: 466, y_max: 466 }',
    '  - name: lcd_touch',
    '    type: lcd_touch',
    '    chip: cst9217',
    '',
  ].join('\n'))
  board('dsi_board', [
    'devices:',
    '  - name: display_lcd',
    '    type: display_lcd',
    '    chip: ek79007',
    '    config: { dpi_config: { video_timing: { h_size: 1024, v_size: 600 } } }',
    '',
  ].join('\n'))
  board('sizeless_board', [
    'devices:',
    '  - name: display_lcd',
    '    type: display_lcd',
    '    chip: st7789',
    '',
  ].join('\n'))
})
after(() => rmSync(work, { recursive: true, force: true }))

const ST7789 = { block: 'drivers/display_st7789_spi', prefix: 'LCD', cfg: { sclk_gpio: 12, mosi_gpio: 11, dc_gpio: 9, cs_gpio: 10, hres: 135, vres: 240 } }
const TOUCH = { block: 'drivers/display_touch_ft5x06', prefix: 'TP', cfg: { sda_gpio: 6, scl_gpio: 7 } }
const LIGHT = { block: 'device_types/light', prefix: 'LIGHT', cfg: {} }
const UPTIME = { block: 'behaviors/uptime_log', prefix: 'UP', cfg: {} }

const boardFile = (name) => ({ schema: 'zc-board/1', selected: name, chip: 'esp32s3', bmgr: { board: name, resolved_from: 'exact' } })

async function gen(t, over = {}, { board = null, chip = 'esp32s3' } = {}) {
  const outDir = join(mkdtempSync(join(work, 'out-')), 'p')
  const product = { id: 'p', name: 'p', frameworks: ['display'], instances: [ST7789], ...over }
  await eng.generate({ templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware'), boardsDir: boards }, { product, board, outDir, chip })
  return outDir
}
const read = (dir, p) => readFileSync(join(dir, p), 'utf8')

test('a cards product gets LVGL and none of the scene files', async (t) => {
  const out = await gen(t)
  assert.match(read(out, 'components/app_display/app_display.cpp'), /lvgl_port_/)
  assert.ok(!existsSync(join(out, 'scenes')), 'no scenes/ in a cards tree')
  assert.deepEqual(readdirSync(join(out, 'components/app_display/fonts')).sort(),
    ['LICENSE-MaterialSymbols.txt', 'MaterialSymbols-Filled.ttf', 'MaterialSymbols-Outlined.ttf',
      'OFL-Outfit.txt', 'Outfit-Light.ttf', 'Outfit-Regular.ttf'],
    'a cards tree keeps the two weights app_display_font() embeds, the two icon styles, and their licences')
  assert.match(read(out, 'main/idf_component.yml'), /lvgl\/lvgl/)
  assert.doesNotMatch(read(out, 'main/idf_component.yml'), /esp-gsp/)
})

test('a scene product gets ESP-GSP, a seed scene at the panel\'s size, and the typefaces', async (t) => {
  const out = await gen(t, { ui: 'scene' })
  const cpp = read(out, 'components/app_display/app_display.cpp')
  assert.match(cpp, /esp_gsp_esp_lcd_start\(/)
  assert.doesNotMatch(cpp, /lvgl/)
  assert.match(cpp, /esp_lcd_new_panel_st7789\(/, 'the panel block binds through present_node_init')
  assert.doesNotMatch(cpp, /render_alignment/, 'an ST7789 has no refresh grid')
  const scene = JSON.parse(read(out, 'scenes/main.json'))
  assert.deepEqual([scene.w, scene.h], [135, 240])
  assert.ok(existsSync(join(out, 'scenes/README.md')))
  assert.ok(existsSync(join(out, 'components/app_display/fonts/Outfit-Regular.ttf')))
  assert.ok(existsSync(join(out, 'components/app_display/fonts/OFL-Outfit.txt')), 'the licence travels with the fonts')
  assert.match(read(out, 'components/app_display/CMakeLists.txt'), /gsp_add_bundle/)
  const manifest = read(out, 'main/idf_component.yml')
  assert.match(manifest, /espressif\/esp-gsp/)
  assert.doesNotMatch(manifest, /lvgl/)
  assert.doesNotMatch(read(out, 'sdkconfig.defaults'), /CONFIG_LV_/)
})

test('a touch block listed before the panel does not set the scene\'s size', async (t) => {
  const out = await gen(t, { ui: 'scene', instances: [TOUCH, ST7789] })
  const scene = JSON.parse(read(out, 'scenes/main.json'))
  assert.deepEqual([scene.w, scene.h], [135, 240])
})

test('a board\'s own screen binds the scene, at its size, on its refresh grid', async (t) => {
  const out = await gen(t, { ui: 'scene', instances: [UPTIME] }, { board: boardFile('round_board') })
  const cpp = read(out, 'components/app_display/app_display.cpp')
  assert.match(cpp, /esp_board_manager_get_device_handle\("display_lcd"/)
  assert.match(cpp, /s_touch = \(\(dev_lcd_touch_handles_t \*\)board_touch\)->touch_handle/)
  assert.match(cpp, /render_alignment\.x_pixels = 4/, 'a CO5300 refreshes on a 4-pixel grid')
  const scene = JSON.parse(read(out, 'scenes/main.json'))
  assert.deepEqual([scene.w, scene.h], [466, 466])
})

test('a panel block steps aside for the board\'s screen in scene mode too', async (t) => {
  const out = await gen(t, { ui: 'scene', instances: [{ block: 'drivers/display_co5300_qspi', prefix: 'LCD', cfg: { sclk_gpio: 1, cs_gpio: 2, d0_gpio: 3, d1_gpio: 4, d2_gpio: 5, d3_gpio: 6 } }] }, { board: boardFile('round_board') })
  const cpp = read(out, 'components/app_display/app_display.cpp')
  assert.match(cpp, /esp_board_manager_get_device_handle\("display_lcd"/)
  assert.doesNotMatch(cpp, /esp_lcd_new_panel_co5300|spi_bus_initialize/)
})

test('a board screen sized by its panel timing gives the scene that size', async (t) => {
  const out = await gen(t, { ui: 'scene', instances: [UPTIME] }, { board: boardFile('dsi_board') })
  const scene = JSON.parse(read(out, 'scenes/main.json'))
  assert.deepEqual([scene.w, scene.h], [1024, 600])
})

test('boardPanelSize reads x_max/y_max, DSI timing and RGB timing, else nothing', () => {
  assert.deepEqual(boardPanelSize({ x_max: 320, y_max: 240 }), { w: 320, h: 240 })
  assert.deepEqual(boardPanelSize({ dpi_config: { video_timing: { h_size: 1024, v_size: 600 } } }), { w: 1024, h: 600 })
  assert.deepEqual(boardPanelSize({ rgb_panel_config: { timings: { h_res: 800, v_res: 480 } } }), { w: 800, h: 480 })
  assert.equal(boardPanelSize({}), null)
  assert.equal(boardPanelSize({ x_max: 320 }), null)
})

test('scene mode refuses what it cannot draw', async (t) => {
  await assert.rejects(gen(t, { ui: 'scene', instances: [UPTIME] }, { board: boardFile('sizeless_board') }), /cannot read the size of the board's screen/)
  await assert.rejects(gen(t, { ui: 'scene', instances: [ST7789, LIGHT] }), /cannot compose device types/)
  await assert.rejects(gen(t, { ui: 'scene' }, { chip: 'esp32h2' }), /not available on esp32h2/)
})

test('the validator knows ui: and says what is wrong with it', () => {
  const card = { id: 'device_types/on_off_light', kind: 'device_type', slots: { display_widget_create: '{ }' } }
  const blocks = new Map([[card.id, card]])
  const p = (over) => ({ id: 'p', frameworks: ['display'], instances: [], ...over })
  assert.deepEqual(eng.unknownProductKeys(p({ ui: 'scene' })), [])
  assert.deepEqual(eng.uiProblems(p({}), blocks), [])
  assert.deepEqual(eng.uiProblems(p({ ui: 'cards' }), blocks), [])
  assert.deepEqual(eng.uiProblems(p({ ui: 'scene' }), blocks), [])
  assert.match(eng.uiProblems(p({ ui: 'scenes' }), blocks)[0], /not a display mode/)
  assert.match(eng.uiProblems(p({ ui: 'scene', frameworks: ['mqtt'] }), blocks)[0], /needs the display framework/)
  assert.match(eng.uiProblems(p({ ui: 'scene', instances: [{ block: card.id }] }), blocks)[0], /draw a card \(device_types\/on_off_light\)/)
})

test('the scene README says what the panel hides: a rounded square, a circle, or nothing', () => {
  assert.match(panelMaskNote('co5300', 480), /ESP-Mosaico.*60 px radius/)
  assert.match(panelMaskNote('CO5300', 466), /is a circle/)
  assert.match(panelMaskNote('gc9a01', 240), /240 px circle/)
  assert.equal(panelMaskNote('st7789', 240), '')
  assert.equal(panelMaskNote(undefined, 480), '')
  assert.match(sceneReadme(480, 480, 'co5300'), /rounded-corner panel's corners\. This CO5300 panel is the ESP-Mosaico's/)
  assert.doesNotMatch(sceneReadme(240, 320, 'st7789'), /This \w+ panel is/)
})

const CO5300 = { block: 'drivers/display_co5300_qspi', prefix: 'PANEL', cfg: { sclk_gpio: 42, d0_gpio: 36, d1_gpio: 51, d2_gpio: 35, d3_gpio: 9, cs_gpio: 50, rst_gpio: 44, power_gpio: 60, power_active_level: 0 } }

test('a CO5300 block drives the panel supply switch before the bus, on the cards path and in a scene', async (t) => {
  for (const over of [{}, { ui: 'scene' }]) {
    const out = await gen(t, { instances: [CO5300], ...over }, { chip: 'esp32s31' })
    const cpp = read(out, 'components/app_display/app_display.cpp')
    assert.match(read(out, 'components/app_config/include/app_config.h'), /#define PANEL_LCD_POWER\s+60\n#define PANEL_LCD_POWER_ON\s+0/)
    assert.match(cpp, /gpio_set_level\(\(gpio_num_t\)PANEL_LCD_POWER, PANEL_LCD_POWER_ON\);/)
    assert.ok(cpp.indexOf('PANEL_LCD_POWER_ON') < cpp.indexOf('spi_bus_initialize'), 'powered before the bus comes up')
    assert.match(cpp, /#include <freertos\/task\.h>/)
  }
})

test('a CO5300 block on the cards path takes its draw buffers from PSRAM where the chip can DMA from it', async (t) => {
  const cpp = read(await gen(t, { instances: [CO5300] }, { chip: 'esp32s31' }), 'components/app_display/app_display.cpp')
  assert.match(cpp, /#if CONFIG_SPIRAM && SOC_PSRAM_DMA_CAPABLE\n[\s\S]*?panel_disp_cfg\.flags\.buff_spiram = 1;\n\s*#else\n\s+panel_disp_cfg\.flags\.buff_dma = 1;\n\s*#endif/)
  assert.match(cpp, /#include <soc\/soc_caps\.h>/)
})
