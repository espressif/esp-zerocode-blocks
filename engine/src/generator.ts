// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Block-composition firmware generator.
 *
 * Takes a Product (loaded from product.yml or parsed inline), composes its
 * code_block instances, and writes a buildable ESP-IDF firmware tree to
 * `outDir`. This is the core of `scripts/generate-template.ts` factored out
 * so the agent's `apply_template` tool can call it directly.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  type Block,
  type BoardFile,
  type DeviceDataKey,
  type Product,
  type RenderedInstance,
  type ValueType,
  bmgrBoardOf,
  boardTakesOver,
  incompatibleFrameworkPairs,
  incompatibleFrameworksMessage,
  missingFrameworksMessage,
  unmetFrameworks,
} from './types.js'
import { blockDir, loadBlock, loadBoardFile, loadCatalogServiceDoc, loadProductLogic, loadProductScenes, type CatalogPaths } from './loader.js'
import { boardProvidesBus, boardsRoot, deviceRequirementMisses, enumByMisses, findBoardDir, networkIssues } from './validator.js'
import { CHIP_MODULES, normalizeChipTarget, targetMatches } from './hardware.js'
import { defaultBlockIds, loadBaseDefaults, productKeyLookup } from './defaults.js'
import { childOf } from './ids.js'
import { readProduct } from './product.js'
import { needsInternet, requiredClosure, withDefaultsAndRequired } from './requires.js'
import { DEVICE_DATA_FILE, type DeviceDataRow, collectDeviceData, deviceDataCsv, deviceDataFor } from './device-data.js'
import { productServiceProblems, readServiceDocuments, resolveOwnServices, serviceHosts, serviceSources, withServices } from './service.js'
import {
  collectParamIds,
  collectSlot,
  detectCatalogFeatures,
  indentText,
  isFramework,
  unwrapInitBody,
  VALUE_TYPE_TO_UNION_MEMBER,
} from './generator-common.js'
import { FRAMEWORK_GLUE } from './frameworks/index.js'
import type { FrameworkContext } from './frameworks/glue.js'
import { genAppMatterCpp } from './frameworks/matter.js'
import { genAppWebuiCpp } from './frameworks/webui.js'
import { genAppMqttCpp } from './frameworks/mqtt.js'
import { genAppAgentsCpp } from './frameworks/agents.js'
import { genAppAudioCpp } from './frameworks/audio.js'
import { ESP_GSP_VERSION } from './frameworks/display-scene.js'
import { minTableFlashMb, neededPartitions, normalizePartitionTableName, partitionTableProblem, tableFlashMb, VOICE_BIG_TRANSPORTS, voiceTable16 } from './partitions.js'
import { applyFrameworkRules } from './framework-rules.js'
import { checkFrameRoutes, type ResolvedRoute, type RouteEnd } from './frame-routes.js'

// Kept on this module's public surface: the platform and the tests import them from here.
export { normalizePartitionTableName } from './partitions.js'
export { type CatalogFeatures, CURRENT_CATALOG, detectCatalogFeatures, wifiOwner } from './generator-common.js'
export { genAppAgentsCpp, genAppAudioCpp, genAppMatterCpp, genAppMqttCpp, genAppWebuiCpp }

const VALUE_TYPE_TO_C_COMMENT: Record<ValueType, string> = {
  bool: 'bool: on/off',
  u8: 'uint8_t',
  i16: 'int16_t',
  u16: 'uint16_t',
  u32: 'uint32_t',
}

const COPY_EXCLUDE = new Set([
  'build',
  'managed_components',
  'templates',
  '_generated',
  'sdkconfig',
  'sdkconfig.old',
  'dependencies.lock',
  'node_modules',
  'services',
  'defaults.yml',
  'deprecated_components.yml',
])

export interface GeneratorPaths extends CatalogPaths {
  /** Absolute path to firmware/base_firmware/. */
  baseFirmwareDir: string
  /** Root holding the esp-board-manager board packs
   *  (`<boardsDir>/<pack>/<board>/board_info.yaml`). Optional: a host that
   *  cannot reach a pack still generates, it just skips the board's
   *  memory-fact gates. Falls back to `ZC_BOARDS_DIR`. */
  boardsDir?: string
}

export interface GenerateInput {
  product: Product
  outDir: string
  /** The ZeroCode product id the firmware advertises as its identity
   *  (APP_PRODUCT_ID — behaviors/zc_identity; the contract is esp-zerocode-ai
   *  docs/contracts/device-app-contract.md). The host passes its own id: the
   *  composition's `id:` is the catalog product it was copied from, which is
   *  not the product the phone knows. Omitted, the composition's id. */
  productId?: string
  /** The hardware this INSTANCE runs on — a parsed board.yaml, or null for
   *  none. A separate input because the board is not a property of the catalog
   *  entry: the same product is a bare module for one person and a devkit for
   *  the next (see BoardFile).
   *
   *  OMITTED (undefined) means "look for a sample board file beside the
   *  product.yml in the catalog" — the two board sample products, and nothing
   *  else. `null` says there is no board and suppresses the lookup. A host
   *  that owns the user's board file passes it explicitly and never depends on
   *  the lookup. */
  board?: BoardFile | null
  /** The chip this tree is generated FOR. Required: the tree is single-chip —
   *  only this chip's sdkconfig block is merged into sdkconfig.defaults. Must be
   *  a CHIP_MODULES target; when a board is given, must agree with its `chip`. */
  chip: string
  /** The product's own device data keys, beside the ones its blocks declare —
   *  the platform passes those its spec declares. Written to device_data.csv
   *  under PRODUCT_DEVICE_DATA_NAMESPACE. */
  deviceData?: DeviceDataKey[]
  /** The product's own service documents (zc-service/1), beside the
   *  catalog's: a `services:` id or `services/<id>` instance the catalog
   *  does not have is looked up here. Validated as the catalog's are, with
   *  their device data in `zcp_<id>`. */
  services?: unknown
  /** True only when `product` IS the catalog product of its id, generated as
   *  the catalog's sample (scripts/generate.mjs, CI): the product code beside
   *  its product.yml (app_logic/) is written into the tree. A host never
   *  sets it — a product copied from a sample keeps the sample's id. */
  catalogSample?: boolean
}

export interface GenerateResult {
  productId: string
  outDir: string
  blocks: string[]
  /** The device data written to `device_data.csv` — the blocks' keys, then
   *  the product's own; empty when there are none and no file was written. */
  deviceData: DeviceDataRow[]
  /** Non-fatal, and meant to be read: an instance a `bmgr.requires` guard kept
   *  out of the board manager (it generated with its own init instead).
   *  Present only when there is one — whoever composed the product reads
   *  this result, and an empty list on every product is noise. */
  warnings?: string[]
  /** What composed blocks already DO when a param changes — each declared
   *  `reacts:` sentence with the params its slot dispatches on. Present only
   *  when there is one. */
  reactions?: Reaction[]
  /** The hosts the product's services reach (each service's base_url), in
   *  composition order. Present only when there is one. */
  hosts?: string[]
}

export interface Reaction {
  block: string
  prefix: string
  /** The slot family: a framework id (`ble_hid`), `driver`, … */
  on: string
  /** The params the slot's `case` labels dispatch on, as rendered. */
  params: string[]
  does: string
}

/** The `reacts:` key a dispatch slot belongs to: `ble_hid_driver_cb_cases` →
 *  `ble_hid`, `driver_apply_cases` → `driver`, `zigbee_action_cases` →
 *  `zigbee_action`. Null for a slot that is not a dispatch. */
export function reactsKeyOf(slot: string): string | null {
  if (slot === 'driver_apply_cases') return 'driver'
  const m = /^(.+?)(?:_driver_cb)?_cases$/.exec(slot)
  return m ? m[1]! : null
}

/** The declared reactions of the rendered instances, for the slot families
 *  this product actually consumes (`driver`, or a framework it selected). */
export function collectReactions(rendered: RenderedInstance[], frameworks: readonly string[]): Reaction[] {
  const out: Reaction[] = []
  for (const r of rendered) {
    const reacts = r.block.reacts
    if (!reacts) continue
    for (const [slot, text] of Object.entries(r.slots)) {
      const key = reactsKeyOf(slot)
      if (!key || !reacts[key] || !text.trim()) continue
      if (key !== 'driver' && !frameworks.some((f) => key === f || key.startsWith(`${f}_`))) continue
      // A slot dispatches with `case APP_DRIVER_PARAM_X:` or `param_id == APP_DRIVER_PARAM_X`.
      const params = [...new Set([...text.matchAll(/\bcase\s+(APP_DRIVER_PARAM_\w+)\s*:|\bparam_id\s*==\s*(APP_DRIVER_PARAM_\w+)/g)].map((m) => (m[1] ?? m[2])!))]
      const ctx = { cfg: r.cfg, prefix: r.prefix, prefix_lc: r.prefix.toLowerCase() }
      // Soft: an optional param the product left unset reads as its key name
      // ("volume_param, when set") rather than failing the whole generate.
      const does = reacts[key]!.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
        const v = lookupSoft(expr, ctx)
        return v === undefined || v === null || v === '' ? expr.trim().replace(/^cfg\./, '') : String(v)
      }).trim()
      out.push({ block: r.block.id, prefix: r.prefix, on: key, params, does })
    }
  }
  return out
}

/** Public entry point: compose `product`'s blocks and write a firmware tree
 *  to `outDir`. Overwrites whatever is at `outDir`. */
export async function generate(catalogPaths: GeneratorPaths, input: GenerateInput): Promise<GenerateResult> {
  const { outDir } = input
  const read = readProduct(input.product, input.board)
  if (!read.product) throw new Error(`the product cannot be read: ${read.problems.join('; ')}`)
  const documents = readServiceDocuments(input.services)
  const catalogIds = new Set<string>()
  for (const { id } of documents.docs) if ((await loadCatalogServiceDoc(catalogPaths, id)) !== null) catalogIds.add(id)
  const ownServices = resolveOwnServices(documents, id => catalogIds.has(id))
  if (ownServices.problems.length > 0) {
    throw new Error(`the product's own services are not valid:\n  - ${ownServices.problems.join('\n  - ')}`)
  }
  const paths: GeneratorPaths = ownServices.byId.size ? { ...catalogPaths, services: ownServices.byId } : catalogPaths
  // The tree is single-chip: only this chip's sdkconfig block is merged into
  // sdkconfig.defaults (see below). Resolve + validate it up front. A board,
  // when given, is the user's hardware pick and must name the same chip.
  // normalizeChipTarget is fuzzy by design (it tolerates agent-emitted strings
  // like "esp32c3 4mb"), so it would quietly fold junk like "esp32xx" down to
  // "esp32". Here the chip is a required, canonical input, so reject anything
  // that isn't a target verbatim (case- and dash-insensitive) — an unknown chip
  // must fail loudly, not silently generate for the wrong one.
  if (typeof input.chip !== 'string' || !input.chip) {
    throw new Error(`generate() needs a chip — expected one of [${Object.keys(CHIP_MODULES).join(', ')}]`)
  }
  const chip = normalizeChipTarget(input.chip)
  const chipStripped = input.chip.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!(chip in CHIP_MODULES) || chipStripped !== chip) {
    throw new Error(
      `unknown chip '${input.chip}' — expected one of [${Object.keys(CHIP_MODULES).join(', ')}]`,
    )
  }
  // A table named by its path (`partition-tables/2mb`, `.../2mb/partitions.csv`)
  // means the bundled table of that name: the path is what a product's author
  // sees in the tree, and resolving it a second time under partition-tables/
  // made every such product fail on a table that exists.
  const withSvc = withServices(read.product)
  const asGiven = withSvc.partition_table
    ? { ...withSvc, partition_table: normalizePartitionTableName(withSvc.partition_table) }
    : { ...withSvc }
  // What the frameworks say about each other (init order, pairing sdkconfig,
  // their partition table), then the defaults — see framework-rules.ts.
  const frameworkBlocks = await loadFrameworkBlocks(paths, asGiven.frameworks ?? [])
  const partitionTables = await loadPartitionTables(paths)
  const ruled = applyFrameworkRules(asGiven, frameworkBlocks, partitionTables)
  const baseDefaults = await loadBaseDefaults(paths.baseFirmwareDir)
  const instanceBlocks = await requiredClosure(
    [...(ruled.instances ?? []).map(i => i.block), ...defaultBlockIds(ruled, frameworkBlocks, baseDefaults)],
    id => loadBlock(paths, id).catch(() => undefined),
  )
  const composed = withDefaultsAndRequired(ruled, frameworkBlocks, baseDefaults, instanceBlocks, chip)
  if (composed.problems.length > 0) {
    throw new Error(`product '${ruled.id}': ${composed.problems.join('; ')}`)
  }
  const product = composed.product
  const serviceProblems = productServiceProblems(product, instanceBlocks)
  if (serviceProblems.length > 0) throw new Error(`product '${product.id}': ${serviceProblems.join('; ')}`)

  // The board the user picked, and the bmgr board definition it resolves to.
  // `bmgrBoard` — not the board file — is what every step below keys off: a
  // board file whose `bmgr.board` is null (no definition for that hardware
  // yet) generates the chip-agnostic tree, unchanged.
  const board = input.board === undefined ? await loadBoardFile(paths, product.id) : input.board
  // A scene sample's own screens (scenes/*.json beside product.yml); a host
  // product never has them (its scenes are written into the tree directly).
  const productScenes = product.ui === 'scene' ? await loadProductScenes(paths, product.id) : []
  const bmgrBoard = bmgrBoardOf(board)

  if (board && normalizeChipTarget(board.chip) !== chip) {
    throw new Error(
      `chip mismatch: generate() was asked for '${chip}' but board.yaml selects '${board.chip}'`,
    )
  }

  // What the board's own definition says — its memory keys and the devices it
  // carries. Read HERE, before anything renders, because both of those are
  // inputs to rendering now: the memory keys decide which product sdkconfig
  // lines survive, and the device list decides whether a block whose hardware
  // the board already has keeps its own init (see BmgrMapping.provided_by).
  // Null = no reachable pack, and every gate below then behaves as it did.
  // Framework pairs that boot into an abort or a dead radio (the framework
  // blocks' incompatible_frameworks) — refused before anything is written.
  const pairBlock = (f: string) => frameworkBlocks.get(f)
  const conflicts = incompatibleFrameworkPairs(product.frameworks ?? [], pairBlock)
  if (conflicts.length > 0) {
    throw new Error(`product '${product.id}': ${conflicts.map(c => incompatibleFrameworksMessage(c, pairBlock)).join(' ')}`)
  }

  const boardFacts = bmgrBoard ? await loadBoardFacts(paths, bmgrBoard) : null

  const instanceRendered = await renderInstances(paths, product, bmgrBoard, boardFacts, chip)
  const frameworkRendered = await renderFrameworkBlocks(paths, product, chip)
  const rendered = [...instanceRendered, ...frameworkRendered]
  // provides_internet is a Wi-Fi station. On a chip with Thread and no Wi-Fi
  // (esp32h2) Matter runs over Thread and wifi_station compiles out, so
  // nothing reaches an internet service from this product.
  const chipFeatures = CHIP_MODULES[chip]?.features ?? []
  if (chipFeatures.includes('thread') && !chipFeatures.includes('wifi')) {
    const needers = [...new Set(rendered.filter(r => needsInternet(r.block, instanceBlocks)).map(r => r.block.id))]
    if (needers.length > 0) {
      throw new Error(`product '${product.id}': ${needers.join(', ')} needs internet over Wi-Fi, and ${chip} has no Wi-Fi (Matter on it runs over Thread) — pick a chip with Wi-Fi`)
    }
  }
  // No network, or a singleton twice: as the validator refuses them, for a
  // host that generates without it, over what applies on this chip.
  const applied = (product.instances ?? []).filter(i => targetMatches(instanceBlocks.get(i.block) ?? {}, chip))
  const offline = networkIssues(applied, instanceBlocks, frameworkBlocks)
  if (offline.length > 0) throw new Error(`product '${product.id}': ${offline.join('; ')}`)
  // A block's declared framework requirements, checked here as well as in the
  // validator because a host may generate without validating — and unchecked,
  // the first sign is CMake's "Failed to resolve component", or a camera
  // product with no camera. Over `rendered`, so a block skipped by `target:`
  // for this chip is not held to requirements it cannot act on.
  for (const r of rendered) {
    const missing = unmetFrameworks(r.block, product.frameworks)
    if (missing.length > 0) {
      throw new Error(`product '${product.id}': ${missingFrameworksMessage(r.block.id, missing)}`)
    }
  }
  // A board product carries one extra, synthetic contributor — see
  // boardRendered(). It is deliberately NOT spliced into `rendered`: it must
  // reach main's slots, main's PRIV_REQUIRES, the merged idf_component.yml and
  // — when the board carries a panel — app_display.cpp, and nothing else, so
  // that a product with no board definition and one with it differ only there.
  // A framework that derives its board settings from the board definition
  // (board_device_sdkconfig — no profile of its own for this board) reaches the
  // board's buses through the board manager: its components need the board
  // manager, and the devices it drives are skipped without their buses.
  const derivedExtras: RenderedInstance[] = []
  const sharing = new Set<string>()
  if (bmgrBoard && boardFacts) {
    for (const r of frameworkRendered) {
      if (!r.block.board_device_sdkconfig) continue
      const profile = path.join(paths.templatesDir, 'code_blocks', r.block.id, `sdkconfig.defaults.board.${bmgrBoard}`)
      if (await fileExists(profile)) continue
      sharing.add(r.block.id)
      let components: string[] = []
      try { components = await fs.readdir(path.join(paths.templatesDir, 'code_blocks', r.block.id, 'components')) } catch { /* none */ }
      if (components.length === 0) continue
      derivedExtras.push({
        block: { id: `_board_derived/${r.block.id}`, kind: 'framework', description: `${r.block.id} on ${bmgrBoard}`,
                 cmake_priv_requires: Object.fromEntries(components.map(c => [c, ['espressif__esp_board_manager']])) },
        prefix: 'BOARD', cfg: {}, slots: {},
      })
    }
  }
  // What the board manager leaves to the frameworks (boardDeviceSkips), decided
  // ONCE: the amend skips it, and everything generated from the board's devices
  // sees only what is left — a display init must never fetch a touch panel the
  // board manager was told not to bring up.
  const boardSkips = boardDeviceSkips(frameworkRendered, instanceRendered, boardFacts, sharing)
  const skipConflicts = boardSkipConflicts(product, instanceRendered, boardFacts, boardSkips.devices, sharing,
    frameworkRendered)
  if (skipConflicts.length) {
    throw new Error(`product '${product.id}' on board '${bmgrBoard}':\n  ${skipConflicts.join('\n  ')}`)
  }
  const liveFacts: BoardFacts | null = boardFacts && boardSkips.devices.length
    ? { ...boardFacts, devices: boardFacts.devices.filter(d => !boardSkips.devices.includes(d.name)) }
    : boardFacts
  // A param set to a value its sibling does not offer (enum_by — a capture mode
  // the sensor has not got) renders a Kconfig key nothing reads: the camera
  // comes up in another mode with no word. Refused, as the validator does.
  const enumMisses = instanceRendered.flatMap(r =>
    enumByMisses(r.block, r.cfg).map(m => `${r.block.id} (prefix=${r.prefix}): ${m}`))
  if (enumMisses.length) throw new Error(`product '${product.id}':\n  ${enumMisses.join('\n  ')}`)
  // Hardware the product wires for a framework (a camera on a custom board):
  // the frameworks configure themselves from it as from the board's own.
  const wired = wiredBoardDevices(instanceRendered, frameworkRendered)
  const wiredConflicts = wiredDeviceConflicts(wired, bmgrBoard, boardFacts?.devices ?? null)
  if (wiredConflicts.length) {
    throw new Error(`product '${product.id}':\n  ${wiredConflicts.join('\n  ')}`)
  }
  const deviceFacts: BoardFacts | null = boardFacts && wired.devices.length
    ? {
        ...boardFacts,
        devices: [...boardFacts.devices, ...wired.devices],
        peripherals: [...(boardFacts.peripherals ?? []), ...wired.peripherals],
      }
    : boardFacts
  const boardExtras: RenderedInstance[] = bmgrBoard ? [boardRendered(bmgrBoard, liveFacts), ...derivedExtras] : []
  // Frame routes: the validator's resolver again, because a host may generate
  // without validating — and an unresolved route builds and boots to a black
  // screen. Like the board, the pump is a synthetic contributor that reaches
  // only main (its init) and its own component.
  // A route's size limit can name a Kconfig key the product sets in a fragment.
  const fragmentBlocks = new Map<string, Block>()
  for (const frag of product.sdkconfig_fragments ?? []) {
    try { fragmentBlocks.set(`sdkconfig-fragments/${frag}`, await loadBlock(paths, `sdkconfig-fragments/${frag}`)) } catch { /* reported with the sdkconfig */ }
  }
  const frameCheck = checkFrameRoutes(
    product.frame_routes,
    rendered.filter(r => r.prefix).map(r => ({ prefix: r.prefix, block: r.block, cfg: r.cfg })),
    productKeyLookup(product, fragmentBlocks),
  )
  if (frameCheck.errors.length) {
    throw new Error(`product '${product.id}': ${frameCheck.errors.join('\n')}`)
  }
  const framesStart: RenderedInstance[] = frameCheck.routes.length ? [framesRendered(frameCheck.routes)] : []
  // Per-component Kconfig choice families the composed blocks declare.
  const families = choiceFamilies(rendered.map(r => r.block))
  const deviceData = collectDeviceData(rendered.map(r => ({ id: r.block.id, block: deviceDataFor(r.block, r.prefix) })), input.deviceData)
  if (deviceData.errors.length > 0) {
    throw new Error(`product '${product.id}' has invalid device data declarations:\n  - ${deviceData.errors.join('\n  - ')}`)
  }

  await fs.rm(outDir, { recursive: true, force: true })
  await copyTree(paths.baseFirmwareDir, outDir)
  const features = await detectCatalogFeatures(paths.baseFirmwareDir, paths.templatesDir)

  for (const r of frameworkRendered) {
    const blockComponentsDir = path.join(blockDir(paths, r.block.id), 'components')
    if (await fileExists(blockComponentsDir)) {
      await copyTree(blockComponentsDir, path.join(outDir, 'components'))
    }
  }
  // The display block's typefaces serve a scene. A cards product keeps only
  // what its CMakeLists embeds (two Outfit weights, the two icon styles) and
  // their licences; the rest would ride in every tree unread.
  if (product.ui !== 'scene') {
    const fontsDir = path.join(outDir, 'components/app_display/fonts')
    for (const name of await fs.readdir(fontsDir).catch(() => [] as string[])) {
      if (!CARDS_FONT_FILES.has(name)) await fs.rm(path.join(fontsDir, name), { recursive: true, force: true })
    }
  }

  for (const r of frameworkRendered) {
    const name = r.block.id.split('/').pop() as string
    for (const hook of FRAMEWORK_CMAKE_HOOKS) {
      const src = path.join(blockDir(paths, r.block.id), 'cmake', hook)
      if (await fileExists(src)) {
        await writeFileMk(path.join(outDir, 'cmake', 'frameworks', name, hook), await fs.readFile(src, 'utf8'))
      }
    }
  }

  await writeFileMk(
    path.join(outDir, 'components/app_driver/include/app_driver_types.h'),
    genAppDriverTypesH(rendered, read.product.params ?? {}),
  )
  await writeFileMk(
    path.join(outDir, 'components/app_config/include/app_config.h'),
    genAppConfigH(product, rendered, input.productId ?? product.id),
  )
  await writeFileMk(
    path.join(outDir, 'components/app_driver/app_driver.cpp'),
    genAppDriverCpp(rendered),
  )
  const hasDeviceTypes = rendered.some(r => r.block.kind === 'device_type')
  const glueCtx: FrameworkContext = {
    rendered, features, hasDeviceTypes, product, chip,
    productParams: read.product.params ?? {},
    boardExtras, bmgrBoard, boardFacts, productScenes,
  }
  for (const fw of FRAMEWORK_GLUE) {
    if (!rendered.some(r => isFramework(r, fw.id))) continue
    for (const f of fw.files(glueCtx)) await writeFileMk(path.join(outDir, f.path), f.content)
    for (const f of fw.unusedFiles?.(glueCtx) ?? []) await fs.rm(path.join(outDir, f), { force: true })
  }
  // The frame routes start last, from logic_start: after every block's and the
  // product's own init, so each source and sink is up when its pump begins.
  const appLogic = genAppLogic([...rendered, ...framesStart])
  await writeFileMk(
    path.join(outDir, 'components/app_logic/app_logic.cpp'),
    appLogic.orchestrator,
  )
  for (const part of appLogic.parts) {
    await writeFileMk(path.join(outDir, 'components/app_logic', part.name), part.content)
  }
  if (appLogic.buttonRegistryHeader) {
    await writeFileMk(
      path.join(outDir, 'components/app_logic/include/app_button_registry.h'),
      appLogic.buttonRegistryHeader,
    )
  }
  const blockSources = await copyBlockSources(paths, product, instanceBlocks, chip, outDir)
  // A sample's own product code (loader.ts, app_logic/). Only app_logic.cpp
  // may replace a generated file: the rest are the composition's.
  for (const f of input.catalogSample ? await loadProductLogic(paths, product.id) : []) {
    const dst = f.name.endsWith('.h') ? path.join(outDir, 'components/app_logic/include', f.name) : path.join(outDir, 'components/app_logic', f.name)
    if (f.name !== 'app_logic.cpp' && await fileExists(dst)) {
      throw new Error(`product '${product.id}': app_logic/${f.name} is a file the composition already writes — rename it`)
    }
    await writeFileMk(dst, f.content)
    if (!f.name.endsWith('.h') && f.name !== 'app_logic.cpp') blockSources.push(f.name)
  }
  // app_logic's CMakeLists globs every .c/.cpp in its directory, so the
  // per-behavior files, the blocks' own sources (and any file the product
  // adds) need no SRCS edit. An older base lists its sources instead (SRCS
  // "app_logic.cpp"): those files are added to that list, or they are never
  // compiled.
  // A base without one (minimal test fixtures) gets the same glob.
  const logicCmakePath = path.join(outDir, 'components/app_logic/CMakeLists.txt')
  if (await fileExists(logicCmakePath)) {
    const listed = /SRCS\s+"app_logic\.cpp"/
    const logicCmake = await fs.readFile(logicCmakePath, 'utf-8')
    if (listed.test(logicCmake)) {
      const srcs = ['app_logic.cpp', ...appLogic.parts.map(p => p.name), ...blockSources].map(s => `"${s}"`).join(' ')
      await writeFileMk(logicCmakePath, logicCmake.replace(listed, `SRCS ${srcs}`))
    }
  } else {
    await writeFileMk(logicCmakePath, `${componentSrcGlob('app_logic_srcs')}${PRODUCT_CMAKE_HOOK}idf_component_register(\n    SRCS \${app_logic_srcs}\n    INCLUDE_DIRS "include"\n    PRIV_REQUIRES app_driver app_config app_utils nvs_flash esp_timer espressif__button driver esp_driver_gpio esp_driver_ledc esp_driver_i2s esp_driver_spi esp_driver_pcnt esp_driver_rmt esp_driver_uart esp_driver_gptimer \${PRODUCT_PRIV_REQUIRES}\n)\n`)
  }

  const mainPath = path.join(outDir, 'main/app_main.cpp')
  let appMain = await fs.readFile(mainPath, 'utf-8')
  // The board's INCLUDE goes first in main_includes; its INIT is not in
  // main_init at all — it renders into {{board_init}}, which sits above
  // app_driver_init(). See boardRendered().
  const mainRendered = [...boardExtras, ...rendered]
  appMain = appMain.replace('{{main_includes}}', collectSlot(mainRendered, 'main_includes'))
  appMain = appMain.replace('{{main_init}}', collectSlot(mainRendered, 'main_init', 4))
  const boardInit = collectSlot(boardExtras, 'board_init', 4)
  appMain = spliceLine(appMain, 'board_init', boardInit === '' ? '' : `${boardInit}\n`)
  appMain = spliceLine(
    appMain,
    'board_note',
    bmgrBoard
      ? ` * 1b. Board manager  → brings up the '${bmgrBoard}' board's on-board\n` +
        ` *${' '.repeat(22)}hardware, BEFORE the drivers that may ask it for a handle`
      : '',
  )
  await fs.writeFile(mainPath, appMain)

  if (framesStart.length) {
    const app = genAppFrames(frameCheck.routes)
    await writeFileMk(path.join(outDir, 'components/app_frames/CMakeLists.txt'), app.cmake)
    await writeFileMk(path.join(outDir, 'components/app_frames/include/app_frames.h'), app.header)
    await writeFileMk(path.join(outDir, 'components/app_frames/app_frames.cpp'), app.source)
  }

  await applyCmakePrivRequires(outDir, [...rendered, ...boardExtras, ...framesStart])

  // Record the resolved bmgr board where the BUILD step can read it without
  // re-parsing anything. The build runs against the generated tree alone (the
  // platform hands an agent that tree and nothing else — neither product.yml
  // nor board.yaml is copied into it), so a one-line marker file in the output
  // is the only place both the generator and the build script can see. Kept
  // out of any CMake/README that a person or an agent might rewrite: a build
  // step that reads its board name out of prose is a build step that breaks on
  // an edit.
  if (bmgrBoard) {
    await fs.writeFile(path.join(outDir, '.zc-board'), `${bmgrBoard}\n`)
  }

  // The externally wired parts, as an amend on the board — see buildBoardAmend.
  // Written only when some instance actually declares a mapping; the build
  // step keys `-a` off the manifest's existence, so a board product with no
  // external parts runs the exact `idf.py bmgr` command it ran before.
  // A framework's `sdkconfig.over_board.<chip>` beside its block.yml: keys that
  // must beat the board definition's own sdkconfig.defaults.board on that chip
  // (a camera sensor mode a framework's encoder needs). The board's file is
  // bmgr's board_manager.defaults, which loads AFTER the tree's
  // sdkconfig.defaults, so these ride the amend instead: bmgr appends an amend's
  // sdkconfig.defaults.board after the board's. Board products only.
  // A key the product sets itself (extra_sdkconfig, a fragment, a derived
  // pairing key) is the product's: its over_board line is dropped, as a
  // sidecar's is, and so is one that picks another member of the same Kconfig
  // choice, so a product key always wins, a choice included.
  const productOwn = new Set([
    ...Object.keys(product.derived_sdkconfig ?? {}),
    ...Object.keys(product.extra_sdkconfig ?? {}),
    ...[...fragmentBlocks.values()].filter(b => targetMatches(b, chip)).flatMap(b => Object.keys(b.sdkconfig ?? {})),
  ])
  const overBoard: string[] = []
  if (bmgrBoard) {
    for (const r of frameworkRendered) {
      let body: string
      try {
        body = await fs.readFile(path.join(paths.templatesDir, 'code_blocks', r.block.id, `${OVER_BOARD}.${chip}`), 'utf-8')
      } catch {
        continue
      }
      const kept = body.replace(/\n*$/, '').split('\n').filter((line) => {
        const key = sdkconfigLineKey(line)
        return key === null || ![...productOwn].some(p => sameChoice(key, p, families))
      })
      overBoard.push(`# ${r.block.id} (${OVER_BOARD}.${chip})`, ...kept)
    }
  }
  const amend = buildBoardAmend(
    product, rendered, bmgrBoard, boardFacts?.dir ?? null,
    boardSkips, overBoard,
    new Set(frameworkRendered.flatMap(r => r.block.drives_board_devices ?? [])),
  )
  if (amend) {
    const dir = path.join(outDir, AMEND_DIR)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, AMEND_MANIFEST), amend.manifest)
    if (amend.fragment) await fs.writeFile(path.join(dir, AMEND_FRAGMENT), amend.fragment)
    if (amend.sdkconfig) await fs.writeFile(path.join(dir, AMEND_SDKCONFIG), amend.sdkconfig)
  }

  // FLASH-BUDGET GATES (audio). The framework matrix can't see board flash
  // size, so the engine enforces it here where the partition table is known:
  //  - audio needs a `model` partition — a plain table BUILDS and then fails
  //    at boot with "no esp-sr models found" (the classic storage pitfall).
  //  - audio + a big transport doesn't fit 8mb-voice's 2.25MB OTA slots
  //    (MEASURED: minimal Matter+esp-sr = 2,313,680B in 2,359,296B — 98%);
  //    16mb-voice (3.5MB slots) is the deliberate path for 16MB hardware.
  const partitionNeed = neededPartitions(product.frameworks, (f) => frameworkBlocks.get(f))
  const tableProblem = partitionTableProblem(product.partition_table, partitionNeed, partitionTables, minTableFlashMb(product.frameworks))
  if (tableProblem) throw new Error(`product '${product.id}': ${tableProblem}`)
  if (product.frameworks.includes('audio')) {
    const bigTransports = VOICE_BIG_TRANSPORTS.filter(f => product.frameworks.includes(f))
    if (bigTransports.length > 0 && (tableFlashMb(partitionTables.get(product.partition_table ?? '')) ?? 0) < 16) {
      throw new Error(
        `product '${product.id}' combines audio with ${bigTransports.join('+')} — that needs ` +
        `16MB flash (audio+${bigTransports[0]} fills 98% of 8mb-voice's OTA slot, measured). ` +
        `Set partition_table: ${voiceTable16(product.frameworks, (f) => frameworkBlocks.get(f), partitionTables)} (requires a 16MB board).`,
      )
    }
    //  - NO per-chip rule: audio alone is ~1.35 MB on the esp32s3, esp32p4 and
    //    esp32s31 alike (measured 2026-09-09, ESP-IDF 6.2, esp-sr 2.4.7). The
    //    "S31 overflows by 268 KB" / "P4 by 887 KB" readings of Aug–Sep 2026
    //    were esp-sr 2.5's esp-dl dependency (860 KB of code the framework
    //    never calls), not the chips — the audio block pins 2.4.x for that
    //    reason. Re-measure before adding a chip rule here.
  }

  // THE BOARD OWNS MEMORY FACTS; THE PRODUCT OWNS THE PARTITION TABLE.
  //
  // `board_manager.defaults` is prepended to SDKCONFIG_DEFAULTS by `idf.py
  // bmgr` and therefore loads LAST-ish in a way the product cannot outrank on
  // the keys it sets — flash size, flash mode/freq, CPU frequency, PSRAM. That
  // is correct: those are facts about a physical part, not preferences. It is
  // also silent, and silence is the problem: an 8mb table on a board asserting
  // FLASHSIZE_16MB used to generate happily, and the flash-budget gates above
  // reasoned about a number the board contradicts.
  //
  // So when a board is present the engine reads the BOARD's own
  // sdkconfig.defaults.board and (a) refuses a partition table that does not
  // fit the board's flash, naming both, and (b) drops the product-side keys
  // the board already decides, so the generated tree states each memory fact
  // once instead of twice with a load-order tiebreak.
  if (boardFacts?.flashBytes) {
    const csvPath = product.partition_table
      ? partitionTableFile(paths, product.partition_table)
      : path.join(paths.baseFirmwareDir, 'partitions.csv')
    let csv = ''
    try { csv = await fs.readFile(csvPath, 'utf-8') } catch { /* copy below reports a missing table */ }
    const needed = csv ? partitionTableEnd(csv) : 0
    // No table named and the default one does not fit: the board's flash decides,
    // so take the largest bundled table that fits rather than refusing a choice
    // the product never made. A table the product NAMED is still refused below.
    const named = Boolean(product.partition_table)
    if (needed > boardFacts.flashBytes && !named) {
      const fit = await largestFittingTable(paths, boardFacts.flashBytes)
      if (fit) product.partition_table = fit
    }
    if (needed > boardFacts.flashBytes && (named || !product.partition_table)) {
      throw new Error(
        `product '${product.id}' ${asGiven.partition_table || !product.partition_table ? 'sets' : 'gets, from what its frameworks need,'} partition_table '${product.partition_table ?? '(default)'}', ` +
        `which needs ${mib(needed)} of flash, but board '${bmgrBoard}' has ` +
        `${mib(boardFacts.flashBytes)} (${boardFacts.flashSymbol} in ` +
        `${path.join(boardFacts.dir, BOARD_SDKCONFIG)}). The board owns the flash size; ` +
        `pick a partition table that fits it, or a board with more flash.`,
      )
    }
  }

  // The partition-table BLOCK owns the flash-size sdkconfig that matches its
  // layout (e.g. 16mb-voice carries CONFIG_ESPTOOLPY_FLASHSIZE_16MB) — the
  // table and the flash size must never drift apart. Appended alongside the
  // framework keys below (and per-chip, where choice symbols are decided).
  const partitionSdkconfig: Record<string, string> = {}
  if (product.partition_table) {
    const ptSrc = partitionTableFile(paths, product.partition_table)
    const ptDst = path.join(outDir, 'partitions.csv')
    try {
      await fs.copyFile(ptSrc, ptDst)
    } catch (e) {
      const known = await bundledPartitionTables(paths)
      throw new Error(
        `partition_table '${product.partition_table}' is not a bundled table` +
        (known.length ? ` — use one of: ${known.join(', ')}` : '') + ` (looked for ${ptSrc}: ${(e as Error).message})`,
      )
    }
    try {
      const ptBlock = await loadBlock(paths, `partition-tables/${product.partition_table}`)
      for (const [k, v] of Object.entries(ptBlock.sdkconfig ?? {})) partitionSdkconfig[k] = String(v)
    } catch { /* a bare partitions.csv with no block.yml is fine */ }
  }

  if (deviceData.rows.length > 0) {
    await fs.writeFile(path.join(outDir, DEVICE_DATA_FILE), deviceDataCsv(deviceData.rows))
  }

  // ── sdkconfig.defaults ──────────────────────────────────────────────────
  // One merged file for the SELECTED chip (the tree is single-chip, and no
  // per-chip sdkconfig.defaults.<chip> file is emitted). IDF takes the last
  // assignment, so file order is precedence, low → high:
  //   1. the common base (base_firmware/sdkconfig.defaults, already copied) — a
  //      floor for keys nothing else sets;
  //   2. the chip block's keys (code_blocks/sdkconfig-fragments/<chip>) — beat
  //      the common base;
  //   3. framework, partition and instance-block key maps;
  //   4. framework per-target sidecars for this chip (see below);
  //   5. the product's own keys — fragments, then extra_sdkconfig — LAST, so
  //      what a product asked for on purpose beats every block it composes.
  // Being later in the file is also how 3-5 win Kconfig *choice* symbols
  // (spelled as different key names, invisible to a key filter). A block key
  // yields to a key the chip block itself sets (the chip base stays
  // authoritative for its own keys); a product key never does. Board-owned keys
  // are stripped from 3-5 so the board's own sdkconfig.defaults.board decides
  // them; the chip base is left untouched so a board's larger flash still
  // overrides the chip's 4MB default.
  const sdkconfigPath = path.join(outDir, 'sdkconfig.defaults')

  // Framework blocks own their sdkconfig; the partition-table block owns the
  // matching flash-size key.
  const protoDefaults: Record<string, string> = {}
  for (const r of frameworkRendered) {
    for (const [k, v] of Object.entries(r.block.sdkconfig ?? {})) {
      protoDefaults[k] = String(v)
    }
  }
  Object.assign(protoDefaults, partitionSdkconfig)

  const blockSdkconfig: Record<string, string> = {}
  // An instance block's keys and values may name its own cfg (`{{cfg.sensor}}`):
  // which part it is decides which Kconfig symbol turns its driver on.
  for (const r of instanceRendered) {
    const ctx = { cfg: r.cfg, prefix: r.prefix, prefix_lc: r.prefix.toLowerCase() }
    for (const [k, v] of Object.entries(r.block.sdkconfig ?? {})) {
      // A key under {{#if cfg.x}} that renders empty is not set at all.
      const key = substitute(k, ctx).trim()
      if (key) blockSdkconfig[key] = substitute(String(v), ctx)
    }
  }

  // The selected chip's per-chip base, from its catalog block. A chip block is
  // OPTIONAL — one exists only for a chip with silicon-specific sdkconfig
  // (thread default, hosted radio). A chip whose config is fully covered by the
  // common base and the frameworks (esp32/c3/s3) has none, and that is correct,
  // not a chip-less tree: the chip itself is already validated against
  // CHIP_MODULES above.
  const chipBlockFile = path.join(paths.templatesDir, 'code_blocks', 'sdkconfig-fragments', chip, 'block.yml')
  const chipDefaults = (await fileExists(chipBlockFile))
    ? asStringMap((await loadBlock(paths, `sdkconfig-fragments/${chip}`)).sdkconfig ?? {})
    : {}
  const chipKeys = new Set(Object.keys(chipDefaults))
  if (chipKeys.size > 0) {
    const lines = Object.entries(chipDefaults).map(([k, v]) => `${k}=${v}`)
    await fs.appendFile(sdkconfigPath, `\n# Chip: ${chip}\n${lines.join('\n')}\n`)
  }

  // Product-level keys: the frameworks' derived keys, then fragments, then
  // extra_sdkconfig, so an explicit per-product key beats a fragment it also
  // selected and both beat what a rule derived. Each key is moved to the end
  // when it is set again: IDF takes the LAST line, and an object key keeps
  // its first position, so a reassigned key would still sit before a later
  // member of the same Kconfig choice. A fragment carrying
  // `target:` is chip-scoped — it contributes only when building for that chip
  // and is skipped otherwise (see targetMatches).
  const productContrib: Record<string, string> = {}
  const putProduct = (k: string, v: unknown) => {
    delete productContrib[k]
    productContrib[k] = String(v)
  }
  for (const [k, v] of Object.entries(product.derived_sdkconfig ?? {})) putProduct(k, v)
  for (const fragName of product.sdkconfig_fragments ?? []) {
    let block: Block
    try {
      block = await loadBlock(paths, `sdkconfig-fragments/${fragName}`)
    } catch (e) {
      throw new Error(`sdkconfig_fragment '${fragName}' not found: ${(e as Error).message}`)
    }
    if (!targetMatches(block, chip)) continue
    for (const [k, v] of Object.entries(block.sdkconfig ?? {})) putProduct(k, v)
  }
  for (const [k, v] of Object.entries(product.extra_sdkconfig ?? {})) putProduct(k, v)

  dropBoardOwned(productContrib, boardFacts, families)
  const productKeys = new Set(Object.keys(productContrib))

  // 3. framework/partition → instance blocks, instance winning by insertion
  // order. A key the product sets is left to the product layer; a key the chip
  // base already sets is dropped.
  const contribs = { ...protoDefaults, ...blockSdkconfig }
  dropBoardOwned(contribs, boardFacts, families)
  const contribLines = Object.entries(contribs)
    .filter(([k]) => !productKeys.has(k) && !chipKeys.has(k))
    .map(([k, v]) => `${k}=${v}`)
  if (contribLines.length > 0) {
    await fs.appendFile(
      sdkconfigPath,
      `\n# Block and framework contributions\n${contribLines.join('\n')}\n`,
    )
  }

  // 4. Framework per-target sidecars — `sdkconfig.defaults.<chip>` beside a
  // framework's block.yml — for config that is chip-specific (PSRAM mode,
  // camera sensor, console channel) and for what a flat key map cannot
  // express: `# CONFIG_X is not set` lines, hex and string values the
  // assembler's int() parse rejects. Only the selected chip's, in product
  // `frameworks:` order, verbatim except for lines naming a board-owned key or
  // a product key. Above the key maps, so a sidecar beats them; below the
  // product, so it never beats a product's own setting — as a separate
  // sdkconfig.defaults.<chip> file, which IDF reads after this one, it did.
  //
  // `sdkconfig.defaults.boardless.<chip>` follows, only for a product with NO
  // board: the reference board a boardless product of that chip is built for
  // (which sensor, which BSP, which console). A board product never sees it —
  // its board definition and the per-board sidecars below say those things.
  //
  // One exception to "a sidecar beats the key maps": a framework's DEFAULT for a
  // choice a block makes on purpose. A chip sidecar starting each camera sensor
  // in some mode yields to the wired camera block that names a mode (a key of a
  // declared choice family, board_choice_prefixes, or the very same key).
  const instanceKeys = Object.keys(blockSdkconfig).filter(k => !productKeys.has(k))
  const familyOf = (k: string) => families.map(f => f.exec(k)?.[1]).find(Boolean)
  const blockDecides = (key: string) => instanceKeys.some(b => b === key || (!!familyOf(key) && familyOf(key) === familyOf(b)))
  for (const r of frameworkRendered) {
    const names = [`sdkconfig.defaults.${chip}`, ...(bmgrBoard ? [] : [`sdkconfig.defaults.boardless.${chip}`])]
    for (const name of names) {
      let body: string
      try {
        body = await fs.readFile(path.join(paths.templatesDir, 'code_blocks', r.block.id, name), 'utf-8')
      } catch {
        continue
      }
      const kept = body.replace(/\n*$/, '').split('\n').filter((line) => {
        const key = sdkconfigLineKey(line)
        return key === null || !(productKeys.has(key) || boardOwnsKey(key, boardFacts, families) || blockDecides(key))
      })
      await fs.appendFile(sdkconfigPath, `\n# Framework: ${r.block.id} (${name})\n${kept.join('\n')}\n`)
    }
  }
  // 4b. Framework per-BOARD sidecars — `sdkconfig.defaults.board.<bmgr board>`
  // beside a framework's block.yml, for what differs between boards of one chip
  // (which sensor is on the connector, which BSP, which companion pins). After
  // every chip sidecar, so the board's word beats the chip's; filtered the same
  // way, so the board definition's own keys and the product's still win.
  // A framework with no profile for this board derives what it can from the
  // board definition itself (board_device_sdkconfig), so a board that states
  // its camera builds without anyone writing a profile for it.
  if (bmgrBoard) {
    for (const r of frameworkRendered) {
      const sidecar = path.join(paths.templatesDir, 'code_blocks', r.block.id, `sdkconfig.defaults.board.${bmgrBoard}`)
      let body: string
      try {
        body = await fs.readFile(sidecar, 'utf-8')
      } catch {
        const derived = boardDerivedSdkconfig(r.block, bmgrBoard, deviceFacts)
        if (derived.length === 0) continue
        const kept = derived.filter(([k]) => !(productKeys.has(k) || boardOwnsKey(k, boardFacts, families)))
        await fs.appendFile(sdkconfigPath,
          `\n# Framework: ${r.block.id} (derived from board ${bmgrBoard})\n${kept.map(([k, v]) => `${k}=${v}`).join('\n')}\n`)
        continue
      }
      const kept = body.replace(/\n*$/, '').split('\n').filter((line) => {
        const key = sdkconfigLineKey(line)
        return key === null || !(productKeys.has(key) || boardOwnsKey(key, boardFacts, families))
      })
      await fs.appendFile(sdkconfigPath, `\n# Framework: ${r.block.id} (sdkconfig.defaults.board.${bmgrBoard})\n${kept.join('\n')}\n`)
    }
  }

  // 5. The product's own keys, last. derived_sdkconfig is among them on purpose:
  // a pairing rule (with_frameworks, a network borrow) is about THIS product's
  // composition, so it beats every framework's chip or board sidecar.
  const productLines = Object.entries(productContrib).map(([k, v]) => `${k}=${v}`)
  if (productLines.length > 0) {
    await fs.appendFile(
      sdkconfigPath,
      `\n# Product: sdkconfig_fragments, then extra_sdkconfig\n${productLines.join('\n')}\n`,
    )
  }

  // The ESP32-P4 has no radio of its own; the base manifest pins the
  // ESP-Hosted stack (esp_wifi_remote + esp_hosted) for it so a networked
  // product keeps the esp_wifi API. A product whose frameworks are all local
  // (a screen, a speaker, a wake word — `radio: false` on every framework
  // block) has nothing to send over it, and the stack is not free: linked
  // whole-archive, it cost the voice product 278 KB of app (measured,
  // ESP-IDF 6.2). So it is dropped from the manifest unless some framework
  // needs a radio (a framework, or a block such as behaviors/wifi_station
  // that brings up Wi-Fi itself).
  const needsRadio = rendered.some(r => r.block.radio === true)
  const mergedYml = await mergeIdfComponents(
    path.join(paths.baseFirmwareDir, 'main/idf_component.yml'),
    [...rendered, ...boardExtras],
    chip === 'esp32p4' && !needsRadio ? P4_HOSTED_PACKAGES : [],
    bmgrBoard ? boardPinnedComponents(chip, boardFacts, rendered) : {},
  )
  await fs.writeFile(path.join(outDir, 'main/idf_component.yml'), mergedYml)

  const warnings = [...rendered.filter(r => r.bmgrFallback).map(r => r.bmgrFallback!), ...ownServices.warnings]
  const hosts = serviceHosts(rendered.map(r => r.block))
  const reactions = collectReactions(rendered, product.frameworks ?? [])
  return {
    productId: input.productId ?? product.id,
    outDir,
    blocks: product.instances.map(i => i.block),
    deviceData: deviceData.rows,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
    ...(hosts.length > 0 ? { hosts } : {}),
  }
}

// ── rendering ──────────────────────────────────────────────────────────

function applyDefaults(instance: { cfg?: Record<string, unknown> }, block: Block): Record<string, unknown> {
  const cfg: Record<string, unknown> = { ...(instance.cfg ?? {}) }
  for (const [key, schema] of Object.entries(block.params ?? {})) {
    if (cfg[key] === undefined) {
      if (schema.default !== undefined) cfg[key] = schema.default
      else if (schema.required) throw new Error(`block ${block.id} requires param '${key}'`)
    }
    if (schema.enum && !schema.enum.includes(String(cfg[key]))) {
      throw new Error(`block ${block.id} param '${key}'='${cfg[key]}' not in [${schema.enum.join(', ')}]`)
    }
  }
  return cfg
}

/** Resolve a dotted path (e.g. `cfg.co2_ppm_param`) against `ctx`. Returns
 *  `undefined` when any segment is missing (callers decide whether that's an
 *  error — `substitute` throws, `lookupSoft` for conditionals treats it as
 *  falsy). */
function lookupSoft(expr: string, ctx: Record<string, unknown>): unknown {
  const segments = expr.trim().split('.')
  let cur: unknown = ctx
  for (const seg of segments) {
    if (cur && typeof cur === 'object' && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg]
    } else {
      return undefined
    }
  }
  return cur
}

/** A value is "truthy" for `{{#if}}` when it's present and not one of the
 *  empty/false-y forms blocks use for "disabled" optional params: undefined,
 *  null, false, "", "0". (Optional params default to "" — see the block schemas
 *  with `default: ""` — so an empty string must read as off.) */
function isTruthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false) return false
  if (typeof v === 'string') return v.trim() !== '' && v.trim() !== '0'
  if (typeof v === 'number') return v !== 0
  return true
}

/** `{{#if}}`'s test: `path == word`, `path != word`, or a truthy `path`. */
function conditionHolds(expr: string, ctx: Record<string, unknown>): boolean {
  const cmp = /^([\w.]+)\s*(==|!=)\s*(\w+)$/.exec(expr.trim())
  if (!cmp) return isTruthy(lookupSoft(expr, ctx))
  const equal = String(lookupSoft(cmp[1]!, ctx) ?? '') === cmp[3]
  return cmp[2] === '==' ? equal : !equal
}

/**
 * Fill a slot template. Supports two constructs:
 *   - `{{#if expr}} … {{/if}}` — emits the inner text only when `expr`
 *     resolves to a truthy/non-empty value (optional params default to "" and
 *     read as off), or, written `path == word` / `path != word`, when the
 *     value equals (or differs from) that word: an enum param choosing a whole
 *     slot. Conditionals may NOT nest. The inner text is still scanned for
 *     `{{var}}` substitutions.
 *   - `{{ dotted.path }}` — replaced with the resolved value; throws if the
 *     path is unresolved (kept strict so a typo'd placeholder fails loudly).
 * Conditionals are resolved first, then plain substitution runs on the result.
 */
function substitute(template: string, ctx: Record<string, unknown>): string {
  // Resolve {{#if expr}} … {{/if}} blocks. [\s\S] so the body can span lines;
  // non-greedy so adjacent independent blocks don't merge.
  const withConditionals = template.replace(
    /\{\{\s*#if\s+([^}]+?)\s*\}\}([\s\S]*?)\{\{\s*\/if\s*\}\}/g,
    (_m, expr: string, body: string) => (conditionHolds(expr, ctx) ? body : ''),
  )
  return withConditionals.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    const trimmed = expr.trim()
    // Guard: an unmatched #if / /if shouldn't be silently stringified.
    if (trimmed.startsWith('#if') || trimmed === '/if') {
      throw new Error(`unbalanced conditional: {{${trimmed}}}`)
    }
    const value = lookupSoft(trimmed, ctx)
    if (value === undefined) throw new Error(`unresolved placeholder: {{${trimmed}}}`)
    return String(value)
  })
}

export { substitute as __substituteForTest }

async function renderInstances(
  paths: CatalogPaths,
  product: Product,
  bmgrBoard: string | null,
  boardFacts: BoardFacts | null = null,
  chip = '',
): Promise<RenderedInstance[]> {
  const out: RenderedInstance[] = []
  for (const inst of product.instances) {
    const block = await loadBlock(paths, inst.block)
    // A block scoped to another chip contributes nothing here.
    if (!targetMatches(block, chip)) continue
    const cfg = applyDefaults(inst, block)
    const ctx = { cfg, prefix: inst.prefix, prefix_lc: inst.prefix.toLowerCase() }
    const slots: Record<string, string> = {}
    // ONE PIN, ONE OWNER. When there is a board definition AND this block's
    // `bmgr:` mapping says the board manager takes the hardware over, the
    // slots that mapping replaces are not rendered at all — otherwise the
    // amend's peripheral and the block's own driver_init both configure the
    // same line and which one wins is an ordering accident. No board, no
    // change: that is what keeps every general product byte-identical.
    //
    // `provided_by` narrows that to boards which ALREADY carry the hardware
    // (a soldered panel), where the block adds nothing and must step aside.
    // On a board without such a device the block keeps its own init: a panel
    // wired externally to a bare devkit is still the block's to drive, and
    // dropping its init there would cost the product its screen silently.
    // The `provided_by` branch is boardTakesOver() — ONE predicate shared
    // with the validator's pin-conflict exemption, so the two cannot diverge
    // again (they did: the generator stepped a display aside while the
    // validator reported its pins as an 11-line conflict wall).
    const providedBy = block.bmgr?.provided_by
    // A `bmgr.requires` guard that fails keeps the instance OUT of the board
    // manager: it generates exactly as it does on a board-less product, with
    // its own init, and the miss is reported in GenerateResult.warnings. It
    // used to refuse the whole composition, which pushed products toward
    // hand-wiring the part — the one outcome worse than either path.
    const guardMiss = bmgrBoard && block.bmgr?.init === 'board_manager'
      ? bmgrGuardMiss(block, cfg, `${block.id}${inst.prefix ? ` (prefix=${inst.prefix})` : ''}`, bmgrBoard)
      : null
    const boardOwns =
      !!bmgrBoard &&
      block.bmgr?.init === 'board_manager' &&
      !guardMiss &&
      (providedBy === undefined || boardTakesOver(block, boardFacts?.devices ?? []))
    // AN ADAPTER FOR HARDWARE THE BOARD ALREADY OWNS. `device_param` names the
    // cfg key holding a board DEVICE NAME; the block drives that device
    // through esp_board_manager and states no pin, because the pin is the
    // board's. Checked HERE rather than left to boot: the block generates and
    // links perfectly well against a device that does not exist, and says so
    // in one log line nobody reads. Same stance as the display adapter's "a
    // display product with no panel fails GENERATION", including telling the
    // two failures apart.
    const deviceParam = block.bmgr?.device_param
    if (deviceParam) {
      const want = String(cfg[deviceParam] ?? '')
      const type = providedBy ?? ''
      const where = `${inst.block} (prefix=${inst.prefix})`
      if (!bmgrBoard) {
        throw new Error(
          `${where} drives the board's own '${want}' device, but this product has no board ` +
          `(no board.yaml, or its bmgr.board is null). A block that binds a board device cannot ` +
          `run without one — wire the hardware and use a block that states its own pin instead.`)
      }
      if (!boardFacts) {
        throw new Error(
          `${where} wants board device '${want}' of type '${type}', but board '${bmgrBoard}'s ` +
          `pack could not be read, so it could not be checked (set ZC_BOARDS_DIR).`)
      }
      if (!boardFacts.devices.some(dv => dv.name === want && dv.type === type)) {
        const same = boardFacts.devices.filter(dv => dv.type === type).map(dv => `'${dv.name}'`)
        throw new Error(
          `${where} wants board device '${want}' of type '${type}', which board '${bmgrBoard}' ` +
          `does not declare. Its ${type} devices are: ${same.join(', ') || '(none)'}.`)
      }
      const req = block.bmgr?.device_requires
      const dev = boardFacts.devices.find(dv => dv.name === want && dv.type === type)!
      for (const [param, key] of Object.entries(block.bmgr?.device_facts ?? {})) {
        if (inst.cfg?.[param] !== undefined) continue
        const v = deviceConfigValue(dev, key)
        if (v === undefined) continue
        // The board's value is pasted into C like the product's own: it
        // meets the same pattern.
        const pattern = block.params?.[param]?.pattern
        if (pattern && !new RegExp(pattern).test(String(v))) {
          throw new Error(
            `${where}: board '${bmgrBoard}' gives '${want}' ${key}='${v}', which does not match ` +
            `cfg.${param}'s pattern ${pattern} — set cfg.${param} in the product`)
        }
        cfg[param] = v
      }
      const misses = deviceRequirementMisses(dev, req)
      if (misses.length) {
        const ok = boardFacts.devices.filter(dv => dv.type === type && !deviceRequirementMisses(dv, req).length).map(dv => `'${dv.name}'`)
        throw new Error(
          `${where} needs its ${type} device to have ${Object.entries(req!).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')}, ` +
          `but board '${bmgrBoard}' declares '${want}' with ${misses.join(', ')}. ` +
          `Its devices that qualify: ${ok.join(', ') || '(none)'}.`)
      }
    }
    const replaced = new Set(boardOwns ? block.bmgr?.replaces_slots ?? [] : [])
    // An instance scoped to some frameworks gets no slot of the others: the
    // product's frameworks it did not name are dropped by slot family.
    const scoped = inst.frameworks
    if (scoped) {
      const unknown = scoped.filter((f) => !product.frameworks.includes(f))
      if (unknown.length) {
        throw new Error(`${inst.block} (prefix=${inst.prefix}) names frameworks: [${unknown.join(', ')}], which the product does not select (it selects [${product.frameworks.join(', ')}]).`)
      }
    }
    const outOfScope = scoped ? product.frameworks.filter((f) => !scoped.includes(f)) : []
    for (const [slot, body] of Object.entries(block.slots ?? {})) {
      if (replaced.has(slot)) continue
      if (outOfScope.some((f) => slot.startsWith(`${f}_`))) continue
      slots[slot] = substitute(body, ctx)
    }
    out.push({ block, prefix: inst.prefix, cfg, slots, replacedSlots: [...replaced], ...(guardMiss ? { bmgrFallback: guardMiss } : {}) })
  }
  return out
}

/** CMake that sets `var` to every .c/.cpp beside the CMakeLists, re-globbed
 *  at build time. Skipped in script mode, where IDF's requirement scan runs
 *  component CMakeLists and CONFIGURE_DEPENDS is an error. */
export function componentSrcGlob(variable: string): string {
  return `set(${variable})
if(NOT CMAKE_SCRIPT_MODE_FILE)
    file(GLOB ${variable} CONFIGURE_DEPENDS
         "\${CMAKE_CURRENT_LIST_DIR}/*.c" "\${CMAKE_CURRENT_LIST_DIR}/*.cpp")
endif()

`
}

/** A block's own source files — CLAUDE.md → A block's own source files. */
export const BLOCK_SOURCES_DIR = 'src'

/** Why `name` cannot be one of block `id`'s sources, or null. scripts/check.py
 *  holds the same rules. */
export function blockSourceProblem(id: string, name: string, type: 'file' | 'dir' | 'link'): string | null {
  if (type === 'link') return 'is a link — a source is a file of the block itself'
  if (type !== 'file' || !['.c', '.cpp', '.h'].includes(path.extname(name))) {
    return `is not a .c, .cpp or .h file — ${BLOCK_SOURCES_DIR}/ holds only those, flat`
  }
  const own = id.split('/').pop()!
  const stem = name.slice(0, -path.extname(name).length)
  if (stem !== own && !stem.startsWith(`${own}_`)) {
    return `is not named after the block — every source is ${own}.<ext> or ${own}_<name>.<ext>`
  }
  return null
}

/** Every file name genAppLogic writes into components/app_logic/ (and its
 *  include/), whichever of them a product gets. A block source may not take
 *  one; scripts/check.py reads this list. */
export const APP_LOGIC_GENERATED_FILES = [
  'app_logic.cpp', 'zc_behaviors.cpp', 'button_registry.cpp', 'app_button_registry.h',
  'persist.cpp', 'factory_reset.cpp', 'console.cpp', 'indicator.cpp', 'automation.cpp', 'diagnostics.cpp', 'control.cpp', 'services.cpp',
]

/** Copy the sources of every block `product` composes for `chip` into
 *  components/app_logic/ (.c, .cpp) and its include/ (.h), refusing a name
 *  another block ships or the tree already holds — app_logic's own files, and
 *  any component's public header, which a same-named block header would
 *  shadow inside app_logic. Returns the .c/.cpp names. */
async function copyBlockSources(
  paths: CatalogPaths,
  product: Product,
  blocks: ReadonlyMap<string, Block>,
  chip: string,
  outDir: string,
): Promise<string[]> {
  const logicDir = path.join(outDir, 'components/app_logic')
  const existing = new Map<string, string>()
  for (const dir of [logicDir, path.join(logicDir, 'include')]) {
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      existing.set(name.toLowerCase(), path.relative(outDir, path.join(dir, name)))
    }
  }
  for (const component of await fs.readdir(path.join(outDir, 'components')).catch(() => [] as string[])) {
    const inc = path.join(outDir, 'components', component, 'include')
    for (const name of await fs.readdir(inc).catch(() => [] as string[])) {
      if (name.endsWith('.h')) existing.set(name.toLowerCase(), path.relative(outDir, path.join(inc, name)))
    }
  }
  const taken = new Map<string, string>()
  const compiled: string[] = []
  for (const id of new Set(product.instances.map(i => i.block))) {
    const block = blocks.get(id)
    if (!block || !targetMatches(block, chip)) continue
    if (block.service) {
      const gen = serviceSources(block.service)
      for (const f of [gen.header, gen.source]) {
        const owner = taken.get(f.name.toLowerCase())
        const there = existing.get(f.name.toLowerCase())
        if (owner !== undefined || there !== undefined) {
          throw new Error(`${id} generates ${f.name}, which ${owner ?? there} already has — rename that block or service`)
        }
        taken.set(f.name.toLowerCase(), id)
        const dst = f.name.endsWith('.h') ? path.join(logicDir, 'include', f.name) : path.join(logicDir, f.name)
        await writeFileMk(dst, f.content)
        if (!f.name.endsWith('.h')) compiled.push(f.name)
      }
      continue
    }
    const srcDir = path.join(blockDir(paths, id), BLOCK_SOURCES_DIR)
    const st = await fs.lstat(srcDir).catch(() => null)
    if (!st) continue
    if (!st.isDirectory()) throw new Error(`${id}: ${BLOCK_SOURCES_DIR} is not a directory — a block's own sources go in a ${BLOCK_SOURCES_DIR}/ directory`)
    const entries = await fs.readdir(srcDir, { withFileTypes: true })
    for (const ent of entries.filter(e => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
      const problem = blockSourceProblem(id, ent.name, ent.isSymbolicLink() ? 'link' : ent.isFile() ? 'file' : 'dir')
      if (problem) throw new Error(`${id}: ${BLOCK_SOURCES_DIR}/${ent.name} ${problem}`)
      const ext = path.extname(ent.name)
      const owner = taken.get(ent.name.toLowerCase())
      if (owner !== undefined) {
        throw new Error(`${id} and ${owner} both ship ${BLOCK_SOURCES_DIR}/${ent.name}; block sources share components/app_logic/, so rename one of them`)
      }
      const there = existing.get(ent.name.toLowerCase())
      if (there !== undefined) {
        throw new Error(`${id} ships ${BLOCK_SOURCES_DIR}/${ent.name}, a name the generated tree already has (${there}) — rename it after the block`)
      }
      taken.set(ent.name.toLowerCase(), id)
      const dst = ext === '.h' ? path.join(logicDir, 'include', ent.name) : path.join(logicDir, ent.name)
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await fs.copyFile(path.join(srcDir, ent.name), dst)
      if (ext !== '.h') compiled.push(ent.name)
    }
  }
  return compiled
}

/** app_logic's product-owned requirements: product.cmake beside its
 *  CMakeLists sets PRODUCT_PRIV_REQUIRES. The engine never writes that file.
 *  The glob re-runs CMake when it appears in a configured tree. */
const PRODUCT_CMAKE_HOOK = `set(PRODUCT_PRIV_REQUIRES)
if(NOT CMAKE_SCRIPT_MODE_FILE)
    file(GLOB product_cmake CONFIGURE_DEPENDS "\${CMAKE_CURRENT_LIST_DIR}/product.cmake")
endif()
include("\${CMAKE_CURRENT_LIST_DIR}/product.cmake" OPTIONAL)

`

/** CMake a framework block may ship under cmake/: included by the base
 *  CMakeLists before and after project(), only for selected frameworks. */
export const FRAMEWORK_CMAKE_HOOKS = ['pre_project.cmake', 'post_project.cmake'] as const

async function loadFrameworkBlocks(paths: CatalogPaths, names: string[]): Promise<Map<string, Block>> {
  const out = new Map<string, Block>()
  for (const name of names) out.set(name, await loadBlock(paths, `frameworks/${name}`))
  return out
}

async function renderFrameworkBlocks(paths: CatalogPaths, product: Product, chip = ''): Promise<RenderedInstance[]> {
  const out: RenderedInstance[] = []
  // frameworks is required; [] is a valid framework-less product (no blocks).
  for (const name of product.frameworks) {
    let block = await loadBlock(paths, `frameworks/${name}`)
    if (!targetMatches(block, chip)) continue
    // `ui: scene`: the display framework renders on ESP-GSP, not LVGL. The
    // block's manifest and Kconfig are LVGL's; swap them for the GSP pin here
    // so the block file stays the one source for cards mode.
    if (name === 'display' && product.ui === 'scene') {
      const idf = Object.fromEntries(Object.entries(block.idf_components ?? {}).filter(([pkg]) => !SCENE_DROPS_PACKAGES.has(pkg)))
      idf['espressif/esp-gsp'] = ESP_GSP_VERSION
      const sdkconfig = Object.fromEntries(Object.entries(block.sdkconfig ?? {}).filter(([k]) => !k.startsWith('CONFIG_LV_')))
      Object.assign(sdkconfig, SCENE_SDKCONFIG)
      block = { ...block, idf_components: idf, sdkconfig }
    }
    const slots: Record<string, string> = { ...(block.slots ?? {}) }
    out.push({ block, prefix: '', cfg: {}, slots })
  }
  return out
}

/** The LVGL packages the display block pins, left out of a scene product. */
const SCENE_DROPS_PACKAGES = new Set(['lvgl/lvgl', 'espressif/esp_lvgl_port'])
/** Scene mode's own Kconfig: the digit rolls, fades and ripples of a designed
 *  screen overlap (the reference desk companion needed 26 at once). */
const SCENE_SDKCONFIG: Record<string, string> = { CONFIG_ESP_GSP_MAX_ANIMATIONS: '64' }

/** Replace a marker that occupies a WHOLE LINE of a base_firmware template.
 *
 *  An empty replacement removes the line, marker and newline together, rather
 *  than leaving a blank one behind. That is what keeps a slot only some
 *  products contribute to free: a product that contributes nothing gets a file
 *  byte-identical to the one it got before the slot existed, so adding a
 *  conditional step to app_main.cpp is not a diff for every other product. */
function spliceLine(text: string, marker: string, replacement: string): string {
  const re = new RegExp(`^[ \\t]*\\{\\{${marker}\\}\\}\\n`, 'm')
  // Function form: a `$` in a board name or comment must not be read as a
  // replacement pattern.
  return text.replace(re, () => (replacement === '' ? '' : `${replacement}\n`))
}

// ── generated-file emitters ───────────────────────────────────────────

/** Solution-registry size for this product. Every framework registers one
 *  solution, and so does every instance of a block whose slot code calls
 *  app_driver_register_solution (nvs_persist_*, auto_off_timer, …). A fixed 8
 *  ran out on a busy product: the 9th registration logged an error and got
 *  handle 0 (= LOCAL), so its callback never ran — a persistence behavior
 *  silently stopped saving. Sized from the composition, with headroom for
 *  product code that registers its own; never below the old 8, so a product
 *  that fit keeps the same set_param stack footprint (one slot per entry is
 *  copied onto the caller's stack on every write). */
export function solutionRegistrySize(rendered: RenderedInstance[]): number {
  const registrants = rendered.filter(r =>
    r.block.kind === 'framework' ||
    Object.values(r.slots).some(code => code.includes('app_driver_register_solution(')),
  ).length
  return Math.max(8, registrants + 4)
}

function genAppDriverTypesH(rendered: RenderedInstance[], productParams: Record<string, string> = {}): string {
  const params = collectParamIds(rendered, productParams)
  const enumLines = [
    '    APP_DRIVER_PARAM_NONE = 0,  /* sentinel */',
    ...params.map(p =>
      `    ${p.name},  /* ${VALUE_TYPE_TO_C_COMMENT[p.type]} (union member: .${VALUE_TYPE_TO_UNION_MEMBER[p.type]}) */`,
    ),
  ].join('\n')
  return `/* Param IDs: each driver/endpoint declares which it references; their
 * union forms this enum. APP_DRIVER_PARAM_MAX is the count for the state array. */
#pragma once

#include <stdint.h>
#include <stdbool.h>

typedef enum {
${enumLines}
    APP_DRIVER_PARAM_MAX
} app_driver_param_id_t;

typedef union {
    bool     b;
    uint8_t  u8;
    int16_t  i16;
    uint16_t u16;
    uint32_t u32;
} app_driver_param_val_t;

#define APP_DRIVER_MAX_SOLUTIONS ${solutionRegistrySize(rendered)}  /* registrants in this composition + headroom */
typedef uint8_t app_driver_handle_t;
#define APP_DRIVER_SOURCE_LOCAL 0

typedef void (*app_driver_notify_cb_t)(
    app_driver_param_id_t param_id,
    app_driver_param_val_t val,
    app_driver_handle_t source,
    void *ctx);
`
}

function genAppConfigH(product: Product, rendered: RenderedInstance[], productId: string = product.id): string {
  const meta = product.product_metadata ?? {}
  return `#pragma once

${collectSlot(rendered, 'config_defines')}

#define APP_PRODUCT_NAME        "${meta.product_name ?? product.name}"
#define APP_VENDOR_NAME         "${meta.vendor_name ?? 'ZeroCode AI'}"
/* The ZeroCode product id — what a device advertises as its identity
 * (behaviors/zc_identity; the contract is esp-zerocode-ai
 * docs/contracts/device-app-contract.md). */
#define APP_PRODUCT_ID          ${cStringLiteral(productId)}
`
}

/** `s` as a C string literal. The host's ids are plain, but the fallback is the
 *  composition's `id:`, which a writer or the person can edit: a quote or a
 *  backslash in it must not end the literal early or break the build. A
 *  control character becomes a `\xNN` escape, closed off (`""`) so the next
 *  character is never read as more hex digits. */
export function cStringLiteral(s: string): string {
  const body = s
    .replace(/[\\"]/g, (c) => `\\${c}`)
    .replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}""`)
  return `"${body}"`
}

function genAppDriverCpp(rendered: RenderedInstance[]): string {
  // Each driver's init becomes its own static function — isolating its locals
  // in function scope instead of a bare `{ }` block, and keeping app_driver_init
  // a flat, readable list of calls.
  const used = new Set<string>()
  const fns: string[] = []
  const calls: string[] = []
  for (const r of rendered) {
    if (!(r.slots['driver_init'] ?? '').trim()) {
      // A driver whose init the board manager owns has NO init here by
      // design — say so, or the absence reads as a missing gpio_config().
      if ((r.replacedSlots ?? []).includes('driver_init')) {
        calls.push(`    /* ${r.block.id}${r.prefix ? ` (${r.prefix})` : ''}: pin brought up by the board manager` +
                   ` (esp_board_manager_init, before this runs) — nothing to do here */`)
      }
      continue
    }
    const slug = (r.prefix || r.block.id.split('/').pop() || 'drv').toLowerCase().replace(/[^a-z0-9_]/g, '_')
    let name = slug
    for (let n = 2; used.has(name); n++) name = `${slug}_${n}`
    used.add(name)
    fns.push(`static void zc_${name}_driver_init(void)\n{\n${indentText(unwrapInitBody(r.slots['driver_init']), 4)}\n}`)
    calls.push(`    zc_${name}_driver_init();`)
  }
  // driver_boot_state: an output driver writes the state it left its output
  // in onto its param, after EVERY init (its own driver_init, or the board
  // manager's, which replaces that slot) and before any framework registers,
  // so the param counts as written from boot instead of "never written" until
  // product code first switches it.
  const boot = collectSlot(rendered, 'driver_boot_state', 4)
  const bootState = boot ? `\n    /* Boot state of the outputs above, onto their params */\n${boot}\n` : '\n'
  return `#include "app_driver.h"
#include "app_config.h"

#include <esp_log.h>
${collectSlot(rendered, 'driver_includes')}

static const char *TAG = "app_driver";

${collectSlot(rendered, 'driver_statics')}

${fns.join('\n\n')}

esp_err_t app_driver_init(void)
{
${calls.join('\n')}
${bootState}
    ESP_LOGI(TAG, "Hardware drivers initialized");
    return ESP_OK;
}

esp_err_t app_driver_apply_param(app_driver_param_id_t id, app_driver_param_val_t val)
{
    switch (id) {
${collectSlot(rendered, 'driver_apply_cases', 8)}
        default:
            return ESP_ERR_NOT_SUPPORTED;
    }
}
`
}

/** Deduped union of every behavior's logic_includes. Each per-behavior file
 *  gets them all, so a behavior that relied on a sibling's include in the old
 *  monolith still compiles after the split.
 *
 *  Dedup is per WHOLE SLOT, not per line: a block may wrap includes in
 *  \`#if SOC_X\` conditionals, and line-level dedup let a conditional copy of
 *  \`#include <esp_timer.h>\` swallow another block's unconditional one —
 *  which vanished entirely on chips where the condition is false (bit us:
 *  encoder's PCNT-guarded esp_timer.h ate console_uptime's on esp32c3).
 *  Duplicate #include lines across slots are free — headers have guards. */
function allLogicIncludes(rendered: RenderedInstance[]): string {
  // Dedup per LINE, first occurrence wins, order kept. Header guards make a
  // repeated #include harmless to the compiler, but three factory-reset
  // behaviors each bringing <nvs_flash.h> made every concern file open with
  // the same block three times over — noise that reads as a defect to anyone
  // (or any model) reviewing the tree. A non-#include line (a macro, a
  // forward declaration a behavior authored in its includes slot) is kept
  // verbatim and never merged with an identical one from another block.
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of rendered) {
    const slot = (r.slots['logic_includes'] ?? '').trim()
    if (!slot) continue
    for (const line of slot.split('\n')) {
      const t = line.trim()
      if (t.startsWith('#include')) {
        if (seen.has(t)) continue
        seen.add(t)
      }
      out.push(line)
    }
  }
  return out.join('\n')
}

export interface AppLogicOutput {
  orchestrator: string
  parts: Array<{ name: string; content: string }>
  /** When any block creates an iot_button device, the shared button registry
   *  header that all button blocks `#include`. Written to
   *  components/app_logic/include/app_button_registry.h by the caller. */
  buttonRegistryHeader?: string
}

/** True when a rendered block creates/uses an iot_button device. Detected via
 *  its `espressif/button` IDF dependency, or any slot referencing iot_button —
 *  so the check stays general as new button-creating blocks are authored. */
function usesButton(r: RenderedInstance): boolean {
  if ('espressif/button' in (r.block.idf_components ?? {})) return true
  for (const body of Object.values(r.slots)) {
    if (/iot_button|button_gpio|app_button_get_or_create/.test(body)) return true
  }
  return false
}

/** The shared button registry header. All button-creating blocks `#include`
 *  this and call app_button_get_or_create() instead of making their own
 *  iot_button device, so a control button + long-press factory-reset on the
 *  SAME GPIO share a single device (esp_iot_button v4.x binds one device per
 *  GPIO; two devices on one pin race). Each consumer then registers its own
 *  event callback on the returned handle. */
const BUTTON_REGISTRY_HEADER = `#pragma once
/* Shared GPIO-button registry — keeps one iot_button device per GPIO so that
 * multiple consumers (e.g. a control button + long-press factory reset) on the
 * same pin share a single device and each register their own event callback. */
#include <iot_button.h>
#include <button_gpio.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Get the iot_button handle for gpio_num, creating the device on first use.
 * active_level and long_press_ms are applied only when the device is first
 * created; later callers for the same GPIO get the existing handle. Pass
 * long_press_ms = 0 to leave the device-level long-press at its default.
 * Returns NULL on failure. */
button_handle_t app_button_get_or_create(int gpio_num, int active_level, int long_press_ms);

/* The factory-reset hold armed on a registry button (behaviors/
 * factory_reset_long_press records it), so a control button on the same pin
 * can toggle on any press released before it instead of on the click alone.
 * app_button_reset_hold_ms() is 0 for a button with no reset hold. */
void app_button_set_reset_hold(button_handle_t handle, int hold_ms);
int app_button_reset_hold_ms(button_handle_t handle);

#ifdef __cplusplus
}
#endif
`

const BUTTON_REGISTRY_SOURCE = `#include "app_button_registry.h"
#include <esp_log.h>

static const char *TAG = "button_registry";

#define APP_BUTTON_REGISTRY_MAX 8

typedef struct {
    int gpio_num;
    button_handle_t handle;
    int reset_hold_ms;
} app_button_entry_t;

static app_button_entry_t s_buttons[APP_BUTTON_REGISTRY_MAX];
static int s_button_count = 0;

button_handle_t app_button_get_or_create(int gpio_num, int active_level, int long_press_ms)
{
    for (int i = 0; i < s_button_count; i++) {
        if (s_buttons[i].gpio_num == gpio_num) {
            return s_buttons[i].handle;
        }
    }
    if (s_button_count >= APP_BUTTON_REGISTRY_MAX) {
        ESP_LOGE(TAG, "button registry full (max %d) — GPIO %d not created", APP_BUTTON_REGISTRY_MAX, gpio_num);
        return NULL;
    }

    button_config_t btn_cfg = {};
    btn_cfg.long_press_time = (uint16_t)long_press_ms;
    button_gpio_config_t gpio_cfg = {
        .gpio_num = gpio_num,
        .active_level = (uint8_t)active_level,
        .enable_power_save = false,
        .disable_pull = false,
    };
    button_handle_t handle = NULL;
    esp_err_t err = iot_button_new_gpio_device(&btn_cfg, &gpio_cfg, &handle);
    if (err != ESP_OK || !handle) {
        ESP_LOGE(TAG, "failed to create button on GPIO %d: %s", gpio_num, esp_err_to_name(err));
        return NULL;
    }
    s_buttons[s_button_count].gpio_num = gpio_num;
    s_buttons[s_button_count].handle = handle;
    s_buttons[s_button_count].reset_hold_ms = 0;
    s_button_count++;
    ESP_LOGI(TAG, "created shared button device on GPIO %d", gpio_num);
    return handle;
}

void app_button_set_reset_hold(button_handle_t handle, int hold_ms)
{
    for (int i = 0; i < s_button_count; i++) {
        if (s_buttons[i].handle == handle) {
            s_buttons[i].reset_hold_ms = hold_ms;
            return;
        }
    }
}

int app_button_reset_hold_ms(button_handle_t handle)
{
    for (int i = 0; i < s_button_count; i++) {
        if (s_buttons[i].handle == handle) return s_buttons[i].reset_hold_ms;
    }
    return 0;
}
`

/** Map a behavior to a logical app_logic file. Product-specific logic
 *  (endpoints/drivers) and anything uncategorized go to `control`. */
export const LOGIC_CATEGORY_PATTERNS: Array<[RegExp, string]> = [
  [/^nvs_persist/, 'persist'],
  [/^factory_reset/, 'factory_reset'],
  [/^console_/, 'console'],
  [/^(identify_|blink_pattern$|commissioning_led$|status_led$)/, 'indicator'],
  [/^(auto_|level_change)/, 'automation'],
  [/^(boot_|uptime_log$|network_status_log$|wifi_disconnect_recovery$|task_watchdog$|param_log|sntp_time$)/, 'diagnostics'],
]

function logicCategory(block: Block): string {
  if (block.kind === 'service') return 'services'
  if (block.kind !== 'behavior') return 'control'
  const name = block.id.split('/').pop() ?? ''
  for (const [re, cat] of LOGIC_CATEGORY_PATTERNS) if (re.test(name)) return cat
  return 'control'
}

/** Split app_logic into a handful of clearly-named, single-concern files
 *  (persist / factory_reset / indicator / console / automation / diagnostics /
 *  control), plus a slim app_logic.cpp that calls each category's init. Within
 *  a category file each behavior is its own `static void <name>_init()` — so
 *  the agent edits a small focused file, and the bare `{ }` scope blocks are
 *  gone (each behavior's locals are now its function's scope). */
export function genAppLogic(rendered: RenderedInstance[]): AppLogicOutput {
  const includes = allLogicIncludes(rendered)
  // Group behaviors that emit app_logic code by category, preserving order.
  const groups = new Map<string, RenderedInstance[]>()
  for (const r of rendered) {
    if (!(r.slots['logic_statics'] ?? '').trim() && !(r.slots['logic_init'] ?? '').trim() && !(r.slots['logic_start'] ?? '').trim()) continue
    const cat = logicCategory(r.block)
    if (!groups.has(cat)) groups.set(cat, [])
    groups.get(cat)!.push(r)
  }
  const parts: Array<{ name: string; content: string }> = []
  const calls: string[] = []
  const decls: string[] = []
  const startCalls: string[] = []
  for (const [cat, members] of groups) {
    const lines = [
      `#include "app_logic.h"`,
      `#include "app_driver.h"`,
      `#include "app_config.h"`,
      `#include <esp_log.h>`,
    ]
    if (includes) lines.push(includes)
    lines.push('')
    const innerCalls: string[] = []
    const innerStarts: string[] = []
    const used = new Set<string>()
    let usesTag = false
    const bodyLines: string[] = []
    for (const r of members) {
      const statics = (r.slots['logic_statics'] ?? '').trim()
      const initRaw = (r.slots['logic_init'] ?? '').trim()
      const startRaw = (r.slots['logic_start'] ?? '').trim()
      usesTag = usesTag || /\bTAG\b/.test(`${statics} ${initRaw} ${startRaw}`)
      const slug = (r.prefix || r.block.id.split('/').pop() || 'b').toLowerCase().replace(/[^a-z0-9_]/g, '_')
      let name = slug
      for (let n = 2; used.has(name); n++) name = `${slug}_${n}`
      used.add(name)
      bodyLines.push(`/* ${r.block.id}${r.prefix ? ` (${r.prefix})` : ''} */`)
      if (statics) bodyLines.push(statics, '')
      if (initRaw) {
        bodyLines.push(`static void zc_${name}_init(void)`, '{', indentText(unwrapInitBody(r.slots['logic_init']), 4), '}', '')
        innerCalls.push(`    zc_${name}_init();`)
      }
      if (startRaw) {
        bodyLines.push(`static void zc_${name}_start(void)`, '{', indentText(unwrapInitBody(r.slots['logic_start']), 4), '}', '')
        innerStarts.push(`    zc_${name}_start();`)
      }
    }
    if (usesTag) lines.push(`static const char *TAG = "${cat}";`, '')
    lines.push(...bodyLines)
    lines.push(`void ${cat}_logic_init(void)`, '{', ...innerCalls, '}', '')
    calls.push(`    ${cat}_logic_init();`)
    decls.push(`void ${cat}_logic_init(void);`)
    if (innerStarts.length > 0) {
      lines.push(`void ${cat}_logic_start(void)`, '{', ...innerStarts, '}', '')
      startCalls.push(`    ${cat}_logic_start();`)
      decls.push(`void ${cat}_logic_start(void);`)
    }
    parts.push({ name: `${cat}.cpp`, content: lines.join('\n') })
  }
  // Shared button registry: when any block creates an iot_button device, emit
  // one extra part (gets the deduped logic includes + auto-added to SRCS like
  // every other part) so a control button + long-press factory reset on the
  // SAME GPIO share a single device instead of racing two.
  const needsButtonRegistry = rendered.some(usesButton)
  if (needsButtonRegistry) {
    parts.unshift({ name: 'button_registry.cpp', content: BUTTON_REGISTRY_SOURCE })
  }

  // The composed behaviors are wired in their OWN generated file, called by
  // app_main before app_logic_init(). app_logic.cpp is the product's file —
  // the one an agent or a person rewrites to add the product's logic — and a
  // whole-file rewrite of it used to drop the concern calls with it, turning
  // every composed behavior (console commands, persistence, factory reset,
  // diagnostics) into dead code with no build or boot symptom.
  parts.push({
    name: 'zc_behaviors.cpp',
    content: `/* GENERATED — the composed behaviors' entry point. Do not put product logic
 * here and do not edit: the generator rewrites this file. Product logic
 * belongs in app_logic.cpp (app_logic_init) or its own file. */
#include "app_logic.h"
#include <esp_log.h>

static const char *TAG = "zc_behaviors";

/* Each concern lives in its own translation unit — declared here, run below. */
${decls.join('\n')}

esp_err_t zc_behaviors_init(void)
{
${calls.join('\n')}

    ESP_LOGI(TAG, "Composed behaviors initialized");
    return ESP_OK;
}

/* After app_logic_init(): what the composed behaviors do once the product's
 * own logic is up and every saved value is restored (logic_start slots). */
esp_err_t zc_behaviors_start(void)
{
${startCalls.map(c => `${c}\n`).join('')}    return ESP_OK;
}
`,
  })

  const orchestrator = `#include "app_logic.h"
#include "app_driver.h"
#include "app_config.h"
#include <esp_log.h>

static const char *TAG = "app_logic";

/* Product logic: state machines, automation rules, timers — whatever the
 * product does beyond what its composed blocks already do. Runs after the
 * drivers, the frameworks and the composed behaviors (zc_behaviors.cpp) are
 * up, so every bus param is readable and every solution is registered. */
esp_err_t app_logic_init(void)
{
    ESP_LOGI(TAG, "App logic initialized");
    return ESP_OK;
}
`
  return {
    orchestrator,
    parts,
    buttonRegistryHeader: needsButtonRegistry ? BUTTON_REGISTRY_HEADER : undefined,
  }
}

// ── CMake + idf_component.yml weaving ─────────────────────────────────

async function applyCmakePrivRequires(outDir: string, rendered: RenderedInstance[]): Promise<void> {
  const extras = new Map<string, Set<string>>()
  for (const r of rendered) {
    for (const [component, requires] of Object.entries(r.block.cmake_priv_requires ?? {})) {
      if (!extras.has(component)) extras.set(component, new Set())
      const set = extras.get(component)!
      for (const dep of requires) set.add(dep)
    }
  }
  if (extras.size === 0) return

  for (const [component, set] of extras) {
    const cmakePath = component === 'main'
      ? path.join(outDir, 'main', 'CMakeLists.txt')
      : path.join(outDir, 'components', component, 'CMakeLists.txt')
    let body: string
    try {
      body = await fs.readFile(cmakePath, 'utf-8')
    } catch {
      continue
    }
    const extrasList = [...set].join(' ')
    // Merge into the first PRIV_REQUIRES keyword that starts a line (inside
    // idf_component_register), its deps on that line or, when the keyword
    // stands alone, the next. Anchored to the keyword: a comment, or a
    // `list(APPEND PRODUCT_PRIV_REQUIRES ...)` line above the register call,
    // is never taken for it. Whether a keyword was FOUND decides between merging
    // and adding one, never whether the text changed: with every dep already
    // listed the merge changes nothing, and taking that for "none found" added
    // a second PRIV_REQUIRES that replaced the first one's list.
    const keyword = /^([ \t]*PRIV_REQUIRES\b[ \t]*(?:\n[ \t]*)?)([^\n)]*)/m
    const found = keyword.test(body)
    const updated = body.replace(keyword, (_match, prefix: string, existing: string) => {
      const have = new Set(existing.trim().split(/\s+/).filter(Boolean))
      for (const e of set) have.add(e)
      return `${prefix}${[...have].join(' ')}`
    })
    if (!found) {
      const inserted = body.replace(
        /idf_component_register\(([\s\S]*?)\)/,
        (m, inner: string) => `idf_component_register(${inner.trimEnd()}\n    PRIV_REQUIRES ${extrasList}\n)`,
      )
      await fs.writeFile(cmakePath, inserted)
    } else {
      await fs.writeFile(cmakePath, updated)
    }
  }
}

interface IdfComponentYml {
  dependencies: Record<string, string | { version?: string; [k: string]: unknown }>
}

/** esp-board-manager version pin for a `board:` product.
 *
 *  A range, not `"*"`: the board YAML schema, the `idf.py bmgr` action that
 *  reads it and the C the action generates are ONE artifact split across the
 *  component and the board packs. `"*"` would let a future major swap the
 *  generated code out from under board definitions written against 0.7 — and
 *  the failure would land at link time in generated sources nobody wrote.
 *  The floor follows the platform's pinned esp-board-manager checkout, which
 *  supplies the `bmgr` action: its generated C must compile against the
 *  component it links. 0.7.6's emits `init_level` on every gpio_ctrl device,
 *  a field 0.7.5 lacks. `~` keeps the two on one minor. */
const BOARD_MANAGER_VERSION = '~0.7.6'

/** esp_video on an ESP32-P4 board whose definition declares a camera.
 *
 *  bmgr's dev_camera pulls esp_video "^2.3.0" and the registry answers with
 *  the newest. From 2.4.0 esp_video switches its MIPI-CSI error-event code on
 *  by IDF version NUMBER (esp_video_caps.h: >= 6.0.3; ISP DPC from >= 6.1.1).
 *  The platform's IDF (master @ e9da155) says 6.2.0 but predates both APIs on
 *  master — CSI error event 24a51e6b (2026-07-13), ISP DPC 30e3df1c
 *  (2026-07-31) — so 2.4.x-2.6.x fail in esp_video_device_common.c
 *  (esp_cam_ctlr_error_event_data_t unknown, no on_error) and every Tab5 / P4
 *  Function EV product's first build failed there. 2.3.0 is the newest
 *  release without that code and compiles on e9da155.
 *
 *  It is decided at MERGE time and wins over a block's own esp_video entry
 *  (`mergeIdfComponents` otherwise keeps the first entry, and the board's come
 *  last): on this IDF any esp_video a P4 camera board pulls must be 2.3.x,
 *  whoever names it. Only a P4 tree gets it — the S31's ESP-Mosaico declares a
 *  camera too, compiles today, and its vision block needs the esp_video it
 *  names. Drop all of it once the platform's IDF is at or past 30e3df1c. */
const P4_ESP_VIDEO_VERSION = '~2.3.0'

/** Packages the board decides even when a block names them too. Only a
 *  board product reaches here: the camera gate names a bmgr Kconfig option,
 *  and in a tree without bmgr an unknown option fails the first configure. */
function boardPinnedComponents(
  chip: string,
  facts: BoardFacts | null,
  rendered: RenderedInstance[],
): Record<string, Record<string, unknown>> {
  if (chip !== 'esp32p4' || !boardDeviceOfType(facts, 'camera')) return {}
  const target = { if: 'target in [esp32p4]' }
  // A block that names esp_video needs it whatever the board's camera is set
  // to, so its pin carries no camera gate; otherwise the gate is bmgr's own,
  // and a product that gen_skips the camera gets nothing.
  const blockNamesIt = rendered.some(r => r.block.idf_components?.['espressif/esp_video'] !== undefined)
  const rules = blockNamesIt
    ? [target]
    : [target, { if: '$CONFIG{ESP_BOARD_DEV_CAMERA_SUPPORT} == True' }]
  return { 'espressif/esp_video': { version: P4_ESP_VIDEO_VERSION, rules } }
}

/** The synthetic contributor a `board:` product gets: the dependency, main's
 *  include + init call, and main's PRIV_REQUIRES entry.
 *
 *  It is shaped as a Block so it rides the same three merge paths every real
 *  block uses rather than adding three special cases. It contributes NO other
 *  slot, so app_driver / app_logic / the framework components cannot see it.
 *
 *  `components/gen_bmgr_codes` (written by `idf.py bmgr`, not by us) is
 *  WHOLE_ARCHIVE and REQUIRES esp_board_manager, so the board's peripherals
 *  and devices are registered whether or not main calls init. The init call is
 *  here so the product actually BRINGS UP that hardware.
 *
 *  The init lands in `board_init`, NOT `main_init`. `main_init` renders after
 *  `app_driver_init()`, so a driver block that fetches a board handle from its
 *  `driver_init` slot would run against a board that does not exist yet — the
 *  whole point of collapsing the driver blocks onto the board (phase 3). The
 *  INCLUDE stays in `main_includes`; only the call moved. */
/** The board pack file that states a board's memory facts. */
const BOARD_SDKCONFIG = 'sdkconfig.defaults.board'

/** The board pack file that lists a board's on-board devices. */
const BOARD_DEVICES = 'board_devices.yaml'

/** The board pack file that lists the buses and rails those devices use. */
const BOARD_PERIPHERALS = 'board_peripherals.yaml'

/** One entry of a board's `board_devices.yaml`.
 *
 *  `name` is what `esp_board_manager_get_device_handle()` is called with, and
 *  `type` is what decides which handle struct comes back. They are usually the
 *  same word (bmgr's canonical names — `ESP_BOARD_DEVICE_NAME_DISPLAY_LCD` is
 *  literally "display_lcd") but they are not the same THING, so a board that
 *  names its panel `display_lcd_0` is matched on type and fetched by name. */
export interface BoardDevice {
  name: string
  type: string
  /** the part on it (`co5300`, `cst9217`, …), as the board declares it */
  chip?: string
  /** the device's `config:` mapping, as the board declares it */
  config?: Record<string, unknown>
  /** the board peripherals it uses (each `peripherals:` entry's `*_name`) */
  peripherals?: string[]
  /** `sub_type:` — the bus a device sits on, where its type has several (a
   *  camera's `dvp` or `csi`) */
  subType?: string
  /** each `peripherals:` entry as written — the name plus its own fields
   *  (an I2C reference's `frequency`) */
  peripheralRefs?: Record<string, unknown>[]
  /** `depends_on:` — devices this one cannot come up without */
  dependsOn?: string[]
}

/** One entry of a board's `board_peripherals.yaml`. */
export interface BoardPeripheral {
  name: string
  type: string
  role?: string
  config?: Record<string, unknown>
}

/** What the engine reads out of a board pack at GENERATION time. */
export interface BoardFacts {
  /** The board's directory inside the pack. */
  dir: string
  /** Flash size in bytes, from CONFIG_ESPTOOLPY_FLASHSIZE_<n>MB. */
  flashBytes: number | null
  /** The symbol that supplied it, for error messages. */
  flashSymbol: string | null
  /** Every key the board's sdkconfig.defaults.board sets. */
  keys: Set<string>
  /** The devices the board definition declares, in file order. */
  devices: BoardDevice[]
  /** The peripherals (buses, rails) the board definition declares. */
  peripherals?: BoardPeripheral[]
}

/** A value from a device's `config:`, by dotted key. */
function deviceConfigValue(dev: BoardDevice, key: string): unknown {
  let cur: unknown = dev.config
  for (const part of key.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** The board's first device of `type`, or null. First rather than "the one":
 *  a board may carry two panels, and the display framework drives one screen —
 *  saying which one it picked (it logs the name) beats refusing to build. */
function boardDeviceOfType(facts: BoardFacts | null, type: string): BoardDevice | null {
  return facts?.devices.find(d => d.type === type) ?? null
}

/** Kconfig CHOICE families a board decides. A choice is spelled as a different
 *  KEY per value (…FLASHSIZE_8MB vs …FLASHSIZE_16MB), so an exact-key filter
 *  cannot see that the product and the board are arguing about one setting.
 *  If the board sets any key under one of these prefixes, every product key
 *  under it is dropped. */
const BOARD_CHOICE_PREFIXES = [
  'CONFIG_ESPTOOLPY_FLASHSIZE_',
  'CONFIG_ESPTOOLPY_FLASHMODE_',
  'CONFIG_ESPTOOLPY_FLASHFREQ_',
  'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_',
  'CONFIG_SPIRAM_MODE_',
  'CONFIG_SPIRAM_SPEED_',
]

/** Kconfig choices a board decides whose members share no prefix with the
 *  symbols beside them: the console's (esp_stdio). A prefix would also take
 *  CONFIG_ESP_CONSOLE_UART_BAUDRATE and the other settings of the same family. */
const BOARD_CHOICE_SETS: readonly (readonly string[])[] = [
  ['CONFIG_ESP_CONSOLE_UART_DEFAULT', 'CONFIG_ESP_CONSOLE_USB_CDC', 'CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG',
    'CONFIG_ESP_CONSOLE_UART_CUSTOM', 'CONFIG_ESP_CONSOLE_NONE'],
  ['CONFIG_ESP_CONSOLE_SECONDARY_NONE', 'CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG'],
]

/** Read a board's memory facts out of its pack.
 *
 *  Pack RESOLUTION is the validator's (`boardsRoot` + `findBoardDir`), so
 *  there is ONE answer to "where do boards live" shared by the `board:`
 *  validation rules, this gate and `scripts/build-product.sh`'s
 *  `ZC_BOARDS_DIR`. A board pack is host content like ESP-IDF: not reachable
 *  means the gates below are SKIPPED, not failed, so a machine (or a Lambda)
 *  with no packs checked out generates exactly what it generated before. */
export async function loadBoardFacts(paths: GeneratorPaths, board: string): Promise<BoardFacts | null> {
  const dir = findBoardDir(boardsRoot({ boardsDir: paths.boardsDir }), board)
  if (!dir) return null
  let text = ''
  try { text = await fs.readFile(path.join(dir, BOARD_SDKCONFIG), 'utf-8') } catch { /* board sets none */ }
  const keys = new Set<string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq > 0) keys.add(line.slice(0, eq).trim())
  }
  let flashBytes: number | null = null
  let flashSymbol: string | null = null
  for (const k of keys) {
    const m = /^CONFIG_ESPTOOLPY_FLASHSIZE_(\d+)MB$/.exec(k)
    if (m) {
      flashBytes = Number(m[1]) * 1024 * 1024
      flashSymbol = `${k}=y`
    }
  }
  // The board's on-board devices. Read here rather than guessed from the
  // board's NAME: "does this board have a panel" is a fact stated in the board
  // definition, and a display adapter generated against a guess would be a
  // product that fetches a handle nothing ever registered.
  const devices: BoardDevice[] = []
  try {
    const doc = parseYaml(await fs.readFile(path.join(dir, BOARD_DEVICES), 'utf-8')) as
      { devices?: unknown } | null
    for (const d of Array.isArray(doc?.devices) ? doc.devices : []) {
      const dev = toBoardDevice(d)
      if (dev) devices.push(dev)
    }
  } catch { /* a board may declare no devices at all */ }
  const boardPeripherals: BoardPeripheral[] = []
  try {
    const doc = parseYaml(await fs.readFile(path.join(dir, BOARD_PERIPHERALS), 'utf-8')) as
      { peripherals?: unknown } | null
    for (const p of Array.isArray(doc?.peripherals) ? doc.peripherals : []) {
      const e = p as Record<string, unknown>
      if (typeof e?.name !== 'string' || typeof e?.type !== 'string') continue
      boardPeripherals.push({
        name: e.name, type: e.type,
        ...(typeof e.role === 'string' ? { role: e.role } : {}),
        ...(e.config && typeof e.config === 'object' ? { config: e.config as Record<string, unknown> } : {}),
      })
    }
  } catch { /* a board may declare no peripherals */ }
  return { dir, flashBytes, flashSymbol, keys, devices, peripherals: boardPeripherals }
}

/** One `board_devices.yaml` entry as the engine reads it, or null when it
 *  names no `name:` and `type:`. A device may state its type via `type:`
 *  (display_lcd, lcd_touch) or, for the simple ones, only via
 *  `chip:`/`sub_type:`. Only `type:` is matched: it is the field bmgr itself
 *  dispatches on. */
export function toBoardDevice(d: unknown): BoardDevice | null {
  const e = d as Record<string, unknown>
  if (typeof e?.name !== 'string' || typeof e?.type !== 'string') return null
  const config = e.config && typeof e.config === 'object' ? e.config as Record<string, unknown> : undefined
  const peripherals: string[] = []
  for (const ref of Array.isArray(e.peripherals) ? e.peripherals : []) {
    for (const [k, v] of Object.entries((ref ?? {}) as Record<string, unknown>)) {
      if (k.endsWith('_name') && typeof v === 'string') peripherals.push(v)
    }
  }
  const refs = (Array.isArray(e.peripherals) ? e.peripherals : [])
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
  return {
    name: e.name,
    type: e.type,
    ...(typeof e.chip === 'string' ? { chip: e.chip } : {}),
    ...(config ? { config } : {}),
    ...(peripherals.length ? { peripherals } : {}),
    ...(typeof e.sub_type === 'string' ? { subType: e.sub_type } : {}),
    ...(refs.length ? { peripheralRefs: refs } : {}),
    ...(e.depends_on !== undefined
      ? { dependsOn: (Array.isArray(e.depends_on) ? e.depends_on : [e.depends_on]).filter((x): x is string => typeof x === 'string') }
      : {}),
  }
}

/** Kconfig keys a framework derives from the board definition, for a board it
 *  has no `sdkconfig.defaults.board.<bmgr board>` for. Per device type the
 *  framework maps (board_device_sdkconfig), the board's first device of that
 *  type picks the entry for its `sub_type` (else `*`); each value is a literal
 *  or `{{path}}` / `{{path ?? fallback}}` resolved against the device. A key
 *  whose path the board does not state, with no fallback, refuses generation
 *  (below), naming the path and the board.
 *
 *  A framework that maps a device type the board does not have refuses: it
 *  would otherwise build against whatever its chip defaults guess, which is
 *  how a camera product came up with another board's pins. */
export function boardDerivedSdkconfig(
  block: Block, bmgrBoard: string, facts: BoardFacts | null,
): Array<[string, string]> {
  const map = block.board_device_sdkconfig
  if (!map || !facts) return []
  const out: Array<[string, string]> = []
  for (const [type, bySub] of Object.entries(map)) {
    const dev = boardDeviceOfType(facts, type)
    if (!dev) {
      throw new Error(
        `${block.id}: board '${bmgrBoard}' declares no ${type} device in its board_devices.yaml, and ` +
        `${block.id} has no sdkconfig.defaults.board.${bmgrBoard} — add the ${type} to the board definition ` +
        `or a profile for the board`)
    }
    const entry = bySub[dev.subType ?? ''] ?? bySub['*']
    if (!entry) {
      throw new Error(
        `${block.id}: board '${bmgrBoard}' has a ${type} on '${dev.subType ?? '(no sub_type)'}', which ` +
        `${block.id} cannot derive (it maps ${Object.keys(bySub).join(', ')})`)
    }
    for (const [key, raw] of Object.entries(entry)) {
      // A YAML boolean literal is a Kconfig bool, as a device-sourced one is.
      const text = typeof raw === 'boolean' ? (raw ? 'y' : 'n') : String(raw)
      const v = renderDeviceValue(text, dev, facts)
      if (typeof v !== 'string') {
        throw new Error(
          `${block.id}: board '${bmgrBoard}''s ${type} '${dev.name}' states no ${v.missing} (for ${key}) — ` +
          `add it to the board definition, or give the key a fallback ({{${v.missing} ?? …}}) in ` +
          `${block.id}'s board_device_sdkconfig`)
      }
      out.push([key, v])
    }
  }
  return out
}

/** One board_device_sdkconfig value: a literal with any number of
 *  `{{path}}` / `{{path ?? fallback}}` in it (a string Kconfig value keeps its
 *  quotes around one). `{ missing }` names the first path the board does not
 *  state that has no fallback. */
function renderDeviceValue(raw: string, dev: BoardDevice, facts: BoardFacts): string | { missing: string } {
  let missing: string | null = null
  const out = raw.replace(/\{\{\s*([\w.]+)\s*(?:\?\?\s*(.*?))?\s*\}\}/g, (_m, expr: string, fallback?: string) => {
    const v = deviceValue(dev, facts, expr)
    if (v === undefined || v === null || typeof v === 'object') {
      if (fallback === undefined && missing === null) missing = expr
      return fallback ?? ''
    }
    if (typeof v === 'boolean') return v ? 'y' : 'n'
    return String(v)
  })
  return missing === null ? out : { missing }
}

/** A dotted path into a board device: `config.*`, `sub_type`, `name`, or
 *  `peripheral.<type>.*` — the peripheral of that type the device references,
 *  its own definition (`config`, `role`) merged with the reference's fields
 *  (`frequency`). */
function deviceValue(dev: BoardDevice, facts: BoardFacts, pathExpr: string): unknown {
  const [head, ...rest] = pathExpr.split('.')
  let cur: unknown
  if (head === 'config') cur = dev.config
  else if (head === 'sub_type') return dev.subType
  else if (head === 'name') return dev.name
  else if (head === 'peripheral') {
    const type = rest.shift()
    for (const ref of dev.peripheralRefs ?? []) {
      const name = Object.entries(ref).find(([k, v]) => k.endsWith('_name') && typeof v === 'string')?.[1] as string | undefined
      const per = name ? facts.peripherals?.find(p => p.name === name) : undefined
      if (per && per.type === type) { cur = { ...per, ...ref }; break }
    }
  } else return undefined
  for (const part of rest) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** Remove, in place, the keys a board already decides. No board (or no
 *  reachable pack) means no change at all — which is what keeps every
 *  boardless product's tree byte-identical. */
function dropBoardOwned(map: Record<string, string>, facts: BoardFacts | null, families: RegExp[] = []): void {
  for (const k of Object.keys(map)) {
    if (boardOwnsKey(k, facts, families)) delete map[k]
  }
}

/** Does the board decide this key — set it itself, or set a member of the
 *  same choice? The one predicate behind dropBoardOwned and the sidecar filter. */
function boardOwnsKey(key: string, facts: BoardFacts | null, families: RegExp[] = []): boolean {
  if (!facts) return false
  if (facts.keys.has(key)) return true
  const family = choiceFamily(key, families)
  if (family && [...facts.keys].some(k => k.startsWith(family))) return true
  if (BOARD_CHOICE_SETS.some(set => set.includes(key) && set.some(k => facts.keys.has(k)))) return true
  return BOARD_CHOICE_PREFIXES.some(p => key.startsWith(p) && [...facts.keys].some(k => k.startsWith(p)))
}

/** Choice families spelled per component rather than fixed, declared by the
 *  blocks whose keys belong to them (`board_choice_prefixes:`): a camera
 *  sensor's default mode, `CONFIG_CAMERA_*_DEFAULT_FMT_`, is one choice per
 *  sensor and interface, so the board's pick and a framework's are the same
 *  setting under different keys. `*` stands for one identifier run. */
export function choiceFamilies(blocks: Block[]): RegExp[] {
  const pats = new Set(blocks.flatMap(b => b.board_choice_prefixes ?? []))
  return [...pats].map(p => new RegExp(`^(${p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('\\w+?')})`))
}

/** Do two keys set the same Kconfig setting: the same key, or members of one
 *  choice (a fixed set, a fixed prefix, or a declared family)? */
function sameChoice(a: string, b: string, families: RegExp[]): boolean {
  if (a === b) return true
  const fa = choiceFamily(a, families)
  if (fa && fa === choiceFamily(b, families)) return true
  if (BOARD_CHOICE_SETS.some(set => set.includes(a) && set.includes(b))) return true
  return BOARD_CHOICE_PREFIXES.some(p => a.startsWith(p) && b.startsWith(p))
}

function choiceFamily(key: string, families: RegExp[]): string | null {
  for (const re of families) {
    const m = re.exec(key)
    if (m) return m[1]
  }
  return null
}

/** The key an sdkconfig line assigns — `CONFIG_X=…` or `# CONFIG_X is not set`
 *  — or null for a comment or blank line. */
function sdkconfigLineKey(line: string): string | null {
  const m = /^\s*(CONFIG_\w+)=/.exec(line) ?? /^\s*#\s*(CONFIG_\w+) is not set\s*$/.exec(line)
  return m ? m[1] : null
}

function asStringMap(o: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(o)) out[k] = String(v)
  return out
}

/** Parse a partition-table size/offset cell: `0x20000`, `1M`, `24K`, `4096`. */
function parseCsvSize(cell: string): number | null {
  const s = cell.trim()
  if (!s) return null
  const m = /^(0x[0-9a-fA-F]+|\d+)([KkMm]?)$/.exec(s)
  if (!m) return null
  const n = m[1].startsWith('0x') ? parseInt(m[1], 16) : parseInt(m[1], 10)
  if (Number.isNaN(n)) return null
  if (m[2].toLowerCase() === 'k') return n * 1024
  if (m[2].toLowerCase() === 'm') return n * 1024 * 1024
  return n
}

/** The last byte a partition table needs — i.e. the smallest flash it fits in.
 *
 *  Offsets may be blank ("place me after the previous one"), which is why this
 *  walks a cursor rather than reading the final row: `nvs_keys`, `otadata` and
 *  `phy_init` are blank in every table here. Blank offsets are aligned the way
 *  gen_esp32part.py aligns them — 64 KB for app partitions, 4 KB for data. */
export function partitionTableEnd(csv: string): number {
  let cursor = 0
  let end = 0
  for (const raw of csv.split('\n')) {
    const line = raw.split('#')[0].trim()
    if (!line) continue
    const cols = line.split(',').map(c => c.trim())
    if (cols.length < 5) continue
    const size = parseCsvSize(cols[4])
    if (size === null) continue
    const align = cols[1] === 'app' ? 0x10000 : 0x1000
    const given = parseCsvSize(cols[3])
    const start = given ?? Math.ceil(cursor / align) * align
    cursor = start + size
    if (cursor > end) end = cursor
  }
  return end
}

function partitionTableFile(paths: CatalogPaths, name: string): string {
  return path.join(childOf(path.join(paths.templatesDir, 'code_blocks', 'partition-tables'), 'partition table', name), 'partitions.csv')
}

/** The bundled partition-table blocks by name — what partitions.ts matches
 *  framework needs against. */
export async function loadPartitionTables(paths: GeneratorPaths): Promise<Map<string, Block>> {
  const out = new Map<string, Block>()
  for (const name of await bundledPartitionTables(paths)) {
    try { out.set(name, await loadBlock(paths, `partition-tables/${name}`)) } catch { /* not a block */ }
  }
  return out
}

/** The bundled partition tables (directories holding a partitions.csv), sorted. */
async function bundledPartitionTables(paths: GeneratorPaths): Promise<string[]> {
  const dir = path.join(paths.templatesDir, 'code_blocks', 'partition-tables')
  let names: string[] = []
  try { names = await fs.readdir(dir) } catch { return [] }
  const out: string[] = []
  for (const n of names.sort()) {
    try { await fs.access(path.join(dir, n, 'partitions.csv')); out.push(n) } catch { /* not a table */ }
  }
  return out
}

/** The bundled table with the most flash that still fits `flashBytes`, or null. */
async function largestFittingTable(paths: GeneratorPaths, flashBytes: number): Promise<string | null> {
  let best: { name: string; end: number } | null = null
  for (const name of await bundledPartitionTables(paths)) {
    let csv = ''
    try { csv = await fs.readFile(partitionTableFile(paths, name), 'utf-8') } catch { continue }
    const end = partitionTableEnd(csv)
    if (end > 0 && end <= flashBytes && (!best || end > best.end)) best = { name, end }
  }
  return best?.name ?? null
}

function mib(bytes: number): string {
  const m = bytes / (1024 * 1024)
  return `${Number.isInteger(m) ? m : m.toFixed(2)} MB`
}

/* ── the board as a display CONTRIBUTOR ──────────────────────────────────
 *
 *  A panel soldered to a board is on-board hardware like any other: the board
 *  definition describes it, `esp_board_manager_init()` brings it up, and a
 *  handle for it is sitting there before `app_driver_init()` runs. What the
 *  display framework needs is not another `esp_lcd_*` bring-up — it is the
 *  panel handle bound to LVGL.
 *
 *  So when the board declares a `display_lcd` device, the BOARD contributes
 *  the display framework's `display_node_init` (and the touch registration,
 *  when it declares an `lcd_touch` too). That is the whole adapter: fetch,
 *  bind, log. `drivers/display_co5300_qspi` on the ESP-Mosaico existed only
 *  because framework blocks carry no `cfg:`, and it re-stated fifteen GPIO
 *  numbers the board already knows.
 *
 *  Why the board and not a `drivers/display_board` adapter block: a product
 *  should not have to name a block to use hardware that is already on its
 *  board. The board is where "this device exists" is stated, so it is where
 *  the binding belongs — and a product that changes board changes its panel
 *  with no product.yml edit at all.
 *
 *  This is generated from the board's own YAML (`board_devices.yaml`) and
 *  from nothing else. Pack unreachable → no adapter, and the display
 *  framework's existing "no display panel block in this product" failure is
 *  what the user sees, loudly, rather than a tree that silently has no screen.
 */

/** What a cards tree keeps of the display block's fonts/: the weights its
 *  CMakeLists embeds for app_display_font(), the icon fonts it embeds for
 *  app_display_icon_font(), and their licences. */
const CARDS_FONT_FILES = new Set([
  'Outfit-Regular.ttf', 'Outfit-Light.ttf', 'OFL-Outfit.txt',
  'MaterialSymbols-Outlined.ttf', 'MaterialSymbols-Filled.ttf', 'LICENSE-MaterialSymbols.txt',
])

/** Panel controllers that only accept a draw window on a pixel grid: X start
 *  and width on 4 pixels, Y on 2. Handed an unaligned edge, they snap the
 *  window while the host still streams LVGL's unsnapped width, so each row
 *  lands further over than the last: text comes out slanted, on whichever
 *  refresh happens to dirty an unaligned area. An LVGL rounder keeps every
 *  flush on the grid. co5300: the ESP-Mosaico panel — a 2-pixel rounder cured
 *  the slant on hardware (2026-10); the Mosaico BSP and GSP's presenter
 *  (display-scene.ts ALIGN4_PANELS) align X and width to 4, so the LVGL path
 *  does the same (2026-12). sh8601: the waveshare/esp_lcd_sh8601 README asks
 *  for an even window, which the 4-pixel one satisfies. */
const ALIGNED_AREA_PANELS = new Set(['co5300', 'sh8601'])

const BOARD_LCD_ROUNDER = `/* The panel's size, set before the display is added: the rounder must not run
 * past the edge of a panel whose width is not a multiple of 4 (466 on the
 * round smart-watch modules), where x2 |= 3 would reach 467. */
static int32_t board_lcd_cols = 0;
static int32_t board_lcd_rows = 0;

static void board_lcd_round_window(lv_area_t *area)
{
    area->x1 &= ~3;
    area->x2 |= 3;
    area->y1 &= ~1;
    area->y2 |= 1;
    if (board_lcd_cols > 0 && area->x2 >= board_lcd_cols) area->x2 = board_lcd_cols - 1;
    if (board_lcd_rows > 0 && area->y2 >= board_lcd_rows) area->y2 = board_lcd_rows - 1;
}`

/** The LVGL binding for a board-provided panel, as `display_node_init` code.
 *  `s_disp`, `TAG` and the LVGL port are all in scope — this renders inside
 *  app_display.cpp's display_setup_task, after `lvgl_port_init()`.
 *  `evenAreas` wires BOARD_LCD_ROUNDER, which the caller emits as a static. */
function boardDisplayNodeInit(board: string, lcd: BoardDevice, touch: BoardDevice | null, evenAreas: boolean): string {
  const panel = `{
    /* The '${board}' board defines this panel ('${lcd.name}'), so
     * esp_board_manager_init() has already brought it up — bus, panel IO,
     * reset, mirror/swap and disp_on. All that is left is to hand LVGL the
     * handles. No pins appear here on purpose: they are the board's. */
    void *board_lcd = NULL;
    dev_display_lcd_config_t *board_lcd_cfg = NULL;
    if (esp_board_manager_get_device_handle("${lcd.name}", &board_lcd) != ESP_OK ||
        esp_board_manager_get_device_config("${lcd.name}", (void **)&board_lcd_cfg) != ESP_OK ||
        board_lcd == NULL || board_lcd_cfg == NULL) {
        ESP_LOGE(TAG, "board '${board}' declares '${lcd.name}' but it has no handle");
    } else {
        dev_display_lcd_handles_t *board_lcd_h = (dev_display_lcd_handles_t *)board_lcd;
        /* Serial-ish panels (SPI/QSPI, i80, parlio) are pushed pixel by pixel
         * out of an LVGL buffer, so they need a DMA-capable partial buffer and
         * the RGB565 byte swap. RGB and DSI panels own their frame buffer and
         * need neither. */
        const bool board_lcd_serial =
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_SPI) == 0 ||
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_I80) == 0 ||
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_PARLIO) == 0;
        lvgl_port_display_cfg_t board_disp_cfg = {};
        board_disp_cfg.io_handle = board_lcd_h->io_handle;
        board_disp_cfg.panel_handle = board_lcd_h->panel_handle;
        board_disp_cfg.buffer_size = (uint32_t)board_lcd_cfg->lcd_width * 40;
        board_disp_cfg.double_buffer = true;
        board_disp_cfg.hres = board_lcd_cfg->lcd_width;
        board_disp_cfg.vres = board_lcd_cfg->lcd_height;
        /* The LVGL port re-applies this orientation to the panel when it adds
         * the display, so it has to be the board's: left at zero it undid the
         * mirror/swap the board manager had just set. */
        board_disp_cfg.rotation.swap_xy = board_lcd_cfg->swap_xy;
        board_disp_cfg.rotation.mirror_x = board_lcd_cfg->mirror_x;
        board_disp_cfg.rotation.mirror_y = board_lcd_cfg->mirror_y;
        board_disp_cfg.color_format =
            (board_lcd_cfg->frame_format == DEV_DISPLAY_LCD_FRAME_FORMAT_RGB888 ||
             board_lcd_cfg->frame_format == DEV_DISPLAY_LCD_FRAME_FORMAT_BGR888)
                ? LV_COLOR_FORMAT_RGB888
                : LV_COLOR_FORMAT_RGB565;
        board_disp_cfg.flags.swap_bytes = board_lcd_serial ? 1 : 0;
#if CONFIG_SPIRAM && SOC_PSRAM_DMA_CAPABLE
        /* The two partial buffers (2 x 40 lines: 77 KB at 480 px wide) come
         * out of PSRAM on a chip that can DMA from it. With Wi-Fi, BLE and
         * Matter up, the internal DMA heap's largest free block on the
         * ESP-Mosaico was 31 KB (2026-12-07): the allocation failed and the
         * panel stayed dark. */
        board_disp_cfg.flags.buff_spiram = board_lcd_serial ? 1 : 0;
#else
        board_disp_cfg.flags.buff_dma = board_lcd_serial ? 1 : 0;
#endif${evenAreas ? `
        board_lcd_cols = board_lcd_cfg->lcd_width;
        board_lcd_rows = board_lcd_cfg->lcd_height;
        board_disp_cfg.rounder_cb = board_lcd_round_window;` : ''}
        /* Each kind of panel has its own LVGL binding. The plain one asserts a
         * panel IO handle and waits on that IO's "frame sent" callback: an RGB
         * panel has no IO handle (the board manager leaves it NULL), so it
         * aborted at boot, and a DSI panel's command IO never reports a frame,
         * so its screen froze after the first one (lvglui-mx2k8rss on the
         * ESP32-S31-Korvo-1). RGB and DSI panels are bound through their own
         * calls, guarded as the board manager guards them. */
#if CONFIG_ESP_BOARD_DEV_DISPLAY_LCD_SUB_RGB_SUPPORT || CONFIG_ESP_BOARD_DEV_DISPLAY_LCD_SUB_RGB_3WIRE_SPI_SUPPORT
        if (strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_RGB) == 0 ||
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_RGB_3WIRE_SPI) == 0) {
            lvgl_port_display_rgb_cfg_t board_rgb_cfg = {};
            board_rgb_cfg.flags.bb_mode = false;
            board_rgb_cfg.flags.avoid_tearing = false;
            s_disp = lvgl_port_add_disp_rgb(&board_disp_cfg, &board_rgb_cfg);
        } else
#endif
#if CONFIG_ESP_BOARD_DEV_DISPLAY_LCD_SUB_DSI_SUPPORT
        if (strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_DSI) == 0) {
            lvgl_port_display_dsi_cfg_t board_dsi_cfg = {};
            board_dsi_cfg.flags.avoid_tearing = false;
            s_disp = lvgl_port_add_disp_dsi(&board_disp_cfg, &board_dsi_cfg);
        } else
#endif
        {
            s_disp = lvgl_port_add_disp(&board_disp_cfg);
        }
        ESP_LOGI(TAG, "Panel '${lcd.name}' from board '${board}': %s %dx%d",
                 board_lcd_cfg->chip, board_lcd_cfg->lcd_width, board_lcd_cfg->lcd_height);
    }
}`
  if (!touch) return panel
  return `${panel}

{
    /* Touch from the same board definition ('${touch.name}'). Registered
     * against the panel above, so a panel that failed to bind takes the touch
     * with it rather than registering an input device pointing at nothing. */
    void *board_touch = NULL;
    if (s_disp == NULL) {
        ESP_LOGW(TAG, "no display — skipping board touch '${touch.name}'");
    } else if (esp_board_manager_get_device_handle("${touch.name}", &board_touch) != ESP_OK ||
               board_touch == NULL) {
        ESP_LOGE(TAG, "board '${board}' declares '${touch.name}' but it has no handle");
    } else {
        dev_lcd_touch_handles_t *board_touch_h = (dev_lcd_touch_handles_t *)board_touch;
        lvgl_port_touch_cfg_t board_touch_cfg = {};
        board_touch_cfg.disp = s_disp;
        board_touch_cfg.handle = board_touch_h->touch_handle;
        if (lvgl_port_add_touch(&board_touch_cfg) == NULL) {
            ESP_LOGE(TAG, "board touch '${touch.name}': registration failed");
        } else {
            ESP_LOGI(TAG, "Touch '${touch.name}' from board '${board}'");
        }
    }
}`
}

/** The frame-route pump's start, as a logic_start contribution: it runs from
 *  zc_behaviors_start(), after zc_behaviors_init() and app_logic_init(), so
 *  every source and sink — framework or block — is set up before a pump asks
 *  it for a frame. app_main is untouched by routing. */
function framesRendered(routes: ResolvedRoute[]): RenderedInstance {
  return {
    block: {
      id: 'frame_routes',
      kind: 'behavior',
      description: `${routes.length} frame route(s)`,
      cmake_priv_requires: { app_logic: ['app_frames'] },
    },
    prefix: '',
    cfg: {},
    slots: {
      logic_includes: '#include "app_frames.h"',
      logic_start: '/* template.yaml frame_routes: one pump task per route. */\napp_frames_start();',
    },
  }
}

/** A frame_sink size or rate: a C expression (a number, or a template
 *  rendered with the sink's cfg — `{{cfg.width}}`, `{{prefix}}_FPS`). Empty =
 *  0, no preference. */
function sinkExpr(value: unknown, end: RouteEnd): string {
  if (value === undefined || value === null || value === '') return '0'
  return substitute(String(value), { cfg: end.cfg ?? {}, prefix: end.prefix, prefix_lc: end.prefix.toLowerCase() }).trim() || '0'
}

/**
 * components/app_frames — one pump task per route. It opens the source asking
 * for the negotiated format at the sink's size and rate, then hands each frame
 * to the sink's show function and gives it back. A sink with an `active`
 * function is asked before every pull; while it answers false the pump pulls
 * nothing and tells the source (set_active), so a camera stream nobody records
 * gives the camera back.
 */
function genAppFrames(routes: ResolvedRoute[]): { cmake: string; header: string; source: string } {
  const render = (text: string, end: RouteEnd) =>
    substitute(text, { cfg: end.cfg ?? {}, prefix: end.prefix, prefix_lc: end.prefix.toLowerCase() })
  const headers = new Set<string>()
  const components = new Set<string>(['app_config'])
  const rows: string[] = []
  for (const { route, from, to, format } of routes) {
    const src = from.block.frame_source!
    const sink = to.block.frame_sink!
    headers.add(render(src.header, from))
    headers.add(render(sink.header, to))
    components.add(render(src.component, from))
    components.add(render(sink.component, to))
    const fps = route.fps !== undefined ? String(route.fps) : sinkExpr(sink.fps, to)
    const active = sink.active ? render(sink.active, to) : 'NULL'
    rows.push(
      `    { "${route.from} -> ${route.to}", &${render(src.symbol, from)}, ${render(sink.show, to)}, ${active},\n` +
      `      { APP_FRAME_${format.toUpperCase()}, (uint16_t)(${sinkExpr(sink.width, to)}), ` +
      `(uint16_t)(${sinkExpr(sink.height, to)}), (uint8_t)(${fps}), "${route.from} -> ${route.to}" } },`)
  }
  const cmake = `# GENERATED from the product's frame_routes: — see app_frames.cpp.
idf_component_register(
    SRCS "app_frames.cpp"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES ${[...components].join(' ')}
)
`
  const header = `#pragma once

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Start one pump task per frame route. Never blocks; a route whose source
 *  is not ready yet keeps retrying it, and says so once. */
void app_frames_start(void);

#ifdef __cplusplus
}
#endif
`
  const source = `/*
 * GENERATED from the product's frame_routes: — do not edit; change the routes.
 *
 * Each route pulls frames from a source (an app_frame_source_t) and hands them
 * to a sink's show function (app_frame.h has the contract). The source is
 * asked for the format, size and rate the sink wants, so a source that
 * converts in hardware does the work once, before the frame reaches the sink.
 */
#include "app_frames.h"
#include "app_frame.h"
#include "app_config.h"
${[...headers].filter(h => h !== 'app_config.h').map(h => `#include "${h}"`).join('\n')}

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <esp_log.h>

static const char *TAG = "app_frames";

typedef struct {
    const char               *name;
    const app_frame_source_t *source;
    app_frame_show_fn         show;
    app_frame_active_fn       active;   /* NULL = always wants frames */
    app_frame_want_t          want;
} zc_frame_route_t;

static const zc_frame_route_t s_routes[] = {
${rows.join('\n')}
};

static void zc_frame_route_task(void *arg)
{
    const zc_frame_route_t *r = (const zc_frame_route_t *)arg;
    void *h = NULL;
    /* A source may come up after the route starts (a camera still probing its
     * sensor): opening is retried every second, and the refusal logged once. */
    esp_err_t err;
    bool open_refused = false;
    while ((err = r->source->open(&r->want, &h)) != ESP_OK) {
        if (!open_refused) {
            ESP_LOGW(TAG, "%s: the source refused to open (%s) — retrying",
                     r->name, esp_err_to_name(err));
            open_refused = true;
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
    ESP_LOGI(TAG, "%s: format %d, %ux%u, %u fps", r->name, (int)r->want.format,
             r->want.width, r->want.height, r->want.fps);
    /* on: what the source was last told and accepted. A refused change (the
     * camera failed to start) is retried, and logged once until it succeeds. */
    bool on = false;
    bool first = true;
    bool refused = false;
    for (;;) {
        const bool want = r->active ? r->active() : true;
        if (first || want != on) {
            esp_err_t set_err = r->source->set_active ? r->source->set_active(h, want) : ESP_OK;
            if (set_err != ESP_OK) {
                if (!refused) {
                    ESP_LOGW(TAG, "%s: the source refused to %s (%s) — retrying", r->name,
                             want ? "start" : "stop", esp_err_to_name(set_err));
                }
                refused = true;
                vTaskDelay(pdMS_TO_TICKS(1000));
                continue;
            }
            refused = false;
            first = false;
            on = want;
        }
        if (!on) {
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        app_frame_t frame = {};
        err = r->source->acquire(h, &frame, 500);
        if (err == ESP_ERR_TIMEOUT) {
            continue;
        }
        if (err != ESP_OK) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        /* A sink that is not ready yet (its screen still coming up) refuses
         * the frame; the next one is tried. */
        (void)r->show(&frame);
        r->source->release(h, &frame);
    }
}

/* 8 KB: the first set_active or acquire can start the camera on this task —
 * sensor probe, ISP and encoder setup — the path webrtc's boot task also
 * gives 8 KB. */
void app_frames_start(void)
{
    for (size_t i = 0; i < sizeof(s_routes) / sizeof(s_routes[0]); i++) {
        if (xTaskCreate(zc_frame_route_task, "zc_route", 8192, (void *)&s_routes[i], 4, NULL) != pdPASS) {
            ESP_LOGE(TAG, "%s: no memory for its task", s_routes[i].name);
        }
    }
}
`
  return { cmake, header, source }
}

/** The esp_display_present binding for a board-provided panel, as
 *  `present_node_init` code for scene mode: fills `s_target` (and `s_touch`)
 *  in app_display.cpp's display_setup_task. Serial panels (SPI/QSPI, i80,
 *  parlio) are PANEL_IO targets with swapped RGB565 bytes; RGB and DSI panels
 *  own their frame buffers and present through their own target kinds. */
function boardPresentNodeInit(board: string, lcd: BoardDevice, touch: BoardDevice | null): string {
  const panel = `{
    /* The '${board}' board defines this panel ('${lcd.name}'): the board
     * manager brought it up, so GSP only needs its handles. No pins here. */
    void *board_lcd = NULL;
    dev_display_lcd_config_t *board_lcd_cfg = NULL;
    if (esp_board_manager_get_device_handle("${lcd.name}", &board_lcd) != ESP_OK ||
        esp_board_manager_get_device_config("${lcd.name}", (void **)&board_lcd_cfg) != ESP_OK ||
        board_lcd == NULL || board_lcd_cfg == NULL) {
        ESP_LOGE(TAG, "board '${board}' declares '${lcd.name}' but it has no handle");
    } else {
        dev_display_lcd_handles_t *board_lcd_h = (dev_display_lcd_handles_t *)board_lcd;
        const bool board_lcd_serial =
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_SPI) == 0 ||
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_I80) == 0 ||
            strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_PARLIO) == 0;
        const bool board_lcd_dsi = strcmp(board_lcd_cfg->sub_type, ESP_BOARD_DEVICE_LCD_SUB_TYPE_DSI) == 0;
        s_target.hw.panel = board_lcd_h->panel_handle;
        s_target.hw.io = board_lcd_h->io_handle;
        s_target.hw.panel_type = board_lcd_serial ? ESP_DISPLAY_PRESENT_PANEL_IO
                               : board_lcd_dsi ? ESP_DISPLAY_PRESENT_PANEL_MIPI_DSI
                               : ESP_DISPLAY_PRESENT_PANEL_RGB;
        s_target.hw.input_pixel_format =
            (board_lcd_cfg->frame_format == DEV_DISPLAY_LCD_FRAME_FORMAT_RGB888 ||
             board_lcd_cfg->frame_format == DEV_DISPLAY_LCD_FRAME_FORMAT_BGR888)
                ? ESP_DISPLAY_PRESENT_PIXEL_FORMAT_RGB888
                : ESP_DISPLAY_PRESENT_PIXEL_FORMAT_RGB565;
        s_target.hw.rotation = ESP_DISPLAY_PRESENT_ROTATE_0;
        s_target.hw.swap_bytes = board_lcd_serial;
        s_target.hw.te_enabled = false;
        s_target.hw.te_sync = ESP_DISPLAY_PRESENT_TE_SYNC_DISABLED();
        s_target.fb.mode = ESP_DISPLAY_PRESENT_MODE_AUTO;
        s_have_panel = true;
        ESP_LOGI(TAG, "Panel '${lcd.name}' from board '${board}': %s %dx%d (GSP)",
                 board_lcd_cfg->chip, board_lcd_cfg->lcd_width, board_lcd_cfg->lcd_height);
    }
}`
  if (!touch) return panel
  return `${panel}

{
    /* Touch from the same board definition ('${touch.name}'), handed to GSP
     * with the panel; a panel that failed to bind takes the touch with it. */
    void *board_touch = NULL;
    if (!s_have_panel) {
        ESP_LOGW(TAG, "no display — skipping board touch '${touch.name}'");
    } else if (esp_board_manager_get_device_handle("${touch.name}", &board_touch) != ESP_OK ||
               board_touch == NULL) {
        ESP_LOGE(TAG, "board '${board}' declares '${touch.name}' but it has no handle");
    } else {
        s_touch = ((dev_lcd_touch_handles_t *)board_touch)->touch_handle;
        ESP_LOGI(TAG, "Touch '${touch.name}' from board '${board}' (GSP)");
    }
}`
}

function boardRendered(board: string, facts: BoardFacts | null): RenderedInstance {
  const lcd = boardDeviceOfType(facts, 'display_lcd')
  const touch = boardDeviceOfType(facts, 'lcd_touch')
  const slots: Record<string, string> = {
    main_includes: '#include "esp_board_manager.h"',
    board_init: `/* On-board hardware from the '${board}' board definition — before the\n   drivers, which may ask the board for a handle. */\nESP_ERROR_CHECK(esp_board_manager_init());`,
  }
  const cmake: Record<string, string[]> = { main: ['espressif__esp_board_manager'] }
  if (lcd) {
    slots.display_includes = [
      '#include <string.h>',
      '#include <sdkconfig.h>',
      '#include <soc/soc_caps.h>',
      '#include "esp_board_manager.h"',
      '#include "dev_display_lcd.h"',
      ...(touch ? ['#include "dev_lcd_touch.h"'] : []),
    ].join('\n')
    const evenAreas = ALIGNED_AREA_PANELS.has((lcd.chip ?? '').toLowerCase())
    if (evenAreas) slots.display_statics = BOARD_LCD_ROUNDER
    slots.display_node_init = boardDisplayNodeInit(board, lcd, touch, evenAreas)
    // The same panel for `ui: scene`: handed to esp_display_present (GSP's
    // presenter) instead of to the LVGL port. Only the one the mode selects
    // is rendered (display.ts), so both ride on one contributor.
    slots.present_includes = slots.display_includes
    slots.present_node_init = boardPresentNodeInit(board, lcd, touch)
    cmake.app_display = ['espressif__esp_board_manager']
  }
  return {
    block: {
      id: `_board/${board}`,
      kind: 'framework',
      description: `esp-board-manager board '${board}'`,
      idf_components: { 'espressif/esp_board_manager': BOARD_MANAGER_VERSION },
      cmake_priv_requires: cmake,
    },
    prefix: 'BOARD',
    cfg: {},
    slots,
  }
}

/* ── the amend overlay: a product's EXTERNAL wiring, as a board patch ─────
 *
 *  A board definition describes what is soldered to the board. Everything the
 *  user wired themselves is the product's own business — and today nothing
 *  reconciles the two, so a product can put a relay on the pin the board
 *  already drives an LED with and both halves are individually correct.
 *
 *  esp-board-manager's amend mechanism is exactly the missing join: a
 *  manifest plus YAML fragments, applied with `idf.py bmgr -b <board> -a
 *  <dir>`, merged into the board's own peripherals/devices before code
 *  generation. Once a product's external parts are in there, bmgr's IO
 *  conflict check sees product pins and board pins as one set, and
 *  `gen_board_metadata.yaml` — the thing everything downstream should be
 *  asking "which pins are free" — is finally telling the whole truth.
 *
 *  What lands here is DECLARED by blocks (`bmgr:` in block.yml), never
 *  inferred. See BmgrMapping in types.ts for why. */

/** Directory the amend is written into, relative to the generated tree. */
export const AMEND_DIR = 'board_amend'
/** bmgr requires this exact manifest name in the amend directory. */
const AMEND_MANIFEST = 'board_amend.yaml'
/** The one fragment the manifest applies. A single file, not one per block:
 *  `apply:` is an ordered override list, and N per-block files would make the
 *  merge order — hence which of two blocks claiming a pin wins — depend on
 *  instance order in product.yml. One fragment has no such order to get wrong;
 *  a duplicate name is a generation error below instead. */
const AMEND_FRAGMENT = 'zerocode_parts.yaml'

/** The amend's own sdkconfig defaults — bmgr appends a file of exactly this
 *  name after the board's sdkconfig.defaults.board. */
const AMEND_SDKCONFIG = 'sdkconfig.defaults.board'

/** A framework's per-chip keys that beat the board definition's — see generate(). */
const OVER_BOARD = 'sdkconfig.over_board'

/** Reserved key marking a bmgr fragment as a SHARED resource — see the
 *  shared-key note on BmgrMapping.peripherals. Stripped before emission: bmgr
 *  never sees it, and a board YAML carrying it would be a schema error. */
export const SHARED_KEY = 'shared_key'

/** Every path at which two resolved fragments differ, as `path: a vs b`.
 *  The point of the shared mechanism is that "one bus, two opinions" is named
 *  rather than resolved, so the error has to say WHICH field disagrees —
 *  "these two are different" sends the author back to diff two YAML blobs by
 *  eye, which is how the wrong one gets picked. */
function yamlDiff(a: unknown, b: unknown, at = ''): string[] {
  const isMap = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (isMap(a) && isMap(b)) {
    const am = a as Record<string, unknown>
    const bm = b as Record<string, unknown>
    const keys = [...new Set([...Object.keys(am), ...Object.keys(bm)])].sort()
    return keys.flatMap(k => yamlDiff(am[k], bm[k], at ? `${at}.${k}` : k))
  }
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  const show = (v: unknown) => (v === undefined ? '(absent)' : JSON.stringify(v))
  return [`${at || '(value)'}: ${show(a)} vs ${show(b)}`]
}

export interface BoardAmend {
  /** board_amend.yaml — the manifest bmgr reads. */
  manifest: string
  /** The parts fragment it applies, when the product wires any. */
  fragment: string | null
  /** The sdkconfig.defaults.board it applies, when a framework's keys must beat
   *  the board's own. */
  sdkconfig: string | null
}

/** Substitute `{{…}}` through an arbitrary YAML value, PRESERVING TYPE.
 *
 *  `substitute` is string-in/string-out, which is right for C slots and wrong
 *  here: bmgr's schema is typed, and `pin: "4"` is not `pin: 4`. So a value
 *  that is nothing but one placeholder resolves to the looked-up value itself
 *  (a number stays a number); anything else is ordinary string interpolation,
 *  which is what `gpio_{{prefix_lc}}_relay` needs. */
function substituteValue(node: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof node === 'string') {
    const whole = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(node)
    if (whole) {
      const value = lookupSoft(whole[1], ctx)
      if (value === undefined) throw new Error(`unresolved placeholder: {{${whole[1]}}}`)
      return value
    }
    return substitute(node, ctx)
  }
  if (Array.isArray(node)) return node.map(n => substituteValue(n, ctx))
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[substitute(k, ctx)] = substituteValue(v, ctx)
    }
    return out
  }
  return node
}

/** What the board manager must NOT bring up, because a framework drives that
 *  hardware itself (`drives_board_devices:` — vision's camera, webrtc's
 *  microphone, both through the board's BSP).
 *
 *  esp_board_manager_init() initialises every peripheral and every device the
 *  board declares. A framework that brings the same camera up through its own
 *  BSP then finds the sensor's I2C bus taken (the second i2c_new_master_bus on
 *  those pins fails) or esp_video already registered, and the camera never
 *  starts — a product that builds, flashes and streams nothing. So the board's
 *  devices of a driven type are skipped (`gen_skip`), and with them every
 *  device that shares a bus with one (a touch panel on the camera's I2C)
 *  unless the product binds that device itself; then every
 *  peripheral no remaining device uses. Empty when no framework drives a
 *  board device, which keeps every other board product's amend unchanged. */
export function boardDeviceSkips(
  frameworks: RenderedInstance[],
  instances: RenderedInstance[],
  facts: BoardFacts | null,
  /** Frameworks that SHARE the board's buses for what they drive (their
   *  settings derived from the board definition, the bus handed over by the
   *  board manager): their devices are skipped alone. */
  sharing: Set<string> = new Set(),
): { devices: string[]; peripherals: string[] } {
  const driven = new Set(frameworks.flatMap(r => r.block.drives_board_devices ?? []))
  if (!facts || driven.size === 0) return { devices: [], peripherals: [] }
  const shared = new Set(frameworks.filter(r => sharing.has(r.block.id)).flatMap(r => r.block.drives_board_devices ?? []))
  // Devices the product binds by name (a block's `device_param`) stay.
  const bound = new Set<string>()
  for (const r of instances) {
    const param = r.block.bmgr?.device_param
    if (param && r.cfg[param] !== undefined) bound.add(String(r.cfg[param]))
  }
  const skip = new Set(facts.devices.filter(d => driven.has(d.type) && !bound.has(d.name)).map(d => d.name))
  // A framework driving a device through its own BSP brings up everything that
  // device uses — its bus AND its power rail (a BSP may enable the camera's
  // LDO itself) — so every device sharing one of those goes with it. A
  // framework sharing through the board manager takes only the device.
  const busesOfSkipped = new Set(facts.devices
    .filter(d => skip.has(d.name) && !shared.has(d.type))
    .flatMap(d => d.peripherals ?? []))
  for (const d of facts.devices) {
    if (!skip.has(d.name) && !bound.has(d.name) && (d.peripherals ?? []).some(p => busesOfSkipped.has(p))) {
      skip.add(d.name)
    }
  }
  // A device that depends on a skipped one cannot come up either; the board
  // manager refuses a dangling depends_on at generation.
  for (let grew = true; grew;) {
    grew = false
    for (const d of facts.devices) {
      if (!skip.has(d.name) && (d.dependsOn ?? []).some(n => skip.has(n))) { skip.add(d.name); grew = true }
    }
  }
  const stillUsed = new Set(facts.devices.filter(d => !skip.has(d.name)).flatMap(d => d.peripherals ?? []))
  // A device a framework shares the board manager's buses for keeps them up
  // even when nothing else uses them: the framework is handed that bus (or
  // relies on that power rail) at run time.
  const freed = new Set(facts.devices.filter(d => skip.has(d.name) && !shared.has(d.type)).flatMap(d => d.peripherals ?? []))
  const peripherals = [...freed].filter(p => !stillUsed.has(p))
  return { devices: [...skip], peripherals }
}

/** Hardware the PRODUCT wires for a framework to drive: an instance block whose
 *  `bmgr.devices` declares a device of a type a selected framework drives
 *  (`drives_board_devices` — vision's camera on a custom or module board). Each
 *  such device, with the peripherals the same instance adds, is read exactly as
 *  a board definition's would be, so the framework configures itself from it
 *  (board_device_sdkconfig) as from an on-board one. The device itself never
 *  reaches the amend: the framework brings it up, as it does a board's own. */
export function wiredBoardDevices(
  instances: RenderedInstance[],
  frameworks: RenderedInstance[],
): { devices: BoardDevice[]; peripherals: BoardPeripheral[]; from: string[] } {
  const driven = new Set(frameworks.flatMap(r => r.block.drives_board_devices ?? []))
  const devices: BoardDevice[] = []
  const peripherals: BoardPeripheral[] = []
  /** The instance each device came from, by index. */
  const from: string[] = []
  if (driven.size === 0) return { devices, peripherals, from }
  for (const r of instances) {
    const map = r.block.bmgr
    if (!map || r.bmgrFallback) continue
    const ctx = { cfg: r.cfg, prefix: r.prefix, prefix_lc: r.prefix.toLowerCase() }
    const own = (map.devices ?? [])
      .map(e => toBoardDevice(substituteValue(e, ctx)))
      .filter((d): d is BoardDevice => !!d && driven.has(d.type))
    if (own.length === 0) continue
    for (const d of own) {
      devices.push(d)
      from.push(`${r.block.id}${r.prefix ? ` (prefix=${r.prefix})` : ''}`)
    }
    for (const e of map.peripherals ?? []) {
      const p = substituteValue(e, ctx) as Record<string, unknown>
      if (typeof p?.name !== 'string' || typeof p?.type !== 'string') continue
      peripherals.push({
        name: p.name, type: p.type,
        ...(typeof p.role === 'string' ? { role: p.role } : {}),
        ...(p.config && typeof p.config === 'object' ? { config: p.config as Record<string, unknown> } : {}),
      })
    }
  }
  return { devices, peripherals, from }
}

/** Why the devices a product wires (wiredBoardDevices) cannot stand: none on a
 *  product with no board (nothing would bring the bus up), one per type, and
 *  none of a type the board already carries. */
export function wiredDeviceConflicts(
  wired: { devices: BoardDevice[]; from: string[] },
  bmgrBoard: string | null,
  boardDevices: BoardDevice[] | null,
): string[] {
  const out: string[] = []
  const seen = new Map<string, string>()
  wired.devices.forEach((d, i) => {
    const where = wired.from[i]
    if (!bmgrBoard) {
      out.push(`${where} wires a ${d.type} to the board, and the product names no board — ` +
        `give it one (the chip's <chip>_module board for a custom board)`)
      return
    }
    const onBoard = boardDevices?.find(b => b.type === d.type)
    if (onBoard) {
      out.push(`${where} wires a ${d.type}, and board '${bmgrBoard}' already has one ('${onBoard.name}') — ` +
        `drop it; the board's own ${d.type} is used`)
    }
    const prior = seen.get(d.type)
    if (prior) out.push(`${prior} and ${where} both wire a ${d.type}; a product has one`)
    else seen.set(d.type, where)
  })
  return out
}

/** What a product needs from the board that a framework's skips took away —
 *  each builds and boots with the hardware silently dead, so generation refuses
 *  it, naming who has the device and why:
 *   - a framework needs a board device type (needs_board_devices), and every
 *     device of that type went with another framework's BSP;
 *   - an instance steps aside for a board device of its type (bmgr.provided_by)
 *     that was skipped, so nothing would drive it;
 *   - an instance binds (device_param) a device that shares a peripheral with
 *     one a framework's BSP drives: two owners of one bus. */
export function boardSkipConflicts(
  product: Product,
  instances: RenderedInstance[],
  facts: BoardFacts | null,
  skipped: string[],
  sharing: Set<string>,
  frameworks: RenderedInstance[],
): string[] {
  if (!facts || skipped.length === 0) return []
  const out: string[] = []
  const owner = (type: string) =>
    frameworks.find(r => (r.block.drives_board_devices ?? []).includes(type))?.block.id
  const bspDriven = facts.devices.filter(d => skipped.includes(d.name) && owner(d.type) && !sharing.has(owner(d.type)!))
  const why = (d: BoardDevice) => {
    const direct = owner(d.type)
    if (direct) return `${direct} drives it itself`
    const via = bspDriven.find(o => (o.peripherals ?? []).some(p => (d.peripherals ?? []).includes(p)))
    const shared = via && (via.peripherals ?? []).find(p => (d.peripherals ?? []).includes(p))
    return via ? `it shares ${shared} with the ${via.name}, which ${owner(via.type)} brings up through its BSP`
      : 'it depends on a device that was left out'
  }
  const left = facts.devices.filter(d => skipped.includes(d.name))
  for (const r of frameworks) {
    for (const type of r.block.needs_board_devices ?? []) {
      const dev = left.find(d => d.type === type)
      if (dev && !facts.devices.some(d => d.type === type && !skipped.includes(d.name))) {
        out.push(`${r.block.id} needs the board's ${type} '${dev.name}', which the board manager ` +
          `cannot bring up: ${why(dev)}`)
      }
    }
  }
  for (const r of instances) {
    const type = r.block.bmgr?.provided_by
    if (!type || r.block.bmgr?.init !== 'board_manager' || r.block.bmgr?.device_param) continue
    const ofType = facts.devices.filter(d => d.type === type)
    if (ofType.length && ofType.every(d => skipped.includes(d.name))) {
      out.push(`${r.block.id} (prefix=${r.prefix}) leaves its ${type} to the board, and the board's ` +
        `'${ofType[0].name}' is not brought up: ${why(ofType[0])}`)
    }
  }
  for (const r of instances) {
    const param = r.block.bmgr?.device_param
    if (!param || r.cfg[param] === undefined) continue
    const dev = facts.devices.find(d => d.name === String(r.cfg[param]))
    const clash = dev && bspDriven.find(o => (o.peripherals ?? []).some(p => (dev.peripherals ?? []).includes(p)))
    if (dev && clash && dev.name !== clash.name) {
      const p = (clash.peripherals ?? []).find(x => (dev.peripherals ?? []).includes(x))
      out.push(`${r.block.id} (prefix=${r.prefix}) drives the board's '${dev.name}' on ${p}, which ` +
        `${owner(clash.type)} also opens for its ${clash.name} through its BSP — one of them fails at boot`)
    }
  }
  return out
}

/** Build the amend for a `board:` product from its instances' `bmgr:` maps.
 *
 *  Returns null when there is nothing to say — no board, or no instance
 *  declaring a mapping — and then no amend directory is written at all, so
 *  `idf.py bmgr` is invoked with exactly the arguments it was before.
 *
 *  THROWS rather than skipping when a mapping's guards do not hold. See
 *  BmgrGuard: a mapping hands a physical line to code the block author did
 *  not write, so "this instance is outside what I vouched for" has to stop the
 *  build, not quietly produce a tree that looks like the block never had a
 *  mapping. */
/** The first failed `bmgr.requires` guard of `block` for this instance's
 *  `cfg`, as the message the product's author sees — or null when every guard holds.
 *  A malformed guard (no cfg/equals/reason, or a cfg the block does not
 *  declare) is a block-author error and throws, as it always did. */
export function bmgrGuardMiss(block: Block, cfg: Record<string, unknown>, where: string, bmgrBoard: string): string | null {
  for (const guard of block.bmgr?.requires ?? []) {
    if (!guard || typeof guard.cfg !== 'string' || guard.reason === undefined) {
      throw new Error(`block ${block.id}: each bmgr.requires entry needs 'cfg', 'equals' and 'reason'`)
    }
    if (!(guard.cfg in (block.params ?? {}))) {
      // A guard on a param that does not exist always "passes" by accident.
      throw new Error(`block ${block.id}: bmgr.requires guards cfg.${guard.cfg}, which the block does not declare`)
    }
    const actual = cfg[guard.cfg]
    if (String(actual) !== String(guard.equals)) {
      return (
        `${where} was not handed to the board manager on '${bmgrBoard}': cfg.${guard.cfg} is ` +
        `${JSON.stringify(actual)}, and the block's bmgr mapping is only declared valid for ${JSON.stringify(guard.equals)}. ` +
        `It generated with the block's own init instead (the pin is not in the board's occupied-IO list). ` +
        `Reason: ${String(guard.reason).trim()}`
      )
    }
  }
  return null
}

export function buildBoardAmend(
  product: Product,
  rendered: RenderedInstance[],
  bmgrBoard: string | null,
  /** The resolved board directory, when the pack is readable. With it, an
   *  amend peripheral that CONFIGURES a bus the board already provides (same
   *  `type:`, same `config.port`) is refused — esp_board_manager_init() would
   *  bring the port up twice and abort at boot (the second i2c_new_master_bus
   *  on a port fails), which no build catches. Null (no pack on this machine)
   *  skips the guard, the same stance as every other board-pack check; the
   *  validator's mirror of this rule still runs wherever packs exist. */
  boardDir: string | null = null,
  /** Board devices and peripherals to leave alone — see boardDeviceSkips. */
  skips: { devices: string[]; peripherals: string[] } = { devices: [], peripherals: [] },
  /** sdkconfig lines that must beat the board's own (frameworks'
   *  sdkconfig.over_board.<chip>). */
  overBoard: string[] = [],
  /** Device types a selected framework drives itself: a device of one of these
   *  an instance wires is the framework's to bring up (wiredBoardDevices), so
   *  only its peripherals go to the board manager. */
  drivenTypes: Set<string> = new Set(),
): BoardAmend | null {
  if (!bmgrBoard) return null

  const peripherals: unknown[] = []
  const devices: unknown[] = []
  /** bmgr name → the instance that already claimed it. */
  const claimed = new Map<string, string>()
  /** shared_key → the instance that first emitted it, and what it emitted.
   *  This is the whole shared-resource mechanism: a bus is one peripheral no
   *  matter how many sensors hang off it, so the SECOND instance resolving a
   *  key emits nothing — unless it disagrees, which is an error rather than a
   *  merge, because bmgr's field-by-field merge would otherwise decide which
   *  of two SDA pins the bus really runs on by instance order. */
  const shared = new Map<string, { where: string; value: unknown }>()
  const contributors: string[] = []

  for (const r of rendered) {
    const map = r.block.bmgr
    if (!map) continue
    const where = `${r.block.id}${r.prefix ? ` (prefix=${r.prefix})` : ''}`

    if (map.init !== 'board_manager') {
      throw new Error(
        `block ${r.block.id}: bmgr.init must be 'board_manager' (got '${String(map.init)}'). ` +
        `A mapping has to say what takes the hardware over; no other value is implemented yet.`,
      )
    }

    // Guards were judged at render time (bmgrGuardMiss); a failed one means
    // this instance kept its own init and contributes nothing to the amend.
    if (r.bmgrFallback) continue

    const ctx = { cfg: r.cfg, prefix: r.prefix, prefix_lc: r.prefix.toLowerCase() }
    for (const [kind, list, sink] of [
      ['peripheral', map.peripherals ?? [], peripherals],
      ['device', map.devices ?? [], devices],
    ] as Array<['peripheral' | 'device', unknown[], unknown[]]>) {
      for (const entry of list) {
        const resolved = substituteValue(entry, ctx) as Record<string, unknown>
        if (kind === 'device' && typeof resolved?.type === 'string' && drivenTypes.has(resolved.type)) continue
        const name = typeof resolved?.name === 'string' ? resolved.name : ''
        if (!name) {
          throw new Error(`block ${r.block.id}: bmgr ${kind} entry has no 'name' — bmgr merges fragments by name`)
        }

        // PROVIDER-SIDE bus collision with the BOARD. Consumers already adopt
        // a board-owned bus (they resolve the port at runtime); a PROVIDER
        // fragment on that port is a second i2c_new_master_bus() inside
        // esp_board_manager_init(), which fails and aborts the boot. Checked
        // per resolved entry so a shared_key bus is caught on its first (and
        // only) emission.
        if (kind === 'peripheral' && boardDir) {
          const busType = typeof resolved?.type === 'string' ? resolved.type : ''
          const busPort = (resolved?.config as Record<string, unknown> | undefined)?.port
          const boardPeriph = busType && busPort !== undefined
            ? boardProvidesBus(boardDir, busType, String(busPort))
            : null
          if (boardPeriph) {
            throw new Error(
              `product '${product.id}': ${where} configures ${busType} port ${String(busPort)}, ` +
              `but board '${bmgrBoard}' already provides that bus as its peripheral '${boardPeriph}'. ` +
              `esp_board_manager_init() would create the bus twice and abort at boot ` +
              `(the second i2c_new_master_bus on a port fails).\n` +
              `  Fix: drop the ${r.block.id} instance — the board provides port ${String(busPort)}, ` +
              `and consumers on that port adopt the board's bus automatically.`,
            )
          }
        }

        // Shared resource? Emit once per distinct RESOLVED key; refuse two
        // different answers for one key.
        if (SHARED_KEY in resolved) {
          const rawKey = resolved[SHARED_KEY]
          delete resolved[SHARED_KEY]
          if (typeof rawKey !== 'string' && typeof rawKey !== 'number') {
            throw new Error(
              `block ${r.block.id}: bmgr ${kind} '${name}' has a ${SHARED_KEY} that resolved to ` +
              `${JSON.stringify(rawKey)} — it must be a string or number identifying the shared resource, ` +
              `e.g. ${SHARED_KEY}: '${kind === 'peripheral' ? 'i2c' : 'dev'}-{{cfg.port}}'.`,
            )
          }
          const sk = `${kind}:${String(rawKey)}`
          const prior = shared.get(sk)
          if (prior) {
            const diffs = yamlDiff(prior.value, resolved)
            if (diffs.length > 0) {
              throw new Error(
                `product '${product.id}': ${prior.where} and ${where} both describe the shared ` +
                `${kind} '${String(rawKey)}', but they do not agree:\n` +
                diffs.map(d => `    ${d}\n`).join('') +
                `  One physical ${kind} cannot have two configurations, and bmgr would merge them ` +
                `field by field — whichever instance came last would silently win.\n` +
                `  Fix: give the two instances the same configuration, or put them on different ` +
                `buses so their ${SHARED_KEY}s differ.`,
              )
            }
            continue   // same resource, already emitted — exactly once
          }
          shared.set(sk, { where, value: resolved })
        }

        const key = `${kind}:${name}`
        const prior = claimed.get(key)
        if (prior) {
          throw new Error(
            `product '${product.id}': two instances both emit the bmgr ${kind} '${name}' ` +
            `(${prior} and ${where}). bmgr merges same-named entries field by field, so one ` +
            `would silently overwrite the other — template the name with {{prefix_lc}}.`,
          )
        }
        claimed.set(key, where)
        sink.push(resolved)
      }
    }
    contributors.push(where)
  }

  for (const name of skips.peripherals) peripherals.push({ name, gen_skip: true })
  for (const name of skips.devices) devices.push({ name, gen_skip: true })
  if (skips.devices.length > 0) {
    contributors.push(`board devices a framework drives itself (gen_skip): ${skips.devices.join(', ')}`)
  }

  if (peripherals.length === 0 && devices.length === 0 && overBoard.length === 0) return null

  const header =
    `# GENERATED by the ZeroCode block engine — do not edit.\n` +
    `#\n` +
    `# The parts product '${product.id}' wires EXTERNALLY to board '${bmgrBoard}'.\n` +
    `# Applied over the board definition by \`idf.py bmgr -b ${bmgrBoard} -a ${AMEND_DIR}\`,\n` +
    `# so the board manager owns these lines and its IO-conflict check sees them\n` +
    `# alongside the board's own.\n` +
    `#\n` +
    contributors.map(c => `#   ${c}\n`).join('')

  const body: Record<string, unknown> = {}
  if (peripherals.length > 0) body.peripherals = peripherals
  if (devices.length > 0) body.devices = devices

  const parts = peripherals.length > 0 || devices.length > 0
  const manifest = stringifyYaml({
    version: '1.0',
    description: `ZeroCode: external wiring for product '${product.id}'`,
    // The sdkconfig last: bmgr appends it after the board's own defaults.
    apply: [...(parts ? [AMEND_FRAGMENT] : []), ...(overBoard.length ? [AMEND_SDKCONFIG] : [])],
  })

  return {
    manifest: `# GENERATED by the ZeroCode block engine — do not edit.\n${manifest}`,
    fragment: parts ? header + stringifyYaml(body) : null,
    sdkconfig: overBoard.length
      ? `# GENERATED by the ZeroCode block engine — do not edit. Framework keys that\n` +
        `# beat board '${bmgrBoard}'s own sdkconfig.defaults.board.\n${overBoard.join('\n')}\n`
      : null,
  }
}

/** The companion-radio stack the base manifest pins for the ESP32-P4. */
export const P4_HOSTED_PACKAGES = ['espressif/esp_wifi_remote', 'espressif/esp_hosted']

async function mergeIdfComponents(
  baseYmlPath: string,
  rendered: RenderedInstance[],
  dropFromBase: readonly string[] = [],
  pinned: Record<string, Record<string, unknown>> = {},
): Promise<string> {
  const baseText = await fs.readFile(baseYmlPath, 'utf-8')
  const base = parseYaml(baseText) as IdfComponentYml
  const merged: IdfComponentYml = { dependencies: { ...base.dependencies } }
  for (const pkg of dropFromBase) delete merged.dependencies[pkg]
  for (const r of rendered) {
    for (const [pkg, ver] of Object.entries(r.block.idf_components ?? {})) {
      if (!merged.dependencies[pkg]) merged.dependencies[pkg] = ver
    }
  }
  // Last, so it wins over whichever block named the package first.
  for (const [pkg, dep] of Object.entries(pinned)) merged.dependencies[pkg] = dep
  return stringifyYaml(merged)
}

// ── filesystem helpers ────────────────────────────────────────────────

async function copyTree(src: string, dst: string): Promise<void> {
  const entries = await fs.readdir(src, { withFileTypes: true })
  await fs.mkdir(dst, { recursive: true })
  for (const ent of entries) {
    if (COPY_EXCLUDE.has(ent.name)) continue
    const s = path.join(src, ent.name)
    const d = path.join(dst, ent.name)
    if (ent.isDirectory()) await copyTree(s, d)
    else await fs.copyFile(s, d)
  }
}

async function fileExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true } catch { return false }
}

async function writeFileMk(p: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, content)
}
