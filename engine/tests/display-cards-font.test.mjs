// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// Cards mode: text at any size from the bundled Outfit TTF (TinyTTF), so a
// big readout is a font and not a scaled label. The functions are in every
// generated app_display.cpp; the fonts ride in flash through EMBED_FILES on
// both CMakeLists (the engine's, for a product with device types, and the
// block's, for a framework-only product).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

async function generate(product, chip) {
  const tpl = join(mkdtempSync(join(tmpdir(), 'zc-gen-')), 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const outDir = join(mkdtempSync(join(tmpdir(), 'zc-out-')), 'p')
  await eng.generate({ templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }, { product, board: null, outDir, chip })
  return { outDir, cleanup: () => { rmSync(dirname(tpl), { recursive: true, force: true }); rmSync(dirname(outDir), { recursive: true, force: true }) } }
}

const panel = { block: 'drivers/display_st7789_spi', prefix: 'LCD', cfg: { sclk_gpio: 12, mosi_gpio: 11, dc_gpio: 9, cs_gpio: 10, hres: 240, vres: 240 } }

test('cards mode: app_display_font() makes an Outfit font at any size, and the TTFs are embedded', async () => {
  const product = { id: 'p', name: 'p', frameworks: ['display'], instances: [panel,
    { block: 'device_types/light', prefix: 'LAMP', cfg: { label: 'Lamp', power_param: 'APP_DRIVER_PARAM_POWER' } }] }
  const { outDir, cleanup } = await generate(product, 'esp32c3')
  try {
    const cpp = readFileSync(join(outDir, 'components/app_display/app_display.cpp'), 'utf8')
    assert.match(cpp, /extern "C" const lv_font_t \*app_display_font\(int px\)/)
    assert.match(cpp, /extern "C" const lv_font_t \*app_display_font_light\(int px\)/)
    assert.match(cpp, /lv_tiny_ttf_create_data\(data, len, px\)/)
    assert.match(cpp, /asm\("_binary_Outfit_Regular_ttf_start"\)/)
    assert.match(cpp, /asm\("_binary_Outfit_Light_ttf_start"\)/)
    const cmake = readFileSync(join(outDir, 'components/app_display/CMakeLists.txt'), 'utf8')
    assert.match(cmake, /set\(ZC_OUTFIT_FONTS "fonts\/Outfit-Regular.ttf" "fonts\/Outfit-Light.ttf"\)/)
    assert.match(cmake, /EMBED_FILES \$\{ZC_OUTFIT_FONTS\}/)
    // Against a catalog older than the fonts (an engine pinned ahead of it),
    // the embed is skipped and the font functions fall back, instead of a
    // configure that fails on a missing file.
    assert.match(cmake, /if\(EXISTS "\$\{CMAKE_CURRENT_LIST_DIR\}\/fonts\/Outfit-Regular.ttf"/)
    assert.match(cmake, /target_compile_definitions\(\$\{COMPONENT_LIB\} PRIVATE ZC_OUTFIT_EMBEDDED=1\)/)
    assert.match(cpp, /#if ZC_OUTFIT_EMBEDDED/)
    assert.match(cpp, /#else[\s\S]*lv_font_get_default\(\)[\s\S]*app_display_font\(int px\) \{ return zc_font_fallback\(px\); \}[\s\S]*#endif/)
    for (const f of ['Outfit-Regular.ttf', 'Outfit-Light.ttf']) readFileSync(join(outDir, 'components/app_display/fonts', f))
    // The OFL text rides beside the component for the platform's notice generator
    // (it looks for LICENSE / NOTICE names; fonts/OFL-Outfit.txt is not one).
    assert.match(readFileSync(join(outDir, 'components/app_display/NOTICE'), 'utf8'), /SIL Open Font License, Version 1\.1/)
    const header = readFileSync(join(outDir, 'components/app_display/include/app_display.h'), 'utf8')
    assert.match(header, /const struct _lv_font_t \*app_display_font\(int px\);/)
    const defaults = readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf8')
    assert.match(defaults, /^CONFIG_LV_USE_TINY_TTF="?y"?$/m)
  } finally { cleanup() }
})

test('a framework-only display product compiles against the block CMakeLists, which embeds the same fonts', async () => {
  const product = { id: 'p', name: 'p', frameworks: ['display'], instances: [panel] }
  const { outDir, cleanup } = await generate(product, 'esp32c3')
  try {
    const cmake = readFileSync(join(outDir, 'components/app_display/CMakeLists.txt'), 'utf8')
    assert.match(cmake, /set\(ZC_OUTFIT_FONTS "fonts\/Outfit-Regular.ttf" "fonts\/Outfit-Light.ttf"\)/)
    assert.match(cmake, /ZC_OUTFIT_EMBEDDED=1/)
    const cpp = readFileSync(join(outDir, 'components/app_display/app_display.cpp'), 'utf8')
    assert.match(cpp, /app_display_font_light\(int px\)/)
  } finally { cleanup() }
})

// Icons: Material Symbols (Apache-2.0), outlined and filled, each style in its
// own source file so a style nothing calls is not linked; both CMakeLists
// compile and embed them, a cards tree keeps the two TTFs and their licence,
// and app_display.h reaches the APP_ICON_* names.
test('cards mode: app_display_icon_font() and its filled twin are compiled from their own sources and embed their fonts', async () => {
  for (const instances of [[panel], [panel, { block: 'device_types/light', prefix: 'LAMP', cfg: { label: 'Lamp', power_param: 'APP_DRIVER_PARAM_POWER' } }]]) {
    const { outDir, cleanup } = await generate({ id: 'p', name: 'p', frameworks: ['display'], instances }, 'esp32c3')
    try {
      const dir = join(outDir, 'components/app_display')
      const cmake = readFileSync(join(dir, 'CMakeLists.txt'), 'utf8')
      assert.match(cmake, /set\(ZC_ICON_SRCS "app_display_icons.cpp" "app_display_icons_filled.cpp"\)/)
      assert.match(cmake, /set\(ZC_ICON_FONTS "fonts\/MaterialSymbols-Outlined.ttf" "fonts\/MaterialSymbols-Filled.ttf"\)/)
      assert.match(cmake, /SRCS "app_display.cpp" \$\{ZC_ICON_SRCS\}/)
      assert.match(cmake, /EMBED_FILES \$\{ZC_OUTFIT_FONTS\} \$\{ZC_ICON_FONTS\}/)
      assert.match(readFileSync(join(dir, 'app_display_icons.cpp'), 'utf8'), /asm\("_binary_MaterialSymbols_Outlined_ttf_start"\)/)
      assert.match(readFileSync(join(dir, 'app_display_icons_filled.cpp'), 'utf8'), /asm\("_binary_MaterialSymbols_Filled_ttf_start"\)/)
      for (const f of ['MaterialSymbols-Outlined.ttf', 'MaterialSymbols-Filled.ttf', 'LICENSE-MaterialSymbols.txt']) readFileSync(join(dir, 'fonts', f))
      assert.throws(() => readFileSync(join(dir, 'fonts/MaterialSymbols.json')), 'the manifest is the catalog\'s, not the product\'s')
      assert.match(readFileSync(join(dir, 'NOTICE'), 'utf8'), /Material Symbols[\s\S]*Apache License\s+Version 2\.0/)
      const header = readFileSync(join(dir, 'include/app_display.h'), 'utf8')
      assert.match(header, /#include "app_display_icons.h"/)
      assert.match(header, /const struct _lv_font_t \*app_display_icon_font\(int px\);/)
      assert.match(header, /const struct _lv_font_t \*app_display_icon_font_filled\(int px\);/)
      assert.match(readFileSync(join(dir, 'include/app_display_icons.h'), 'utf8'), /^#define APP_ICON_CHESS_KNIGHT\s+"\\xEF\\x89\\x9E"/m)
    } finally { cleanup() }
  }
})
