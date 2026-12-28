// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Types for the template/block system: the YAML shapes under
 * code_blocks/ and product_configurations/, as used during loading and
 * generation.
 */

import type { ServiceFile } from './service.js'

export type ValueType = 'bool' | 'u8' | 'i16' | 'u16' | 'u32'

export const VALUE_TYPES: ValueType[] = ['bool', 'u8', 'i16', 'u16', 'u32']

export interface BlockParam {
  type: string
  required?: boolean
  default?: unknown
  enum?: string[]
  /** The values allowed depend on another param's value: `{ param: sensor,
   *  values: { OV2710: [...], SC2336: [...] } }` — which capture modes exist
   *  depends on which sensor it is. Checked when this param is set. */
  enum_by?: { param: string; values: Record<string, string[]> }
  description?: string
  /** A string param's value must match this regex (anchored by the author) —
   *  for values pasted into C, so a bad one is refused at validation. */
  pattern?: string
}

export type BlockKind =
  | 'peripheral'
  | 'driver'
  | 'device_type'
  | 'binding'
  | 'behavior'
  | 'framework'
  | 'partition_table'
  | 'sdkconfig_fragment'
  /** Never a block.yml: a service file (code_blocks/services/<id>/service.yml)
   *  as the engine composes it — see service.ts. */
  | 'service'

/** Plural directory name for a block kind. */
export const BLOCK_KIND_DIRS: Record<BlockKind, string> = {
  peripheral: 'peripherals',
  driver: 'drivers',
  device_type: 'device_types',
  binding: 'bindings',
  behavior: 'behaviors',
  framework: 'frameworks',
  partition_table: 'partition-tables',
  sdkconfig_fragment: 'sdkconfig-fragments',
  service: 'services',
}

/** Reverse map: directory name → kind. */
export const DIR_TO_BLOCK_KIND: Record<string, BlockKind> = Object.fromEntries(
  Object.entries(BLOCK_KIND_DIRS).map(([k, v]) => [v, k as BlockKind]),
) as Record<string, BlockKind>

/** One guard on a block's bmgr mapping.
 *
 *  A block declares the configurations its mapping is valid for; an instance
 *  outside them is NOT handed to the board manager — it keeps the block's own
 *  init, exactly as on a board-less product, and `reason` is reported
 *  verbatim in `GenerateResult.warnings`. (It used to fail the whole
 *  generation, which pushed products toward hand-wiring the part.) The mapping hands a physical line to code the block
 *  author did not write, and the failure mode of getting it wrong is hardware
 *  doing something at boot (see the active-low note on drivers/relay) — so the
 *  block's own init is the safe side to fall to, but never silently: a mapping
 *  that declined itself without a word would look exactly like a block with no
 *  `bmgr:` at all. */
export interface BmgrGuard {
  /** cfg key whose value is checked (after block defaults are applied). */
  cfg: string
  /** The only value that permits the mapping. Compared by string form, so
   *  `1` and `"1"` are the same answer — YAML types vary across authors. */
  equals: unknown
  /** Why this is the only safe value. This IS the error message. */
  reason: string
}

/** A shared bus (I2C, SPI, …) a block either CONFIGURES or merely TALKS ON.
 *
 *  Eleven driver blocks perform I2C transactions against a port number they
 *  take as a param and never configure — they assume some other instance did.
 *  That assumption held only by convention: a product composed with such a
 *  sensor and no bus block builds clean, links clean, and is silent on the
 *  device with nothing in any report saying why. Declaring it makes the
 *  assumption checkable (see the bus rules in validator.ts).
 *
 *  `type` is the bus kind — the same word bmgr's peripheral `type:` uses
 *  (`i2c`, `spi`), so a board's own bus can satisfy a requirement. `port_param`
 *  names the cfg key holding the bus INDEX (I2C port, SPI host); two blocks
 *  are on the same bus when their resolved port_param values match. */
export interface BusDecl {
  /** Bus kind: `i2c`, `spi`, … Matched by string equality on both sides. */
  type: string
  /** cfg key holding the bus index. Resolved with the block's default. */
  port_param: string
}

/** How a block's pin params become esp-board-manager peripherals/devices in
 *  the amend overlay a `board:` product generates.
 *
 *  DECLARED, never inferred. A param-name heuristic (`*_gpio` → a gpio
 *  peripheral) would be writing pin claims and init code on a guess about
 *  hardware the block author knows and the engine does not, and a wrong guess
 *  produces a board definition that is confidently wrong — worse than no
 *  mapping at all. A block with no `bmgr:` contributes nothing to the amend
 *  and behaves exactly as it did. */
export interface BmgrMapping {
  /** Who configures and drives these lines at boot.
   *
   *  `board_manager` — esp-board-manager does, from the amend fragment. The
   *  slots named in `replaces_slots` are then dropped from the generated tree
   *  for a `board:` product, so the line has ONE owner.
   *
   *  A required word with (today) one legal value rather than an implied
   *  default: the point of this section is that the author states what takes
   *  the hardware over, so a future `init: block` (claim the pin, keep the
   *  block's own init) has to be written down, not fallen into. */
  init: 'board_manager'
  /** Slots this mapping takes over, dropped for a `board:` product. */
  replaces_slots?: string[]
  /** The board DEVICE TYPE that must already exist for this mapping to apply
   *  (a `type:` in the board's `board_devices.yaml` — `display_lcd`,
   *  `lcd_touch`, `audio_codec`, …).
   *
   *  Two opposite shapes of mapping share this section, and they need opposite
   *  defaults:
   *
   *  - **The block ADDS hardware the board does not have** (drivers/relay: a
   *    relay is wired TO a board, never on it). Its `peripherals:` go into the
   *    amend, so the board manager owns the line on ANY board. No
   *    `provided_by`, and `replaces_slots` applies whenever a board is present.
   *  - **The board ALREADY HAS the hardware** (the panel soldered to a room
   *    panel). Then the block has nothing to add — it must step aside so the
   *    board's own device is the ONE owner. But only on a board that really
   *    carries one: the same panel block wired externally to a bare devkit has
   *    to keep its own init, or the product silently loses its display.
   *
   *  `provided_by` is what tells those apart, and it is checked against the
   *  board's own YAML rather than assumed — the same "declared, never
   *  inferred" rule as the rest of this section. Absent = the first shape. */
  provided_by?: string
  /** The cfg key holding the NAME of the board device this block binds to —
   *  which makes the block a board-provided-hardware ADAPTER, a third shape
   *  beside the two above.
   *
   *  The display path (the board contributing `display_node_init`) works
   *  because a framework has a slot the board can fill. Most on-board hardware
   *  has no such framework: a board's own status LED is a `gpio_ctrl` device
   *  with a handle sitting there and nothing that fetches it. An adapter block
   *  is that fetcher — it drives hardware the board declares, through
   *  `esp_board_manager_get_device_handle`, and states NO pin of its own,
   *  which is the whole point: the pin belongs to the board, and claiming it
   *  in the amend is (correctly) an IO conflict.
   *
   *  Matched by TYPE (`provided_by`), fetched by NAME (this cfg key) — the
   *  same two-vocabulary rule the display adapter follows, and needed for the
   *  same reason plus one more: a board may carry SEVERAL devices of one type
   *  (the ESP-Mosaico has two `gpio_ctrl`s, a status LED and a vibration
   *  motor), so "the first one of that type" is not an answer here.
   *
   *  Declaring it makes the block BOARD-ONLY and CHECKED: generation fails if
   *  there is no board, if the board pack cannot be read, or if the board
   *  declares no device of that type under that name. Without the check the
   *  block still generates and builds and the failure is one log line at boot
   *  — the "compiles, links, boots, does nothing" shape this engine exists to
   *  refuse. */
  device_param?: string
  /** Values the bound device's `config:` must hold (board_devices.yaml) —
   *  e.g. `{ dac_enabled: true }` for a playback block, since a board's
   *  microphone codec is the same `audio_codec` type with its DAC off. Checked
   *  at generation with device_param; a mismatch is refused, naming the
   *  devices that do qualify. */
  device_requires?: Record<string, string | number | boolean>
  /** Facts copied FROM the bound device's `config:` into this instance's cfg
   *  at generation: `{ <param>: <config key> }`, the key dotted for nested
   *  values (`vfs_config.max_files`). A value the product set itself wins;
   *  a key the board does not state leaves the param's default. Lets a block
   *  render a board fact (a mount point, a resolution) as a constant instead of
   *  asking for it at boot. Requires device_param. */
  device_facts?: Record<string, string>
  /** Configurations the mapping is valid for. All must hold. */
  requires?: BmgrGuard[]
  /** bmgr peripheral fragments. `{{cfg.x}}` / `{{prefix}}` / `{{prefix_lc}}`
   *  are substituted; a placeholder that is the WHOLE value keeps its type,
   *  so `pin: '{{cfg.gpio}}'` emits `pin: 4`, not `pin: '4'`.
   *
   *  SHARED RESOURCES. An entry may carry a reserved `shared_key:` (itself
   *  templated, e.g. `i2c-{{cfg.port}}`). The key is stripped from what is
   *  emitted and instead means "this fragment describes a resource several
   *  instances share": the FIRST instance resolving a key emits it, later ones
   *  resolving the SAME key emit nothing, and a later one resolving the same
   *  key to DIFFERENT YAML is an error naming both instances and the fields
   *  they disagree on. Without it, two sensors on one bus would each emit an
   *  `i2c` peripheral and bmgr's field-by-field merge would silently pick a
   *  winner. Nothing about the mechanism is I2C-specific — an SPI host, a
   *  shared LEDC timer or a shared UART use it the same way. */
  peripherals?: unknown[]
  /** bmgr device fragments, same substitution rules. */
  devices?: unknown[]
}

export interface Block {
  id: string
  kind: BlockKind
  description: string
  /** How finished the block is, as DATA rather than a word in the prose.
   *  `stub`: compiles but does nothing real (a periodic fake reading, an
   *  endpoint with no cluster logic). A map states it per framework — a
   *  device type whose RainMaker binding works while its Matter side is an
   *  endpoint-only stub is `{ matter: 'stub' }`. Absent = ready. */
  maturity?: 'stub' | Record<string, 'stub' | 'ready'>
  /** Optional esp-board-manager mapping — see BmgrMapping. */
  bmgr?: BmgrMapping
  /** The part this block drives when a board declares it as a `custom` device
   *  (board_devices.yaml `chip:` — `bmi270`). Discovery only: hosts name this
   *  block for such a device; generation ignores it. */
  board_part?: string
  /** Buses this block CONFIGURES, and which cfg key names each one. */
  provides_bus?: BusDecl | BusDecl[]
  /** Buses this block TALKS ON but does not configure — see BusDecl. */
  requires_bus?: BusDecl | BusDecl[]
  device_types?: Record<string, string>
  /** 'endpoint_only': the Matter endpoint exists but no attributes are wired —
   *  the device shows on the fabric and reflects/accepts nothing. Kept in step
   *  with the slots by scripts/check.py. */
  matter_wiring?: 'endpoint_only'
  /** What completing the Matter side takes (or why endpoint-only is final). */
  matter_wiring_note?: string
  idf_components?: Record<string, string | Record<string, unknown>>
  params?: Record<string, BlockParam>
  /** cfg key holding a param id → its value type, or `{{cfg.<key>}}` when the
   *  instance picks the type (behaviors/webui_row: `{{cfg.value_kind}}`). */
  param_refs?: Record<string, ValueType | `{{cfg.${string}}}`>
  /** Params the block ITSELF writes under a fixed name, with no cfg behind
   *  them (frameworks/matter: `APP_DRIVER_PARAM_MATTER_COMMISSIONED: bool`).
   *  Every product composing the block gets them in its param enum, so product
   *  code and other blocks' cfg can name them. */
  owned_params?: Record<string, ValueType>
  /** What the block DOES when a param it reacts to changes, per slot family:
   *  the key names the slot (`ble_hid` → its `ble_hid_driver_cb_cases`,
   *  `driver` → `driver_apply_cases`, `zigbee_action` → `zigbee_action_cases`),
   *  the value is one sentence rendered with the instance's cfg. Returned in
   *  GenerateResult.reactions, so product code knows an input is already
   *  wired to an action before it wires it a second time — a key sent from
   *  product code beside the block's own is sent twice. check.py requires it
   *  for every slot family
   *  that SENDS or DRIVES something (REACTS_REQUIRED there). */
  reacts?: Record<string, string>
  cmake_priv_requires?: Record<string, string[]>
  sdkconfig?: Record<string, string>
  /** Marks a `sdkconfig_fragment` block as a CHIP's per-chip base rather than a
   *  product-selectable fragment. The generator emits its `sdkconfig` into the
   *  selected chip's merged sdkconfig.defaults; a product must never list it in
   *  `sdkconfig_fragments` (products are chip-agnostic). The value is the chip
   *  target and must equal the block's directory name. */
  target?: string
  /** FRAMEWORK blocks only: the chips the framework has been built for. Read
   *  by CI to pick which framework x chip cells to compile; the platform's
   *  framework registry is kept in step with it. */
  chips?: string[]
  /** Whether the block needs a radio (a transport, a mesh, a BLE link, the
   *  internet). Required on FRAMEWORK blocks, where false means entirely
   *  on-device (a screen, a speaker, a microphone); a behavior that brings up
   *  Wi-Fi itself says true. The generator drops the ESP32-P4's hosted radio
   *  stack from a tree in which no block says true. */
  radio?: boolean
  /** FRAMEWORK blocks only: what a product's first build needs before its own
   *  blocks exist (see earlyBuildComposition). */
  early_build?: EarlyBuildDecl
  /** FRAMEWORK blocks only: blocks every product with this framework gets
   *  unless it lists them itself or excludes them — behaviors, or a device type
   *  with usable defaults. */
  defaults?: string[]
  /** FRAMEWORK blocks only: the partition table a product with this framework
   *  uses when it names none. A table the product names
   *  still wins. See applyFrameworkRules. */
  partition_table?: string
  /** FRAMEWORK blocks only: partitions the product's table must carry for this
   *  framework (audio: `model`). See partitions.ts. */
  partitions?: string[]
  /** PARTITION-TABLE blocks only: the partitions its partitions.csv carries
   *  (check.py holds the two together). */
  provides_partitions?: string[]
  /** FRAMEWORK blocks only: board device TYPES (board_devices.yaml `type:`)
   *  this framework drives itself, through its own BSP — vision's `camera`,
   *  webrtc's `audio_codec`. On a board product the board manager skips them and
   *  what shares their buses (see boardDeviceSkips). */
  drives_board_devices?: string[]
  /** FRAMEWORK blocks only: board device types the framework uses as the board
   *  manager brings them up (display's `display_lcd`). A board product whose
   *  every device of such a type is skipped for another framework's BSP is
   *  refused — it would build with the hardware dead. */
  needs_board_devices?: string[]
  /** Kconfig choices this block's keys belong to that a board may also decide,
   *  spelled per component (`CONFIG_CAMERA_*_DEFAULT_FMT_`: one choice per
   *  sensor and interface, `*` standing for the varying part). A board key in
   *  the same choice decides it, and a product key in it wins over this
   *  block's over_board. */
  board_choice_prefixes?: string[]
  /** FRAMEWORK blocks only: Kconfig keys DERIVED from a board device, for a
   *  board this framework has no `sdkconfig.defaults.board.<bmgr board>` for.
   *  Keyed by device type, then `sub_type` (`*` = any). A value is a literal or
   *  a `{{path}}` / `{{path ?? fallback}}` into the device: `config.*`,
   *  `sub_type`, and `peripheral.<type>.*` — the board peripheral the device
   *  references (its `config`, plus the reference's own fields such as
   *  `frequency`). So any board whose definition states the device builds
   *  without a hand-written profile. See boardDerivedSdkconfig. */
  board_device_sdkconfig?: Record<string, Record<string, Record<string, string | number | boolean>>>
  /** FRAMEWORK blocks only, set by the loader (never authored): the bmgr
   *  boards this framework has a `sdkconfig.defaults.board.<board>` profile
   *  for. */
  board_profiles?: string[]
  /** FRAMEWORK blocks only: what this framework needs set when it BORROWS
   *  another framework's network (network.ts decides who owns it) — a layer
   *  under the product's own keys (Product.derived_sdkconfig). */
  network?: NetworkDecl
  /** FRAMEWORK blocks only: the sdkconfig a pairing needs when another
   *  framework is in the same product, so a composer never has to know.
   *  See applyFrameworkRules. */
  with_frameworks?: FrameworkRule[]
  /** This block brings a camera into the image, and an image has exactly one:
   *  device_types/camera (vision's default camera), or a block whose slots
   *  run esp_camera_init() / esp_video_init() itself. The validator refuses two owners; check.py
   *  refuses an esp_camera_init() caller that does not declare it. */
  owns_camera?: boolean
  /** What this block's firmware creates, as a PHONE sees it — the input of
   *  the platform's derived `interface.json` (zc-interface/1; the contract is
   *  esp-zerocode-ai docs/contracts/device-app-contract.md). Declared, never
   *  parsed from the slots: `rainmaker.device` is the device the instance
   *  creates (`{{cfg.label}}`; `"*"` = the product's first device), or
   *  `rainmaker.device_of` the prefix of the earlier instance whose device the
   *  params go on (`{{cfg.device}}`),
   *  `rainmaker.params[]` the params it adds (`id`, `label`, `type`, `access`,
   *  `ui`, `param` = the RainMaker param id the slot creates, `rmaker_type`,
   *  `section`), `rainmaker.events[]` (`id`, `label`, `on_param`), and on a
   *  framework block `rainmaker.services[]` (`name`, `params[]`). */
  interface?: BlockInterfaceDecl
  /** Per-device values this block's firmware reads from the `fctry` NVS
   *  partition — see DeviceDataDecl. */
  device_data?: DeviceDataDecl
  /** The block reaches the internet (an HTTPS API) and brings no network of
   *  its own: a product composing it needs a block or framework that
   *  `provides_internet`. A block that requires such a block (requires_blocks,
   *  transitively) is a needer too, without saying so — needsInternet(). */
  needs_internet?: boolean
  /** The block (or framework) brings up an internet-capable station. */
  provides_internet?: boolean
  /** At most one instance per product (it owns fixed C symbols or one
   *  radio). */
  singleton?: boolean
  /** Block ids this block took over when they were removed: the validator
   *  names this block when a product still lists one of them. */
  replaces?: string[]
  /** What a product still listing a `replaces` id is told to do instead —
   *  a migration note, said in place of this block's description. */
  replaces_note?: string
  /** Frameworks this block cannot work without — every one listed. A block
   *  whose code is all in one framework's slots (behaviors/mqtt_republish:
   *  [mqtt]) would otherwise generate nothing. Checked by unmetFrameworks().
   *  A framework inits after the frameworks it requires (applyFrameworkRules). */
  requires_frameworks?: string[]
  /** Blocks this block cannot work without, by id. The engine adds each one a
   *  product does not list, before the first instance that needs it — see
   *  requires.ts. Instance blocks only (not frameworks, tables or fragments). */
  requires_blocks?: string[]
  /** FRAMEWORK blocks only: frameworks that cannot share a product with this
   *  one (two stacks for one radio, two owners of the microphone). Either side
   *  may declare a pair. Checked by incompatibleFrameworkPairs(), which the
   *  validator and the generator both call. It must match esp-zerocode-ai's
   *  shared/src/frameworks/profiles.ts `incompatibleWith`: on a disagreement
   *  the platform's picker refuses early, or the engine refuses late. */
  incompatible_frameworks?: string[]
  /** Why, for any of those pairs: `{ <framework>: <one sentence> }`, said in the
   *  refusal. Either side may give it; check.py refuses a key that is not in
   *  this block's incompatible_frameworks. */
  incompatible_reasons?: Record<string, string>
  /** This block PRODUCES frames: it exports an app_frame_source_t (see
   *  base_firmware/components/app_config/include/app_frame.h). A product routes
   *  its frames to any sink with `frame_routes:`. Strings are slot templates. */
  frame_source?: FrameSourceDecl
  /** This block CONSUMES frames: it exports `esp_err_t <show>(const app_frame_t *)`. */
  frame_sink?: FrameSinkDecl
  slots?: Record<string, string>
  facts?: Record<string, string>
  /** The net_client destination and result-handler ids the block's sources
   *  register. A service may not take one (productServiceProblems);
   *  scripts/check.py holds the list to the sources. */
  net_client_ids?: string[]
  /** kind service: the validated service file it was made from. */
  service?: ServiceFile
  /** kind service: what is wrong with a catalog service file that is not
   *  valid; it is listed, so that its id is known, and cannot be composed. */
  service_problems?: string[]
  service_origin?: 'catalog' | 'product'
}

/** Pairs of `frameworks` that cannot share a product, as [a, b] sorted, each
 *  once — from either side's incompatible_frameworks. */
export function incompatibleFrameworkPairs(frameworks: readonly string[], block: (name: string) => Block | undefined): Array<[string, string]> {
  const pairs = new Map<string, [string, string]>()
  for (const f of frameworks) {
    for (const g of block(f)?.incompatible_frameworks ?? []) {
      if (g === f || !frameworks.includes(g)) continue
      const pair = [f, g].sort() as [string, string]
      pairs.set(pair.join(' '), pair)
    }
  }
  return [...pairs.values()]
}

/** The refusal for one pair from incompatibleFrameworkPairs, with the reason
 *  either side gives (incompatible_reasons). ONE message for the validator and
 *  the generator. */
export function incompatibleFrameworksMessage([a, b]: [string, string], block: (name: string) => Block | undefined): string {
  const why = block(a)?.incompatible_reasons?.[b] ?? block(b)?.incompatible_reasons?.[a]
  return `frameworks ${a} and ${b} cannot be combined yet${why ? `: ${why}` : ''}. Pick one of them.`
}

/** The frameworks `block` requires that `frameworks` does not compose. */
export function unmetFrameworks(block: Block, frameworks: readonly string[]): string[] {
  return (block.requires_frameworks ?? []).filter(f => !frameworks.includes(f))
}

/** The one-line error for a block missing frameworks it requires. */
export function missingFrameworksMessage(blockId: string, missing: string[]): string {
  const many = missing.length > 1
  return `${blockId} works only with the ${missing.join(' and ')} framework${many ? 's' : ''}, ` +
    `which this product does not select — add ${many ? 'them' : 'it'} to frameworks:, or drop the block`
}

/** One value a block's firmware reads from the `fctry` partition. */
export interface DeviceDataKey {
  /** NVS key, at most 15 bytes. `{{prefix_lc}}` in it (and in the label) is
   *  the instance's prefix, for a block whose instances each have their own. */
  key: string
  /** `data`: the value is typed in. `file`: the value is a file's bytes
   *  (a certificate, a key). Absent = `data`. */
  type?: 'data' | 'file'
  /** An `nvs_partition_gen` encoding: u8…i64 (data only), string, binary,
   *  hex2bin, base64. */
  encoding: string
  /** A NON-SECRET default the form pre-fills (a port number). Data keys
   *  only: a file key's bytes are always the user's. */
  default?: string | number
  /** What the form calls it. Absent = the key. */
  label?: string
  /** Absent = true. */
  required?: boolean
  /** Who supplies the value at flash time: the person (`user`, the default)
   *  or the flash form itself (`generated`: minted in the browser, shown
   *  read-only, re-minted on request). A generated key is `data`/`string`,
   *  required, with no default; `generate` names its shape. `product`: the
   *  host writes the id of the product being flashed (`data`/`string`,
   *  required, no default), so an image a fork or template inherited says
   *  which product flashed it. */
  source?: 'user' | 'generated' | 'product'
  generate?: 'hex4' | 'hex8' | 'hex16' | 'hex32'
}

/** One param of a block's declared phone interface (see Block.interface). */
export interface BlockInterfaceParam {
  id: string
  label: string
  type: 'bool' | 'int' | 'float' | 'string'
  access: 'r' | 'rw'
  ui?: string
  min?: number
  max?: number
  step?: number
  unit?: string
  suggest?: 'phone'
  param: string
  rmaker_type?: string
  section?: string
}

export interface BlockInterfaceDecl {
  rainmaker?: {
    device?: string
    device_of?: string
    params?: BlockInterfaceParam[]
    events?: { id: string; label: string; on_param: string }[]
    services?: { name: string; params: BlockInterfaceParam[] }[]
  }
}

/** The device data a block needs: values that differ per physical device
 *  (an AWS IoT certificate, a thing name), entered in the browser at flash
 *  time and written to the `fctry` partition beside the image.
 *
 *  A declaration, never a value: the generator turns every declaration in a
 *  product into `device_data.csv` at the tree root, an nvs_partition_gen CSV
 *  with the values left blank, and the platform builds its flash form from it.
 *  Two blocks may declare the same key only identically — they then read the
 *  same value. */
export interface DeviceDataDecl {
  /** NVS namespace the keys live in, at most 15 bytes. */
  namespace: string
  keys: DeviceDataKey[]
}

/** The frame formats of app_frame.h, as block.yml and template.yaml spell them. */
export const FRAME_FORMATS = ['rgb565', 'rgb565_be', 'rgb888', 'gray8', 'h264', 'h265', 'mjpeg'] as const
export type FrameFormat = typeof FRAME_FORMATS[number]

export interface FrameSourceDecl {
  /** The exported `const app_frame_source_t` (its address is taken). */
  symbol: string
  /** The header declaring it. */
  header: string
  /** The IDF component that defines it — the generated pump links it. */
  component: string
  /** What it can deliver. Absent = whatever a sink asks for. */
  formats?: FrameFormat[]
  /** How many RAW routes (any format but h264/h265/mjpeg) it can feed at once,
   *  when that is limited: the product's value of `sdkconfig` (else `default`)
   *  minus `minus`. `minus` is a number, or a Kconfig value of its own plus a
   *  constant (`{ sdkconfig, default, plus }`), so a reserve the firmware reads
   *  from Kconfig is counted the same way here. Absent = no limit. See
   *  checkFrameRoutes. */
  max_raw?: { sdkconfig?: string; default: number; minus?: number | RawRouteMinus }
}

/** The part of a source's frame buffers kept from raw routes, read from Kconfig. */
export interface RawRouteMinus {
  sdkconfig: string
  default: number
  plus?: number
}

export interface FrameSinkDecl {
  /** `esp_err_t <show>(const app_frame_t *)`. */
  show: string
  header: string
  component: string
  /** What it accepts, preferred first. Absent = anything. */
  formats?: FrameFormat[]
  /** C expressions (templates rendered with the instance) — what the pump asks
   *  the source for. Absent = no preference. */
  width?: number | string
  height?: number | string
  /** The rate it wants when the route does not say. */
  fps?: number | string
  /** `bool <active>(void)`: false while it wants no frames — the pump stops
   *  pulling and tells the source (a camera stream then gives the camera back). */
  active?: string
  /** It has no other input: a product composing it without a route is refused. */
  needs_route?: boolean
}

/** One `frame_routes:` entry: a source instance's frames into a sink instance,
 *  both named by prefix. */
export interface FrameRoute {
  from: string
  to: string
  fps?: number
  /** What flows, when both sides offer several. Absent = the sink's first
   *  preference the source delivers. */
  format?: FrameFormat
}

export interface Instance {
  block: string
  prefix: string
  cfg: Record<string, unknown>
  /** Only these of the product's frameworks get this instance (absent = all).
   *  A hub that SHOWS a light on its screen composes device_types/light with
   *  `frameworks: [display]`: it is a card, not a light of its own that MQTT
   *  should announce to Home Assistant. */
  frameworks?: string[]
}

/** What a framework needs when it rides another's network — see Block.network. */
export interface NetworkDecl {
  /** What a borrower needs set to ride someone else's network. */
  borrow_sdkconfig?: Record<string, string>
}

/** A framework's early-build needs. */
/** One `with_frameworks:` entry: when ANY of `any` is in the product, this
 *  framework contributes `extra_sdkconfig`, a layer under the product's own
 *  keys (Product derived_sdkconfig): a key the product sets itself still wins. */
export interface FrameworkRule {
  any: string[]
  extra_sdkconfig?: Record<string, string>
}

export interface EarlyBuildDecl {
  /** Instances to add; one with `unless_board_has` is left out when the board
   *  declares a device of that type. */
  instances?: Array<Instance & { unless_board_has?: string }>
  /** Partition table the framework needs. */
  partition_table?: string
  /** Smallest board flash, in MB; a smaller board gets no early build. */
  min_flash_mb?: number
}

export interface Product {
  id: string
  name: string
  description: string
  keywords: string[]
  /** A bench fixture — proves a build path (board resolution, the amend
   *  overlay) rather than describing a product anyone would make. Listed to
   *  agents flagged as such, never presented as a peer of real products. */
  internal?: true
  /** Framework blocks this product composes (matter, rainmaker, audio, …). */
  frameworks: string[]
  instances: Instance[]
  /** Default blocks (base or framework) this product leaves out. */
  exclude?: string[]
  /** Chips CI builds this product on. Absent = chip-agnostic (CI picks one).
   *  Predates the board work and is unrelated to it: it is CI's chip list, not
   *  a statement about anybody's hardware. */
  ci_chips?: string[]
  partition_table?: string
  /** How the display framework draws the screen. `cards` (absent) is the
   *  LVGL card list every device type renders itself into; `scene` is an
   *  ESP-GSP scene the product authors under `scenes/` (JSON compiled ahead
   *  of time, fonts from TTF, engine tweens) — for a product whose screen is
   *  its own design. Scene mode refuses device-type cards and a panel driver
   *  block with no GSP binding; the board's own panel is bound. */
  ui?: 'cards' | 'scene'
  sdkconfig_fragments?: string[]
  extra_sdkconfig?: Record<string, string>
  /** Set by the engine, never by a product: the keys the frameworks' rules
   *  derive (framework-rules.ts), applied below sdkconfig_fragments and
   *  extra_sdkconfig, so a key the product sets wins wherever it sits. */
  derived_sdkconfig?: Record<string, string>
  /** Frame sources connected to frame sinks — see FrameRoute. */
  frame_routes?: FrameRoute[]
  product_metadata?: { vendor_name?: string; product_name?: string }
  /** The product's own params, name → value type (`APP_DRIVER_PARAM_SETPOINT_F: i16`):
   *  state the product's code keeps on the bus with no block declaring it. They
   *  join the param enum like any block's, so nobody redefines it by hand. */
  params?: Record<string, string>
}

/* ── the board: a property of an INSTANCE, never of the catalog ───────────
 *
 *  A product_configuration says what a product DOES. What hardware it runs on
 *  is the user's answer, not the catalog's: the same smart plug is a bare C6
 *  module for one person and an M5 NanoC6 for the next. So the board is a
 *  SEPARATE document (`board.yaml`, schema `zc-board/1`), handed to `generate`
 *  and to `validateProduct` beside the product — never a key inside
 *  product.yml.
 *
 *      schema: zc-board/1
 *      selected: esp32-c6-devkitc-1   # esp-virtual-parts board id
 *      chip: esp32c6
 *      bmgr:
 *        board: esp32_c6_devkitc_1    # resolved bmgr board dir, or null
 *        resolved_from: exact         # exact | fallback | custom
 */

/** How `bmgr.board` was arrived at.
 *
 *  `exact`    — the pack defines this very board.
 *  `fallback` — we resolved to a minimal `<chip>_module` board, i.e. we assert
 *               the CHIP and nothing else. The user's hardware is still what
 *               `selected` says; we simply have no definition of it.
 *  `custom`   — the definition travels in the product tree rather than being
 *               named from a pack. */
export type BoardResolution = 'exact' | 'fallback' | 'custom'

export const BOARD_RESOLUTIONS: BoardResolution[] = ['exact', 'fallback', 'custom']

/** The esp-board-manager half of a board file — how the hardware the user
 *  picked maps onto a board definition we can actually generate against. */
export interface BoardBmgr {
  /** Resolved bmgr board directory name, or null when no definition exists
   *  yet. Null is a COVERAGE fact about our packs, not a statement about the
   *  user's hardware, and it degrades to the chip-agnostic path — never to an
   *  error. */
  board: string | null
  resolved_from: BoardResolution
}

/** A parsed `board.yaml` — what hardware one product INSTANCE runs on. */
export interface BoardFile {
  /** `zc-board/1`. */
  schema?: string
  /** What the user picked: an esp-virtual-parts board id. ALWAYS present —
   *  hardware is chosen even when it is a bare module. */
  selected: string
  /** The silicon, as the studio/whiteboard knows it (`esp32c6`). */
  chip: string
  bmgr?: BoardBmgr
}

export const BOARD_SCHEMA = 'zc-board/1'

/** The bmgr board a board file resolves to, or null (no board file, no bmgr
 *  section, or no definition). The ONE place the rest of the engine asks
 *  "is there a board definition to generate against?". */
export function bmgrBoardOf(board: BoardFile | null | undefined): string | null {
  const name = board?.bmgr?.board
  return typeof name === 'string' && name.length > 0 ? name : null
}

/** A board device as (name, type) — the pair adapters and step-aside mappings
 *  are matched against. Structurally the generator's BoardDevice; declared
 *  here so the shared predicate below has no import cycle. */
export interface BoardDeviceRef {
  name: string
  type: string
}

/** THE step-aside test: does the board's own definition already carry the
 *  hardware this block drives, so the block must get out of the way?
 *
 *  ONE function on purpose, used by both the generator (renderInstances drops
 *  the mapping's `replaces_slots` when this holds) and the validator (the
 *  board pin-conflict check exempts such a block's pins — they are rendered
 *  nowhere, so a "collision" with the board is the composition working).
 *  These two used to be separate re-derivations, and they diverged: the
 *  generator stepped a hand-pinned display aside while the validator reported
 *  an 11-pin conflict wall for the same product + board.
 *
 *  False for a mapping with no `provided_by`: that shape ADDS hardware the
 *  board does not have (a relay wired TO the board), its pins go into the
 *  amend as real claims, and they stay inside the conflict check. */
export function boardTakesOver(block: Block, boardDevices: BoardDeviceRef[]): boolean {
  const providedBy = block.bmgr?.provided_by
  if (block.bmgr?.init !== 'board_manager' || providedBy === undefined) return false
  return boardDevices.some(d => d.type === providedBy)
}

export interface RenderedInstance {
  block: Block
  prefix: string
  cfg: Record<string, unknown>
  slots: Record<string, string>
  /** Slots the board manager took over (bmgr.replaces_slots on a board that
   *  carries the device) — dropped from `slots`, named here so the generated
   *  code can say where that init went instead of silently having none. */
  replacedSlots?: string[]
  /** Set when the instance has a bmgr mapping but one of its `bmgr.requires`
   *  guards failed: the board manager does NOT take it over — it keeps its own
   *  init (the shape the guard exists to protect) and the generator reports
   *  this in `warnings`. The text is the guard's reason, for the product's author. */
  bmgrFallback?: string
}
