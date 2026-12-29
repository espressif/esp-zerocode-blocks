# Firmware Templates — Block-Based Architecture

> **This repo is the canonical home** of ZeroCode AI's blocks + product
> configurations. The platform never vendors them: `scripts/publish-catalog.sh`
> publishes a versioned catalog that every deployment fetches at runtime, so
> a merged change reaches the product without a platform release.
> `_generated/` (build output) never belongs here.
>
> **This repo = the whole firmware template system:** `base_firmware/`
> (the buildable scaffold, platform-team owned), `code_blocks/` (fill
> its slots), `product_configurations/` (compose blocks),
> `baselines/` (shared instance groups). It assembles a complete tree
> on its own.
>
> **Authoring format (in esp-zerocode-blocks):** `block.yml` carries
> description + `params:` (knobs) + `driver_params:` (param-bus
> connections; replaces `param_refs`) — no `id:`/`kind:` (derived from
> path). Slot code lives in `slots/<name>.c|.h`, whole source files in
> `src/` (see **A block's own source files**); build needs in sidecar
> files (`requires.cmake`, `sdkconfig.defaults`, `idf_component.yml`).
> Products may pull shared instance groups from `baselines/` via
> `- include: <name>` items. `scripts/assemble_blocks.py` expands
> blocks and products to the single-file format documented below.

This directory is the block system. Every concrete contribution to a
buildable firmware tree — hardware drivers, device types, runtime
behaviors, frameworks, partition tables, sdkconfig modes — is a block.
A product is a YAML manifest that composes blocks. The generator
stitches them into `_generated/<product>/`.

## Layout

```
templates/
  code_blocks/                         # reusable building blocks
    drivers/<id>/block.yml             # hardware peripherals
    device_types/<id>/block.yml        # device types (per-framework bindings in slots)
    behaviors/<id>/block.yml           # runtime patterns (NVS persist,
                                       #   OTA, factory reset, LED
                                       #   patterns, console cmds, …)
      src/                             # optional: its own source files
    frameworks/<id>/                   # matter, rainmaker, zigbee, ble_mesh, …
      block.yml
      components/app_<id>/             # per-framework component sources
    partition-tables/<id>/             # 2mb / 4mb / 8mb
      block.yml
      partitions.csv
    sdkconfig-fragments/<id>/          # production, secure_boot,
      block.yml                        #   coredump, power_management,
                                       #   no_app_logs, wifi_min_memory, …
    services/<id>/service.yml          # an internet service as data
      fixtures/                        #   (SERVICE_SPEC.md)
  product_configurations/<id>/product.yml  # composes code_blocks → a product
    app_logic/                         # optional, samples only: the product code
  _generated/<id>/                     # generator output (gitignored)
  INVENTORY.md                         # catalog of blocks + products
```

## Block kinds

| kind | What it contributes | Where it lands |
|---|---|---|
| `driver` | Hardware init, apply_param() cases, params | `components/app_driver/` |
| `device_type` | Per-framework device bindings (today: Matter endpoint creation, attribute/driver callbacks) | `components/app_matter/` |
| `behavior` | Runtime tasks, NVS, button handlers, OTA, LED patterns, console cmds | `components/app_logic/` (or wherever its slots target) |
| `framework` | Framework component source + main_init/main_includes slots (connectivity stacks, media pipelines, UI stacks) | `components/app_<framework>/` + `main/app_main.cpp` |
| `partition_table` | `partitions.csv` file | `partitions.csv` |
| `sdkconfig_fragment` | A `sdkconfig:` map of `CONFIG_X=value` flags | appended to `sdkconfig.defaults` |
| `peripheral` / `binding` | (reserved for future use) | n/a |

## How a product is composed

A `product.yml` lists block **instances**. Each entry has:

```yaml
- block: drivers/relay        # which block
  prefix: APP                 # uppercased → #define prefix, lowercased → C-symbol prefix
  cfg:                        # block-defined params
    gpio: 7
    active_level: 1
    param_id: APP_DRIVER_PARAM_POWER
```

Multiple instances of the same block can coexist with different
prefixes — that's how `wall-switch-3gang` has three relays + three
buttons + three device-type instances.

Other product.yml fields:
- `frameworks: [matter]` — selects which framework blocks to apply
- `partition_table: 4mb` — picks the partition-table block
- `sdkconfig_fragments: [coredump]` — picks sdkconfig-fragment blocks
- `extra_sdkconfig: { CONFIG_X: y }` — final per-product overrides
- `ci_chips: [esp32c6]` — chips CI builds this product on (absent = CI picks)
- `services: [github]` — internet services the product calls
  (`code_blocks/services/`); the contract is **`SERVICE_SPEC.md`**

**Before writing a product component, look for a block.** Most "glue" is
composition now: a button toggling a mode is `board_button.target_param`.

Every id in product.yml and board.yaml (a block, framework, fragment, table,
board) becomes a directory name, so the validator and the generator refuse one
that is not a plain name before anything is loaded (`engine/src/ids.ts`).

**A product.yml NEVER names a board.** The catalog says what a product DOES;
what hardware it runs on is a property of a user's product, and lives in a
separate `board.yaml` — see **Boards** below.

**Instance ORDER is init order.** `app_driver_init()` calls each instance's
`driver_init` in `instances:` order, so anything shared — a bus, a bank of
pins — must be listed above the blocks that use it. See **Shared buses**.

## Driver param IDs

Drivers and device-type blocks communicate through `app_driver_param_id_t` enum
values + the `app_driver_param_val_t` union. Each block declares its
`param_refs` (which `cfg` keys are param-id references and what value
type the param carries — `bool` / `u8` / `i16` / `u16` / `u32`).

The generator collects every param ID referenced by any block in the
product and emits `app_driver_types.h` with a per-product enum. A
smart-plug only has `APP_DRIVER_PARAM_POWER`; a `ceiling-fan-light`
has `APP_DRIVER_PARAM_LIGHT_POWER` and `APP_DRIVER_PARAM_FAN_SPEED`.

Blocks that only **consume** a param (like `console_param_get` or
`nvs_persist_*`) intentionally omit `param_refs` — the producer
establishes the type.

### State vs events — pick the right call

The bus has two write calls, and choosing wrong is the most common way a
generated product ends up broken:

- **`app_driver_set_param(id, val, source)` — STATE.** Change-detected: writing
  the value the param already holds is a no-op, no hardware re-apply, no
  notifications. That is deliberate — a repeated "unlock" must not re-stamp a
  deadbolt's auto-lock countdown, and a controller re-asserting "on" must not
  re-arm a heater's cutoff.
- **`app_driver_fire_event(id, val, source)` — EVENTS.** Always applies, always
  notifies, even with an identical value.

Rule of thumb: **if two identical calls in a row should produce two effects, it
is an event.** A doorbell press, a button tap, an alarm ringing, a timer
expiring, a motion re-trigger, a media key, a dispensed treat — all events.

Routing an event through `set_param` fails silently and completely: the second
and every later occurrence disappears. Products have shipped a chime that rang
once per boot, a manual override the light ignored because motion had already
set the same value, a preset that did nothing when re-tapped, and a media button
that sent nothing on the second press. A deduped write now logs at DEBUG
(`set_param(N) unchanged — not propagated`) so the swallow is at least visible
in a device log.

### An unchanged write leaves only a timestamp

Because `set_param` dedups, a sensor reading the same value every poll is
indistinguishable, by notifications, from one that stopped. Product code must
never infer staleness from value changes (a steady 12.0 °C read as "stale"
after 15 s would stop a heater from answering its target). Two signals exist: the driver's
`status_param` (ds18b20, aht10, aht21, dht22, bh1750, hcsr04 — true after a good read,
false after a failed one), and `app_driver_param_written_us(id)` — the
`esp_timer` time of the param's last write, unchanged writes and events
included, 0 if never written. Each sensor driver says so in its `facts:`, and
`base_firmware/facts.yml` carries the rule for every product.

### Listeners run on the writing task — decisions go through one task

`set_param` calls listeners outside the bus lock, on whichever task wrote: a
sensor poll, the esp_timer task, MQTT, the web server, the console, Matter,
Zigbee, LVGL. A product decision made inside a listener (read mode + target +
temperature, write the relay) therefore runs on two tasks at once, and the
older decision can land last. The bus does NOT serialize listener delivery, on
purpose: Matter's attribute callback, Zigbee's action handler and LVGL's event
callbacks call `set_param` while holding their stack lock, and the matter /
zigbee / display listeners take that same lock — a bus-wide dispatch mutex held
across listeners inverts the order and deadlocks (A holds dispatch, waits for
the CHIP lock; the CHIP task holds the CHIP lock, waits for dispatch). A
product mutex held across `set_param` deadlocks the same way.

Instead, `app_driver_run_serialized(fn, arg)` runs `fn(arg)` on ONE lazily
created task (`app_serial`, 6 KB, priority 5): the listener only asks, the
decision reads every param it needs and writes. A request still waiting for the
same `fn + arg` is merged (the decision re-reads, so one run covers every write
before it); one made while it runs — from inside it, or from its own write's
listeners — runs again after it, never nested. Nothing is held while a decision
runs, so it may write params whose listeners take any stack lock. More than
`APP_DRIVER_SERIAL_SLOTS` (16) distinct waiting requests return
`ESP_ERR_NO_MEM`. Tested with two writing threads, re-entry and merging in
`base_firmware/components/app_driver/test/test_run_serialized.cpp`.

### A late listener is handed the current values

Drivers and behaviors take their first reading during init, before
`app_logic_init()` registers the product's own solution, and a later identical
reading is deduped — so a product listener would not see a param until it
CHANGED. `app_main` calls `app_driver_replay_on_register(true)` just before
`app_logic_init()`: from then on `app_driver_register_solution()` calls the new
callback once per param already written, with its current value and source
`APP_DRIVER_SOURCE_RESTORE` (state, not an event). No other solution is
notified, dedup is unchanged, and a param written after the registration is
left to that write's own notification. Frameworks and behaviors register
earlier and keep the plain behaviour. Tested by
`base_firmware/components/app_driver/test/run.sh`.

### Actuators must be born safe

`gpio_config()` and `ledc_channel_config()` drive the pin the moment they are
called, and both start from a register reset value of 0. An actuator's **init
code is its boot behaviour**, and no later code can undo it:

- Write the idle level BEFORE switching a GPIO to output (`drivers/relay`,
  `relay_with_button`, `relay_latching` all do this now). Configuring first and
  deasserting after energizes an active-LOW load for the gap between — on a
  garage-door opener that is a pulse to the motor on every boot.
- Derive a PWM channel's initial duty from the block's own rest/closed constant,
  never from the middle of travel (`drivers/servo_pwm` has `rest_deg`, default
  0). A cat feeder shipped with that channel hardcoded at the 90° centre and
  dispensed a portion on every power event, silently.
- A block whose PWM frequency is a param configures its LEDC timer with
  `app_utils_ledc_timer_config()` (base `app_utils`), never a fixed
  `duty_resolution`: it picks the widest resolution the clock reaches at that
  frequency and returns the full-scale duty, which every duty computation must
  use. 13-bit at 20 kHz is out of reach on the H2 and S3, and the fixed value
  aborted the boot through `ESP_ERROR_CHECK`. An unreachable frequency logs and
  leaves the output off instead.

### A factory reset is `app_utils_factory_reset()`

Every factory-reset path — the base console's `factory_reset`, the
`factory_reset_*` behaviors, `board_button`'s `factory_reset_ms` hold — calls
`app_utils_factory_reset()` (base `app_utils`): it runs the weak
`app_factory_reset_hook()`, erases the default NVS partition and reboots.
Matter's removal from the last fabric takes the same call, on the Matter
thread, two seconds later so the response goes out first — `esp_matter::factory_reset()` clears only Matter's own namespaces, so
a product's saved state survived it. A
product that keeps data elsewhere (its own partition, the fctry values) defines
the hook in a file under `components/app_logic/` (WHOLE_ARCHIVE, so a file
holding only the definition is linked) with C linkage. It never registers a
second `factory_reset` console command: esp_console keeps one of two same-named
commands, so one silently replaces the other. `check.py` fails a block slot
that calls `nvs_flash_erase()` itself or names a `"factory_reset"` command.

Every hold-to-reset path (`board_button`'s `factory_reset_ms`,
`factory_reset_long_press`, `factory_reset_button_combo`) also calls the weak
`app_factory_reset_hold_started()` once the press has lasted its
`reset_cue_ms` and `app_factory_reset_hold_cancelled()` when it is released
before the reset (app_utils.h), so a product shows feedback during the hold
without touching the button block's callbacks. The cue is a one-shot
`esp_timer` from press-down, not a per-callback long press: iot_button never
fires one shorter than the DEVICE's long-press time, which on a shared pin is
whoever created the device. Tested by `engine/tests/factory-reset-hold.test.mjs`.

A control button beside a reset hold on the same button toggles on ANY press
released before the hold, not on the click alone (`toggle_before_reset`, on by
default, on `board_button`, `button`, `relay_with_button`,
`multi_event_button`). iot_button reports a click only for a press released
before the DEVICE's long-press time (1.5-2 s, the board's or the first
creator's), so "press to toggle, hold 10 s to reset" did nothing for a 2-10 s
press — the hold cue started and was cancelled with no toggle. The toggle now
runs at `BUTTON_PRESS_END` of a gesture of one press shorter than the hold: a
click at the same moment `SINGLE_CLICK` fires (after the double-click window,
so a double press stays a double click), a longer press at its release, and a
press that reaches the reset never. A gpio block learns the hold at the press
from the button registry (`factory_reset_long_press` records it with
`app_button_set_reset_hold`), so instance order does not matter; without a
hold on the pin the click toggles as before. A long press the product's
`<prefix>_on_long_press` override handles is that gesture, not a toggle — the
weak default marks the press unhandled, so an unhandled one still toggles.
The simulator in the same test models the click window, repeats and
`PRESS_END` as iot_button 4.2 does.

## Services (`code_blocks/services/<id>/service.yml`)

A service file (`zc-service/1`) states one internet service as data — base
URL, auth, a few flat calls and the values read from their answers — and the
engine generates its typed C API (`zc_svc_<id>.h`), run by
`behaviors/service_client` on `behaviors/net_client`. It is not a block.yml:
`engine/src/service.ts` is its one validator and converter, `check.py` calls
it. Everything about it is in **`SERVICE_SPEC.md`**. A sample product may
carry its product code in `app_logic/` beside product.yml, written into the
tree (app_logic.cpp in place of the generated empty one) when `generate()` is
told `catalogSample: true`, as `scripts/generate.mjs` does — never because a
product's id is a sample's. A product's own service document is untrusted
input: `validateService` must refuse, and never throw on, anything that could
make the generated C more than data (`engine/tests/service-injection.test.mjs`
plants code in every string of one, `service-fuzz.test.mjs` wrong types).

## Block slots

Each block contributes code via named `slots` in `block.yml`. The
generator substitutes `{{cfg.X}}`, `{{prefix}}`, `{{prefix_lc}}` and
inserts the result into the appropriate shell file at the appropriate
indent. `{{#if cfg.X}} … {{/if}}` keeps its text only when the param is set
(not `""`, `0` or false); `{{#if cfg.X == word}}` / `!= word` tests an enum,
so one param can pick a whole slot (`behaviors/display_widget`: a card or
not). Conditionals do not nest — inside one, use the C preprocessor.

| Slot | Goes into | Purpose |
|---|---|---|
| `config_defines` | `app_config.h` | GPIO numbers, channel IDs, `#define`s |
| `driver_includes` / `driver_statics` / `driver_init` / `driver_apply_cases` | `app_driver.cpp` | hardware init + per-param HW writes |
| `driver_boot_state` | `app_driver_init()`, after every driver's init (never replaced by the board manager) | an on/off output writes the state it left its output in onto its param, guarded on `!app_driver_param_seen`, so the param is known from boot (`drivers/relay`, `relay_with_button`, `board_gpio_ctrl`) |
| `matter_includes` / `matter_statics` | `app_matter.cpp` | per-endpoint includes + state |
| `matter_endpoint_create` | inside `app_matter_init()` | endpoint creation |
| `matter_init` | inside `app_matter_init()`, right after the framework registers on the bus (before the node, before `esp_matter::start()`) | register a listener on the framework's own params (`behaviors/commissioning_led` on `APP_DRIVER_PARAM_MATTER_COMMISSIONED`) so the boot value reaches it |
| `matter_driver_cb_cases` | `matter_driver_cb()` | param → attribute push |
| `matter_attr_cb_cases` | `app_attribute_update_cb()` | attribute → param push |
| `matter_identify_cases` / `matter_event_cases` | identify + chip event handlers | |
| `logic_includes` / `logic_statics` / `logic_init` | `app_logic/<concern>.cpp` — grouped by concern (persist / indicator / console / diagnostics / factory_reset / control / …); each behavior's `logic_init` becomes a `static <name>_init()`, run by the slim `app_logic.cpp` orchestrator | sensor poll tasks, button handlers, console cmd registration, NVS persist |
| `logic_start` | the same concern file, as a `static <name>_start()` run by `zc_behaviors_start()`, which `app_main` calls right AFTER `app_logic_init()` | what must happen once the product's listeners are registered and every saved value is restored: the button press that woke the device from deep sleep |
| `main_includes` / `main_init` | `app_main.cpp` | per-framework `#include` + init call (framework blocks only) |
| `vision_includes` / `vision_statics` / `vision_camera_cfg` / `vision_node_init` | `components/app_vision/app_vision.cpp` (only with `vision`) | the CAMERA. `camera_cfg` states the requested capture profile (a camera device type fills it); `node_init` is where a consumer opens a raw sink and starts its task — it runs BEFORE the camera, so a sink is guaranteed the first frame. A detector is a block that reads the camera's video (`reads_video`) in `app_logic` and sets a driver param (`motion_param`), not a vision slot |
| `webrtc_includes` / `webrtc_statics` / `webrtc_signaling_cfg` / `webrtc_pipeline_cfg` / `webrtc_event_cases` / `webrtc_init` | `components/app_webrtc_stream/app_webrtc_stream.cpp` (only with `webrtc`) | extend the streaming TRANSPORT — it owns no camera. `signaling_cfg` overrides where the AWS credentials and the channel name come from; `pipeline_cfg` substitutes the player / peer-connection interfaces. Video capture is NOT substituted here: it comes from `zc_camera_encoded_if()` |

## Block top-level fields

Beyond slots, a block can also contribute:

| Field | Effect |
|---|---|
| `idf_components` | Adds entries to `main/idf_component.yml` for the IDF component manager |
| `cmake_priv_requires` | Per-component PRIV_REQUIRES additions, e.g. `app_logic: [console]` or `main: [app_matter]` |
| `sdkconfig` | Adds key/value pairs to the product's `sdkconfig.defaults`. An instance block's keys and values may name its own cfg (`CONFIG_CAMERA_{{cfg.sensor}}: y`), rendered per instance; a key under `{{#if cfg.x}}…{{/if}}` that renders empty is not set. `check.py` refuses a placeholder that is not one of its params, or one with no default that is not required. Such a key beats a framework's chip sidecar line for the same key, or for the same declared choice family (`board_choice_prefixes`) — a wired camera's mode over vision's default |
| `param_refs` | Declares the value type of a `cfg` key that holds a driver param ID |
| `params` | Schema for `cfg` (with `type`, `required`, `default`, `enum`, `pattern` — a regex a string value must match, for values pasted into C — and `description`). `enum_by: { param, values: { <its value>: [...] } }` makes the allowed values depend on another param (a camera's modes on its sensor); the validator and the generator refuse a value that one does not offer |
| `owned_params` | Params the block itself writes under a fixed name, no cfg behind them: `APP_DRIVER_PARAM_<NAME>: <type>`. Every product composing the block gets them in its param enum. `frameworks/matter` publishes `APP_DRIVER_PARAM_MATTER_COMMISSIONED` (on any fabric, from the fabric table at boot and on each fabric event) and `APP_DRIVER_PARAM_MATTER_PAIRING_OPEN` (advertising for pairing); the generator emits each write only for a name the block declares. |
| `provides_bus` / `requires_bus` | Which shared bus this block configures, or only talks on — see **Shared buses** |
| `provides_video` / `reads_video` | A named video stream this block produces, or consumes — see **Video streams** |
| `bmgr` | esp-board-manager mapping, read only when a board file is supplied — see **Boards**. A board-device adapter (`device_param`) may add `device_facts: { <param>: <config key> }` (dotted for nested keys): the bound device's `config:` value is copied into that param at generation unless the product set it — `drivers/board_sdcard` gets the card's `mount_point` and `vfs_config.max_files` this way, as constants instead of a boot-time lookup |
| `onboarding` | A framework, or a behavior that brings up the network (`behaviors/wifi_station`): what the firmware ALREADY ships for first-run onboarding — today `console: { setup?, commands, api?, note? }`. A consumer of the catalog can show it beside a product's description, so a spec names the flow the framework already has instead of asking for a new one (a setup wizard the framework already ships). `check.py` fails a listed command that neither the block's sources nor the engine registers. It is data in the catalog, so a framework's onboarding changes here, with no engine release. |
| `facts` | Any block: what it gives the owner and cannot do, as `key: "one sentence"` (snake_case keys, 400 characters at most — `check.py`). A framework's are copied into every product's seed; any block's ride its `get_template` answer, so a spec states them instead of guessing (a sleeping sensor's battery life, a framework's offline behaviour). |
| `device_data` | Any block: the per-device values its firmware reads from the `fctry` NVS partition — `{ namespace, keys: [{ key, type: data\|file, encoding, default?, label?, required?, source?, generate? }] }` (`engine/src/device-data.ts`). `{{prefix_lc}}` in a key or label is the instance's prefix, so each instance of a block can have a value of its own (`behaviors/webhook_post`). A key with `source: generated` is the flash form's to MINT rather than ask for (`generate: hex4 | hex8 | hex16 | hex32`; data/string, required, no default): the pairing code `behaviors/zc_identity` declares. The CSV carries `source,generate` columns for it. A declaration, never a value: `default` is only a non-secret pre-fill and a `file` key has none. The generator merges every block's keys, then the product's own (`generate()`'s `deviceData` input — the platform passes the keys its spec declares, under the namespace `zc_app`, which no block may use), into `device_data.csv` at the tree root: an `nvs_partition_gen` CSV with blank values, written only when there are keys. The platform builds its flash form from it and writes the entered values to `fctry` in the browser. Two blocks may share a key only by declaring it identically — anything else fails validation. |
| `interface` | Any block whose firmware creates something a PHONE drives: what it looks like to the phone, declared (never parsed from the slots) — `rainmaker: { device: "{{cfg.label}}" \| "*" (or `device_of: "{{cfg.device}}"`, the prefix of the earlier instance whose device the params go on), params: [{ id, label, type, access, ui?, min?, max?, unit?, suggest?, param (the RainMaker param id the slot creates), rmaker_type?, section? }], events: [{ id, label, on_param }] }`, and on a framework block `services: [{ name, params }]`. The platform derives every build's `artifacts/interface.json` (zc-interface/1) from these; the contract is esp-zerocode-ai `docs/contracts/device-app-contract.md`. `check.py` checks the shape and that an event names a param the same block declares. |
| `needs_internet` / `provides_internet` | A block that talks to an internet service and brings no network (`behaviors/telegram_notify`) says `needs_internet: true`; a block or framework that brings up a station says `provides_internet: true` (`behaviors/wifi_station`, matter, rainmaker, mqtt, agents, aws_iot). The validator refuses a product with a needer and no provider, and warns on a provider behavior beside a framework that brings up its station in its own init (matter, rainmaker, mqtt, agents: it stands aside at run time). It refuses a provider behavior beside aws_iot alone (aws_iot defers to a station already up, so its own network setup would configure nothing), beside espnow, and beside webui alone (its own access point). `generate()` refuses a needer on a chip with Thread and no Wi-Fi (esp32h2). A block that requires a needer (`requires_blocks`, transitively) counts as one too, so these errors name the block the product lists and not only the one the engine added for it. |
| `net_client_ids` | A block whose sources register a net_client destination or result handler lists the ids (`[telegram, tg.msg]`), so the engine can refuse a service that would take one. `check.py` holds the list to the sources. |
| `singleton` | At most one instance per product (the block owns fixed C symbols or the radio). Checked by the validator. |
| `replaces` / `replaces_note` | Block ids this block took over when they were removed. A product still listing one is refused with this block named instead of a bare "unknown block", and told `replaces_note` (a migration note) or else this block's description; `check.py` fails a name that is still a block. |
| `requires_frameworks` | Every framework the block cannot work without, on any kind of block — a block whose code lives entirely in a framework's slots (`behaviors/mqtt_republish`: `[mqtt]`), or a framework that links another's component (`frameworks/webrtc`: `[vision]`). The validator and the generator refuse a product missing one, naming what to add; `check.py` checks each name is a framework — see below |
| `requires_blocks` | Blocks the engine adds for this one, by id (`[behaviors/<id>, …]`), before the first instance that needs it — see below |
| `incompatible_frameworks` / `incompatible_reasons` | Framework blocks only: frameworks that cannot share a product with this one, and optionally why (`{ <framework>: <sentence> }`, said in the refusal). Either side may declare a pair. The lists must match esp-zerocode-ai `profiles.ts` `incompatibleWith`; nothing compares them yet. If they disagree, the platform's picker refuses a pair early and the engine refuses it late, at `apply_template`. |
| `partitions` / `provides_partitions` | A framework lists the partitions it needs (`audio`: `[model]`); a partition table lists the ones its `partitions.csv` has (`check.py` holds the two together, and `BASE_PARTITIONS` in `engine/src/partitions.ts` to `base_firmware/partitions.csv`). The validator and the generator refuse a product whose table, or the base layout when it names none, lacks a needed partition, and name the smallest bundled table that has them. |
| `reacts` | What the block DOES when a param it dispatches on changes, per slot family: `driver` (`driver_apply_cases`), `ble_hid`, `espnow`, `ble_mesh`, `zigbee_action` (their `*_cases` slot) → one sentence, `{{cfg.<param>}}` placeholders allowed (an unset optional one reads as its key name). `generate()` returns it as `reactions` with the params the slot dispatches on (its `case` labels or `param_id ==` tests), for the families the product consumes, so whoever writes the product code knows that writing the param is the whole action and never sends, drives or plays it a second time. `check.py` requires it for every such slot that dispatches (`case` labels, `param_id ==` or `callback_id ==`), refuses a family with no slot and a placeholder that is not a declared param. |
| `wraps` | The SDK functions the block calls on the product's behalf (`behaviors/sntp_time`: `esp_netif_sntp_init`, …). A host's code check names the block when product code calls one while the block is not composed, so a hand-written copy of the behaviour is pointed back at the catalog. |
| `radio` | Required on frameworks (see Chips); a non-framework block that brings up Wi-Fi itself also says `radio: true`, so the ESP32-P4 keeps its hosted radio stack. |
| `owns_camera` | The block brings a camera into the image (its slots run `esp_camera_init()` / `esp_video_init()`); the validator refuses two, and `check.py` refuses such a block that does not declare it |
| `with_frameworks` | Framework blocks only: the sdkconfig a pairing needs when another framework is in the product — `- { any: [<fw>…], extra_sdkconfig: {…} }`. The engine (`engine/src/framework-rules.ts`, before validation and generation alike) adds it as a layer under the product's own keys: a key the product sets, in a fragment or `extra_sdkconfig`, wins. Init order needs no rule: a framework inits after the frameworks it requires. A composer lists frameworks in any order and never writes the pairing keys |
| `partition_table` | Framework blocks only: the table a product with this framework gets when it names none, if it holds every partition the frameworks need (`partitions` below). Otherwise the engine picks the smallest bundled table that holds them, at 16 MB or more for voice beside matter, rainmaker or ble_mesh. A table the product names wins. |
| `network` | Framework blocks only: `{ borrow_sdkconfig: {…} }`, what this framework needs set to ride the network of a framework before it in `engine/src/network.ts`'s Wi-Fi owner list. The engine adds it as a pairing key and inits this framework after the owner |
| `drives_board_devices` | Framework blocks only: board device TYPES the framework brings up itself through its own BSP (a camera framework: `camera`). On a board product the amend `gen_skip`s those devices, every device sharing a bus with one (unless a block binds it by name), and every peripheral left unused — esp_board_manager_init() would otherwise take the I2C/I2S lines the BSP needs |
| `board_device_sdkconfig` | Framework blocks only: Kconfig keys DERIVED from a board device, for a board the framework has no `sdkconfig.defaults.board.<bmgr board>` for — `{ <device type>: { <sub_type or *>: { CONFIG_X: <literal or {{path}}> } } }`, paths into the device's `config.*`, `sub_type`, `name` and `peripheral.<type>.*` (`boardDerivedSdkconfig`). A path the board does not state is refused at generation unless the value gives a fallback (`{{path ?? -1}}`); a YAML boolean literal is a Kconfig `y`/`n`. The framework then reaches the board's buses through the board manager, and only the device itself is skipped. A device of that type an INSTANCE block declares in its `bmgr.devices` (a camera the owner wires to a custom board: `drivers/camera_mipi_csi`, `drivers/camera_dvp`) is read as if the board declared it (`wiredBoardDevices`): the keys derive from its cfg, its peripherals go to the amend, the device itself does not. The validator refuses a board that declares no such device and no instance wires one, a wired one beside the board's own, and two wired ones; `check.py` refuses a type not in `drives_board_devices` |
| `needs_board_devices` | Framework blocks only: board device TYPES the framework uses as the board manager brings them up (display: `display_lcd`). A board product whose every device of such a type went with another framework's BSP is refused at generation, naming who took it. |
| `board_choice_prefixes` | Kconfig choices the block's keys belong to that are spelled per component, `*` for the varying part (`CONFIG_CAMERA_*_DEFAULT_FMT_`: one choice per sensor and interface). A board key in the family decides the choice; a product key in it wins over the block's over_board. `check.py` wants `CONFIG_…_`. |

**`requires_frameworks:` is how a composition rule becomes data.** Declare it
when a block's slots render only into one framework's files, or its component
links another's: `frameworks/webrtc: [vision]` (it streams vision's camera and
links `app_vision`), `device_types/camera: [vision]`. Undeclared, such a
product validated and then died in CMake with "Failed to resolve component".
Do NOT declare it for a device type's per-framework bindings — those are
optional (a light with no matter slots is still valid in a matter product). It
states WHICH frameworks, not their order; a block whose order matters says so in
its description; the engine orders frameworks itself (framework rules, and
`network:` — a framework riding another's network inits after it). `check.py` fails a name that is not a framework, and
`library.json` carries the field so a composing agent sees it.

**`requires_blocks:` is a block another block cannot work without, added for
it.** A product composing the requirer gets each required block it does not
list placed right BEFORE the first instance that needs it (instance order is
init order), the required block's own requirements before it, once however
many instances need it — under the prefix a default gets (the block name
uppercased, `_2` when taken) and with no cfg, so it shows up in
`GenerateResult.blocks` like any instance. Only a block the engine can add on
its own may be required: the defaults rule (exists, no `target:`, no required
cfg) plus a kind rule — today a `singleton` behavior and nothing else
(`REQUIRABLE` in `engine/src/requires.ts`, mirrored in `check.py`; a future
kind is one entry there). Only a block a product lists as an instance may
declare it, not a framework, table or fragment. A product may list the
required block itself, with its own prefix and cfg, ABOVE the requirer; listed
below it, the validator and the generator refuse it (move it up,
or drop it and the engine places it) rather than move it, the same choice as a bus provider placed after its
consumer — moving it would silently reorder a chosen init. Excluding a
required block (`exclude:`) is an error naming both. A default's requirements
are added the same way, before the default; a default an instance requires
moves up to that instance. `generate()` follows only the instances that apply
on its chip (a requirer whose `target:` is another chip adds nothing there);
the validator, which has no chip, follows every instance, so it may ask for
internet a requirer on another chip would need. `check.py` fails a name
that is not a block, a target that cannot be required, and a cycle;
`library.json` carries the field.

**A block that talks to an internet service goes through `behaviors/net_client`**
(`requires_blocks: [behaviors/net_client]`), never its own `esp_http_client`
task: one task and one TLS session for every service, so two services cost one
stack, and the queueing, retry, flash and fixture rules hold everywhere. The
rules are in its `block.yml`, the API in `src/net_client.h`;
`behaviors/telegram_notify` is the worked example. One whose whole URL is the
owner's own (`behaviors/webhook_post`, `behaviors/http_json_poll`) registers it
through service_client's `src/service_client_url.h`.

## Shared buses (`provides_bus:` / `requires_bus:`)

A block that performs I2C (or SPI) transactions against a port it takes as a
param but never configures is making an assumption about a *different* block in
the same product. Undeclared, that assumption is held by convention only, and
when it does not hold the product **generates, compiles, links and boots**, and
is simply silent on the device — nothing in any report says why. Declare it:

```yaml
# in a sensor block that only TALKS on the bus
requires_bus:
  type: i2c            # bus kind: the word bmgr's peripheral `type:` uses
  port_param: i2c_port # the cfg key holding the bus index

# in the block that CONFIGURES it (peripherals/i2c_bus)
provides_bus:
  type: i2c
  port_param: port
```

Both accept a list, for a block on two buses at once (an SPI panel with an I2C
touch controller). The validator then requires, for every `requires_bus` block:

1. **a provider on the same port**, and
2. **earlier in `instances:`** — init order *is* product.yml order
   (`app_driver_init()` calls each instance's `driver_init` in sequence), so a
   bus configured after its first transaction is the same bug as no bus at all;
3. unless the instance runs on a **board** whose own definition carries that
   bus (`type: i2c` on the matching `config.port` in `board_peripherals.yaml`)
   — a board's peripherals come up in `esp_board_manager_init()`, which runs
   before `app_driver_init()`, so it is in time by construction.

Two things this deliberately does NOT do:

- **A block that configures its bus inside a display/audio node-init slot is
  not a provider.** Those slots run in their own task (`display_setup_task`),
  which is not ordered against `driver_init` — blessing them would bless a
  race. `drivers/display_touch_*` are in this category.
- It does not check the *pins*. Two blocks disagreeing about a bus's SDA is a
  `bmgr` shared-key error when a board is supplied (below), and invisible without one.

Thirteen blocks declare `requires_bus` today (`aht10`, `aht21`, `bh1750`,
`fuel_gauge_bq27220`, `imu_bmi270`, `ina219`, `magnetometer_bmm150`,
`oled_ssd1306`, `scd4x`, `sgp40`, `sht3x`, `sht4x`, `speaker_es8311`), and
three declare `provides_bus` (`peripherals/i2c_bus`,
`drivers/i2c_temp_humidity`, `drivers/i2c_air_quality_stub`). All sixteen
speak `driver/i2c_master.h`.

**Declaring is not optional, and it is not on the honour system.**
`scripts/check.py` fails any block whose slots call `i2c_master_*` (or
`audio_codec_new_i2c_ctrl`, which is the same thing behind a codec API) while
declaring neither. The two `display_touch_*` blocks are the only exemptions,
for the node-init reason above, and they are named in the check. That rule is
how `drivers/speaker_es8311` was found: it configured an ES8311 over I2C in
`driver_init` and sat ABOVE `peripherals/i2c_bus` in `mosaico-touch-hub`, so
the codec was talking to a bus that did not exist yet — a build that succeeds
and a board that is silent, which is exactly what these declarations exist to
stop. Undeclared, the ordering rule could not see it.

### How an I2C block gets its bus

**The PORT is the bus's identity, and it is the only identity.** A block names
an integer port in `requires_bus.port_param` / `provides_bus.port_param`, and
at init it resolves that port to a live bus with ESP-IDF's own lookup:

```c
i2c_master_bus_handle_t bus = NULL;
esp_err_t err = i2c_master_get_bus_handle((i2c_port_num_t)PORT, &bus);   /* whoever made it */
i2c_device_config_t dev = {};                                            /* addr + speed */
dev.dev_addr_length = I2C_ADDR_BIT_LEN_7;
dev.device_address  = ADDR;
dev.scl_speed_hz    = FREQ;
err = i2c_master_bus_add_device(bus, &dev, &s_dev);                      /* one handle, kept static */
```

Transactions are then `i2c_master_transmit` / `i2c_master_receive` /
`i2c_master_transmit_receive` against `s_dev` — timeouts in **milliseconds**,
not ticks.

Why the port and not a bus NAME, which is the obvious alternative and was
rejected:

- **The registry already exists, inside the driver.** `i2c_new_master_bus()`
  records the bus against its port whether the caller was `peripherals/i2c_bus`
  or esp-board-manager's `periph_i2c`, and `i2c_master_get_bus_handle()` hands
  it back to anyone who knows the port. A name would be a *second* index over
  the same thing, kept in sync by hand, and the day the two disagree the
  product is silent on the device — the exact failure this section exists to
  stop.
- **A name is board-specific and a port is not.** Our amend calls its shared
  bus `i2c_zc_0`; the ESP-Mosaico's own definition calls the same physical bus
  `i2c_master`; the next board will call it something else again. A sensor
  naming a bus would have to be re-pinned per board, which is precisely the
  coupling `board.yaml` exists to keep out of `product.yml`. The port is the
  same number on every board, and it is already what the validator matches
  against the board's `config.port`.
- **No product.yml churn.** `i2c_port` kept its meaning, so not one instance
  had to be re-cfg'd for the migration.

Also rejected: `esp_board_manager_get_periph_handle("<name>")`. It resolves
only on the board path, so every sensor would carry two code paths chosen at
generation time — and it needs the name, so it inherits the problem above.

Three consequences worth not re-deriving:

- **Clock speed is now per DEVICE, not per bus** (`i2c_device_config_t.
  scl_speed_hz`). Every consumer gained an `i2c_freq_hz` param, default
  100000. A board-owned bus running fast and a slow sensor on it is fine.
- **Providers ADOPT rather than collide.** `i2c_new_master_bus()` fails on a
  port that already has a bus, so every block that wants to *create* one —
  the three providers and both `display_touch_*` blocks — looks the port up
  first and only creates it if nobody has. Two blocks on one port is then
  benign whichever runs first, which is what removed `mosaico-touch-hub`'s
  long-standing double-configuration of I2C0.
- **A missing bus logs and fails closed; it never aborts.** The block's
  `attach()` returns the error, the block skips its poll timer, and the log
  names the port. A sensor that isn't there must not take the product down
  with it — but it must not be silent either.

There is **no mixed state and no way back into one**: `scripts/check.py` fails
any block whose slots `#include <driver/i2c.h>`. A single block written the old
way would build, link, boot and be silent on a bus every other block now
creates with `i2c_new_master_bus()`, so it is an error rather than a warning.
`driver/i2c.h` being EOL in IDF 6 and removed in IDF 7 is the smaller reason.

One thing this migration did NOT change, and it is worth knowing: the legacy
header pulled FreeRTOS in transitively (its timeouts are `TickType_t`) and
`driver/i2c_master.h` does not. Seven blocks were relying on that and compiled
only in products where something else happened to include it. They now include
`freertos/task.h` themselves.

**FreeRTOS is not transitive, and `check.py` now says so.** A block whose slots
call `vTaskDelay`, `xTaskCreate`, `pdMS_TO_TICKS` and friends must include
`freertos/task.h` — checked PER SLOT FAMILY, because `driver_*` lands in
`app_driver.cpp`, `logic_*` in `app_logic/<concern>.cpp` and `matter_*` in
`app_matter.cpp`, and an include in one family does nothing for another. The
gap is latent by nature: the block is fine in every product it has been tried
in and breaks the day it is the only one in its file. Two blocks still carried
it when the rule was written — `drivers/ds18b20` and
`behaviors/identify_relay_click` — and the rule found exactly those two.

## Video streams

The contract is `base_firmware/components/app_config/include/app_frame.h`.
A frame says what it is: raw pixels (`rgb565`, `rgb565_be`, `rgb888`, `gray8`,
with size and stride) or one encoded unit (`h264`, `h265`, `mjpeg`), plus
`APP_FRAME_SYNC` where a reader can start (an encoded unit that decodes on its
own; every raw frame).

A block that PRODUCES frames provides a named video stream, and blocks READ it
by that name, the way driver params join blocks:

```yaml
- block: device_types/camera           # output_video: CAMERA by default
- block: behaviors/motion_frame_diff
  prefix: MOTION
  cfg: { input_video: CAMERA, motion_param: APP_DRIVER_PARAM_OCCUPANCY }
- block: behaviors/display_frame
  prefix: VIEW
  cfg: { input_video: CAMERA, fps: 10 }
```

Two things differ from a param. A stream has exactly ONE provider. And the name
is the picture, not its bytes: each reader says what format, size and rate it
wants, and the provider converts.

Each side is declared in `block.yml` (strings are templates rendered with the
instance's cfg; `name` is always one cfg param):
- `provides_video: {name, symbol, header, component, formats, max_raw}`; the
  block exports a `const app_frame_source_t` (open/acquire/release, optional
  set_active).
- `reads_video: {name, show, header, component, formats, width, height, fps,
  active}` (width/height/fps are C expressions); the block exports
  `esp_err_t <show>(const app_frame_t *)`. Make the param behind `name`
  `required: true` when the block has no other input, or `default: ""` when
  product code may hand it frames instead.

A block may declare both: it reads one stream and provides another under its own
name (`CAMERA` → `CAMERA_BOXES`).

The generator writes `components/app_frames` (one route, a pump task, per
reader: open the provider with the negotiated format at the reader's size and
rate, acquire → show → release) and starts the pumps from a `logic_start`
contribution (`app_frames_start()`, run by `zc_behaviors_start()` after every
block's and the product's init, so each side is up first); app_main is
untouched. A provider that refuses to open is retried every second, logged once.
A product where nothing reads video gets none of it. The format is the reader's
first that the provider delivers. A reader with `active` is asked before every
pull: while it answers false the pump pulls nothing and calls the provider's
`set_active(false)`, and it stops delivering to that route.

`checkVideo` (engine/src/video.ts) is the one resolver for the validator and the
generator. A name nothing provides, two providers of one name, or no format in
common is an error naming the product's streams. So is one raw reader more than
a provider has room for: `provides_video.max_raw: { sdkconfig, default, minus }`
is the product's value of `sdkconfig` (else `default`) minus `minus`, and
`minus` may itself be a Kconfig value plus a constant
(`{ sdkconfig, default, plus }`), so a reserve the firmware reads from Kconfig
is counted the same way here (encoded readers do not count). `check.py` checks
every declaration (keys, `name`, formats, `max_raw`), and fails a block or
framework sidecar that sets a `max_raw` key to anything but its `default`, since
the validator cannot see a framework's sidecar values. A reader's `show` and
`active` run on its route's pump task.

## The camera: one camera, every consumer a sink

There is exactly one camera implementation: `frameworks/vision`'s
`zc_camera.cpp`, driving media_stream's capture pump. Every application is a
SINK on it — the KVS SDK is built that way, and vision adds no layer of its own:

```
video_pump_task ──► raw-frame bus (video_raw_sink)
                     ├─ "h264-enc"  the SDK's encoder sink ──► encoded bus (video_sink)
                     │                                          └─ "webrtc"
                     └─ detectors, previews, inference   (zc_camera_raw_sink_open)
```

| Piece | Owns | Why there |
|---|---|---|
| `frameworks/vision` | THE camera (`zc_camera_*`: lifecycle, raw sinks, the encoded interface); detectors report on the param bus, not through it | it is the subsystem, and only a framework block can ship a `components/` subtree — hence the `${KVS_SDK_PATH}` media_stream dependency |
| `device_types/camera` | "this product HAS a camera": the capture geometry as instance `params`; on a RainMaker node that streams, also the `esp.device.camera` binding (per-node channel, credentials from the node certificate) | a device_type is an INSTANCE block, so geometry stops being target-agnostic Kconfig |
| `frameworks/webrtc` | the TRANSPORT only — signaling, peer connection, SNTP, credentials, audio | it consumes `zc_camera_encoded_if()`; it does not initialise a camera |
| `behaviors/display_frame` | ANY picture on the screen: a display card (or `full_screen`) showing whatever frame `<prefix>_show()` is handed, converted and scaled to fit. It reads any video stream (`input_video`) and knows no provider and no status | a camera preview is `input_video: CAMERA`, not a camera block; it never cleans the display framework's screen |

**Reading the camera** (see **Video streams**): `device_types/camera` provides
`CAMERA` (`zc_camera_frames`: every reader is a CONVERTED raw sink —
media_stream's hardware converter, counted against the camera-buffer budget; the
encoded stream goes to a streaming transport, not here). Readers:
`behaviors/display_frame` (any raw frame on the screen) and
`behaviors/motion_frame_diff` (grey/RGB565 at its own size and rate). A new
provider (a thermal array, a decoder) or reader is a block with the declaration
— no engine change.

**Consumer APIs, so product code never needs an SDK header.**
- RAW frames (detectors, previews, inference): `zc_camera_raw_sink_open/acquire/release` — converted to the size and fourcc asked for.
- The camera-buffer budget: each raw sink claims ONE buffer; `zc_camera_raw_sink_open` refuses one that would leave the H.264 encoder short (it needs 2), so the camera always starts. The S3 sidecar sets `CONFIG_MEDIA_STREAM_CAM_BUFFER_COUNT=6`: two raw consumers beside the encoder.
- Video-only streaming: `CONFIG_APP_WEBRTC_AUDIO: "n"` in the product's `extra_sdkconfig` (no audio track, microphone and codec never opened). Beside the `audio` framework webrtc sets it itself (`with_frameworks`), so voice keeps the microphone. "Is anyone watching": `app_webrtc_viewer_count()`.

**Which camera block to compose.** Streaming: `device_types/camera` +
`frameworks: [vision, webrtc]`. Detecting: `device_types/camera` +
`[vision]` (+ `rainmaker` / `mqtt` to report) + a detector such as
`behaviors/motion_frame_diff` — see `camera-motion-sensor`.

**Nothing in the camera stack is target-specific, and it must stay that way.**
The camera is whatever media_stream's pump runs on, and vision claims those
chips in `chips:`: esp32s3 (DVP, software H.264 at about 10 fps QVGA, esp_imgfx
converter) and esp32p4 (MIPI-CSI through the ISP, hardware H.264). Vision is
local: a P4 vision product carries no hosted radio, so webrtc (which needs one
there) stays `[esp32s3]`. What differs per chip is what every camera on that chip needs, in
each framework's `sdkconfig.defaults.<chip>`; a new chip is a sidecar, a
`chips:` / `ci_chips` edit and a real build, no code. Do not add
`CONFIG_IDF_TARGET_*` branches or per-target clamps to vision. Every
vision product needs `KVS_SDK_PATH`.

What differs per BOARD — which sensor, which BSP, which pins, the console — is
never in a chip file:
- a board product gets it from its board definition: vision has no per-board
  profiles, because a board BSP brings its own codec stack (esp_codec_dev 1.5)
  that the board manager's (2.x) cannot sit beside: a BSP plus a microphone the
  board manager keeps fails dependency solving;
- so the camera settings are DERIVED from the definition by the framework's
  `board_device_sdkconfig` (vision: the camera's pins and I2C bus for a DVP or
  a MIPI-CSI camera, and on CSI who powers the MIPI LDO; no BSP —
  `esp_bsp_devkit` selected so media_stream's no-BSP path runs, the bus
  shared with the board manager);
- a board with no camera (a custom board, which resolves to the bare
  `<chip>_module`) takes the one the owner wires: `drivers/camera_mipi_csi`
  (P4) or `drivers/camera_dvp` (S3) states it in the board definition's shape,
  and the same `board_device_sdkconfig` derives from it;
- a product with no board gets the reference board in
  `sdkconfig.defaults.boardless.<chip>`.

On S3 the sensor's board-selected mode fixes the capture size (a DVP sensor
cannot be scaled), so `device_types/camera`'s geometry is a request the SDK
answers with a warning.
Vision's S3 profile (`sdkconfig.defaults.esp32s3`) starts each DVP sensor
the catalog knows in a 320x240-class mode: the frame buffers are held twice
(esp_video's and media_stream's, six each), so at 640x480 YUYV they no longer
fit 8 MB of PSRAM and the software encoder fails at boot.

**One camera owner per image, declared as data.** A block that brings a camera
says `owns_camera: true` — `device_types/camera`, and `drivers/ml_person_detect`
(in the ml framework, which runs its own esp32-camera sensor) — and the
validator refuses two in one product. `esp_camera_init()` called twice
reassigns the global `cam_obj`, orphans the first instance's live ISR handle and
frees the first camera's sensor state — a use-after-free in an ISR that builds,
links and boots. The vision framework counts as an owner even with no camera instance (it opens
the capture for every sink and stream), so an `owns_camera` block that does not
require vision is refused beside it. `check.py` fails a block whose slots call `esp_camera_init()`
without the declaration. Detectors are sinks, never owners.

Consequences worth not re-deriving:

- **A consumer opens its sink in `vision_node_init`, which runs BEFORE the
  camera starts.** The SDK lets a sink register before capture is initialised,
  and one registered before the pump starts gets the first frame. The generated
  `app_vision_init()` then calls `zc_camera_start_if_consumers()`.
- **A sink opened later starts the camera for itself** (`zc_camera_ensure_started()`),
  so a preview at run time never waits on a viewer.
- **Vision starts the camera only if a RAW consumer exists** (a raw route
  starts it when the route wants frames, and retries a start that failed). The
  SDK switches its encoder off while no encoded sink is enabled, but a running
  camera still captures; a streaming-only product leaves the start to its
  transport, per session, instead of capturing from boot for nobody.
- **`zc_camera_get_active_resolution()` answers only while capture runs.**
  `zc_camera_encoded_if()` hands out the SDK's capture interface with start/stop
  counted, because the SDK answers BEFORE capture with a guess — its own
  1920x1080 default. Not running means "use `zc_camera_get_profile()`", which is
  the right capture request; reading the guess instead made every
  streaming-only product ask for 1080p whatever its camera params said.

**Ask for the format you want, not the one the sensor emits.** A raw sink names a
fourcc and a size; the converter scales, colour-converts and centre-crops in one
pass and hands back a small private buffer, so a detector asking for `RGB565` at
160x120 needs to know nothing about the sensor's layout (the S3's YUYV). On
the S3 the converter is esp_imgfx in software, on the sink's own task. **zc_camera accepts RGB565 or RGB24 only** — a
`GREY` request is refused at open; derive luma from RGB565 in the detector
(`behaviors/motion_frame_diff`).

**Refusals come at open, and acquire only paces.** `zc_camera_raw_sink_open()`
fails — with `*out` left NULL — for a format the converter cannot produce, the
sink limit, or the camera-buffer budget; the consumer logs and stays idle.
After that `acquire()` returns `ESP_OK` (a frame) or `ESP_ERR_TIMEOUT` (not yet —
it already blocked for the timeout, even before the camera started, so just
retry). Anything else is unexpected: back off a poll interval, never spin.

## Boards (`board.yaml` + `bmgr:`)

**A product.yml never names a board.** A product_configuration says what a
product DOES; what hardware it runs on is a property of one user's product —
the same smart plug is a bare C6 module for one person and an M5 NanoC6 for
the next. Welding a `board:` key into the catalog made 76 general entries
describe somebody's desk, and dragged `ci_chips` along with it.

The board is a SEPARATE document, `board.yaml` (schema `zc-board/1`), handed
to the generator and the validator beside the product:

```yaml
schema: zc-board/1
selected: esp32-c6-devkitc-1   # what the user picked: an esp-virtual-parts board id
chip: esp32c6
bmgr:
  board: esp32_c6_devkitc_1    # resolved bmgr board directory, or null
  resolved_from: exact         # exact | fallback | custom
```

- **`selected` is ALWAYS present.** The user picks hardware even when it is a
  bare module; there is no such thing as a product with no board.
- **`bmgr.board` may be null.** That means no esp-board-manager definition
  exists for that hardware yet — a coverage fact about our packs, not a fact
  about their board. A null degrades to the chip-agnostic path: same tree as
  before, no error.
- **`resolved_from: fallback`** means we resolved to a minimal `<chip>_module`
  board — i.e. we assert only the chip, and nothing on the board is claimed.
  `custom` means the definition travels in the product tree instead of being
  named from a pack.
- **The mapping is DATA, not string munging.** esp-virtual-parts carries
  `bmgr_board` / `bmgr_fallback` in `boards/<id>/board.json` for all 128
  boards. Read it: `m5-*` maps to `m5stack_*`, and the naive
  dash-to-underscore rule only resolves 63 of 128.

When `bmgr.board` resolves, on-board hardware comes from the board definition
and the product's own externally-wired parts are generated into an amend
overlay (`board_amend/`) that `idf.py bmgr -a` merges into the board before
code generation — which is what puts product pins and board pins in front of
one IO-conflict check. The build step reads the resolved name from `.zc-board`
in the generated tree.

**The validator's board pin-conflict check reads INTENT, not just pins.** A
product pin landing on a board-claimed pin is an error — with two exemptions,
each the composition working rather than an accident:

- **Step-aside** (`boardTakesOver` in `engine/src/types.ts` — ONE predicate,
  used by `renderInstances` to drop `replaces_slots` AND by the validator to
  exempt the pins): a `provided_by` block on a board that carries the device
  contributes no pins anywhere, so its cfg pins cannot conflict. The two sides
  used to re-derive this separately and diverged — the generator stepped a
  hand-pinned display aside while the validator threw an 11-pin wall for the
  same product + board. On a board WITHOUT the device the block keeps its init
  and its pins conflict-check normally. A mapping with no `provided_by` (an
  amend part like drivers/relay) is never exempt: its pins are real claims.
- **Adapter binding**: an instance whose mapping binds a board device by name
  (`provided_by` + `device_param`) exempts the pins THAT device claims (its
  own config plus the peripherals it references), so a companion block sharing
  the bound button's GPIO is asking the owner, not fighting it. And a plain
  pin conflict with a bindable device names the adapter as the fix
  ("use drivers/board_button (cfg.device: boot_button) instead of wiring your
  own on gpio 9") — derived from the catalog, so a new adapter names itself.

**A bus PROVIDER on a board-provided port is an error, not a merge.**
Consumers adopt a board-owned bus; a `provides_bus` instance (or any bmgr
peripheral fragment with a `config.port`) whose type+port the board already
provides means `esp_board_manager_init()` runs `i2c_new_master_bus()` twice on
one port and aborts at boot — a product that validates, builds and dies.
Checked in the validator AND in `buildBoardAmend` (for a product generated
without validation); the fix line is always "drop the instance — consumers
adopt the board's bus".

**The catalog carries board files for the SAMPLE products only** — the ones
that exist to exercise this path in CI (`mosaico-bmgr-probe`,
`c6-devkit-board-relay`, `mosaico-room-panel-board`, `c6-devkit-plug` — the
adapter sample: the devkit's own BOOT button + WS2812 through
`drivers/board_button` / `drivers/board_led_strip`, relay via the amend —
and `mosaico-pinned-panel-board`, the step-aside sample: hand-pinned CO5300 +
CST9220 blocks on the board that already carries both). `generate()` and
`scripts/validate.mjs` pick a board file up from there when the caller passes
none; a host that owns the user's board file passes it explicitly. No other
product has one, and none should grow one — `scripts/check.py` refuses a
`board:` key in any product.yml.

A block joins the amend by DECLARING a `bmgr:` mapping. Nothing is inferred
from param names — a guess here writes pin claims and init code for hardware
the engine does not know, and a wrong guess is a board definition that is
confidently wrong. A block with no `bmgr:` contributes nothing and behaves
exactly as it always did, board or no board.

```yaml
bmgr:
  init: board_manager        # required word: who owns the hardware at boot
  replaces_slots: [driver_init]   # dropped when a board owns the line — ONE owner
  provided_by: display_lcd   # …but ONLY on a board that already HAS this
  requires:                  # an instance outside them keeps its OWN init + a warning
    - cfg: active_level
      equals: 1
      reason: <printed verbatim in GenerateResult.warnings>
  peripherals:
    - name: gpio_{{prefix_lc}}_relay
      type: gpio
      config:
        pin: '{{cfg.gpio}}'
  devices: [...]             # same substitution rules
```

- **Two shapes of mapping, and `provided_by` tells them apart.** A relay is
  wired TO a board and never on it, so its pins belong in the amend and its
  `replaces_slots` applies on ANY board. A PANEL is the opposite: it arrives
  soldered, the board definition already describes it, and the block has
  nothing to add — it must step aside so the board's own device is the one
  owner. `provided_by: <board device type>` marks that second shape, and it is
  checked against the board's own `board_devices.yaml`: on a board with no such
  device (a bare devkit with a panel wired to its header) the mapping does not
  apply and the block keeps its init, pins and all. Without the gate, that
  product would lose its screen with nothing in the tree to say why.
- **`requires:` is a gate, not a filter.** A mapping hands a physical line to
  code the block author did not write; an instance outside what the author
  vouched for stops generation instead of silently dropping out of the amend
  (which would look exactly like a block with no mapping).
- **`periph_gpio` cannot drive an ACTIVE-LOW output safely.** It calls
  `gpio_config()` *before* it writes `default_level`, and the output register's
  reset value is 0 — so an active-low load is ENERGIZED for the gap between the
  two calls, i.e. a pulse to a garage-door opener on every boot. This is the
  same rule as *Actuators must be born safe* above, and it is why
  `drivers/relay` guards `active_level: 1`: an active-low instance keeps the
  block's own init, which writes the idle level first. Any new output mapping
  needs the same guard until bmgr can set a level before driving.
- **Quote any value that starts with `{{`.** `pin: {{cfg.gpio}}` is a YAML
  *flow mapping*, not a placeholder, and fails to parse. Write
  `pin: '{{cfg.gpio}}'`. A placeholder that is the WHOLE value keeps its type,
  so that emits `pin: 4` — an int, which is what bmgr's typed schema wants —
  while `gpio_{{prefix_lc}}_relay` is ordinary string interpolation.

### Shared bmgr fragments (`shared_key:`)

The mapping above is per-INSTANCE, which is right for a relay (one instance,
one line) and wrong for a bus: six sensors on one I2C port would emit six `i2c`
peripherals, and bmgr merges same-named entries **field by field**, so which
SDA pin the bus really runs on would be decided by instance order.

An entry carrying `shared_key:` describes a resource several instances share:

```yaml
peripherals:
  - shared_key: 'i2c-{{cfg.port}}'     # templated: identity of the RESOURCE
    name: 'i2c_zc_{{cfg.port}}'        # NOT {{prefix_lc}} — same name for all
    type: i2c
    config:
      port: '{{cfg.port}}'
      pins: { sda: '{{cfg.sda_gpio}}', scl: '{{cfg.scl_gpio}}' }
```

The first instance resolving a given key emits the fragment; later ones
resolving the SAME key emit nothing; a later one resolving the same key to
**different YAML fails generation**, naming both instances and every field they
disagree on. "One bus, two opinions" is a real disagreement about hardware, and
the one thing that must never be resolved by last-writer-wins. `shared_key` is
ours: it is stripped before the fragment is written, because bmgr's schema has
no such field. Nothing about it is I2C-specific — an SPI host, a shared LEDC
timer or a shared UART use it identically.

> **The phase-3 caveat is GONE.** It used to read: bmgr's `i2c` peripheral
> speaks `driver/i2c_master.h`, the `requires_bus` sensors spoke the legacy
> `driver/i2c.h`, the two cannot own one port, so on a board those sensors
> could not ride the bus and the validator refused the composition. Every I2C
> block moved to the new API, so a board-owned bus and a product-owned one are
> now the same bus to a consumer. `mosaico-room-panel-board` is the product
> that proves it: two sensors on a bus it does not own, no `peripherals/i2c_bus`
> instance and no SDA/SCL anywhere in its file.

### The board as a display CONTRIBUTOR

The mapping above is how a block gets OUT of the way. Something still has to
drive the screen, and on a board that carries one, that something is the board.

When a board's `board_devices.yaml` declares a `display_lcd` device, the
generator has the display framework FETCH its handle
(`esp_board_manager_get_device_handle("display_lcd", …)`) rather than run an
`esp_lcd_*` bring-up of its own; an `lcd_touch` device is registered against
that display the same way. The code renders into the ordinary
`display_node_init` slot from the same synthetic board contributor that emits
`{{board_init}}`, so ordering is already right: board init runs before
`app_driver_init()`, and `app_display_init()` after both.

**Scene mode (`ui: scene`) draws with ESP-GSP instead of LVGL.** A product
with `ui: scene` beside `frameworks: [display]` gets a JSON scene under
`scenes/` (a seed at the panel's size, and a README on how to write one) and
an `app_display` that starts the GSP runtime on the panel
(`engine/src/frameworks/display-scene.ts`). The panel is bound through the
`present_includes` / `present_node_init` slots, the scene twin of the
`display_*` pair: the board contributor fills them for a board's own screen,
and a panel or touch driver block carries them beside its LVGL slots. The
engine swaps the display block's LVGL packages and Kconfig for the esp-gsp
pin, and copies the block's `fonts/` only into a scene tree. It refuses, at
generation and in the validator: an unknown `ui:` value, scene mode without
the display framework, a device type that draws a card, a panel block with no
`present_node_init`, a board screen whose size its definition does not state,
and esp32h2. Tested by `engine/tests/display-scene.test.mjs`.

Three things this rests on:

- **A handle, not a re-init.** `esp_board_manager_init()` has already made the
  bus, the panel IO, the reset, the mirror/swap and `disp_on`. Doing it again
  is not a redundancy — `spi_bus_initialize()` on a host the board already
  claimed returns `ESP_ERR_INVALID_STATE` into an `ESP_ERROR_CHECK`.
- **Read from the board, never from its name.** The device list comes out of
  the board's own YAML at generation time. Matched on `type:`, called by
  `name:` — usually the same word (bmgr's canonical `display_lcd`), but they
  are different things and a board may name its panel something else.
- **A display product with no panel fails GENERATION.** Not at runtime, and
  not on a bench: if no block and no board provides one, the tree is refused,
  and the error says which of the two it was (including "the board pack could
  not be read").

Measured on the ESP-Mosaico, `mosaico-room-panel` vs `mosaico-room-panel-board`
(esp32s31, same frameworks): 1,980,976 B → 2,114,048 B. Re-measured after the
board twin moved to the board's own status LED (`bmgr.device_param`, below),
same pair, same run: **1,992,816 B → 2,125,584 B** — the gap is unchanged at
+132.8 KB, and both sides drifted the same ~11.6 KB upward with the toolchain.
The collapse itself is
nearly free — `app_display` and `app_driver` lose 138 B between them, because
the init MOVED into `esp_board_manager` rather than disappearing. The +130 KB
is the board bringing up everything ELSE it carries: the ES8311 codec
(+22.8 KB) and its I2S driver (+28 KB), the board's buttons (+4.8 KB), PSRAM
the board correctly asserts (+4.4 KB), the board manager itself (+20 KB) and
`gen_bmgr_codes` (+3 KB). What a board product pays for is the WHOLE board.
Trimming that is phase 4's `init_skip` question, and this is the number it
should be measured against.

### Driving a board's OWN device (`bmgr.device_param`)

The display path works because the display framework has a slot the board can
fill. Most on-board hardware has no framework behind it: a board's status LED
is a `gpio_ctrl` device with a handle sitting there and nothing that fetches
it. An **adapter block** is that fetcher — three exist:
`drivers/board_gpio_ctrl` (a `gpio_ctrl` output), `drivers/board_button`
(a `button` device — dev_button is built ON iot_button, its handles ARE
`button_handle_t`, so the adapter registers an ordinary `iot_button_register_cb`
and creates nothing; it must NOT go through `app_button_get_or_create`, which
would make a second iot_button device on a pin the board's device owns), and
`drivers/board_led_strip` (a `led_strip` device — an OBSERVER via
`app_driver_register_solution`, never a `driver_apply_cases` owner, because an
indicator's param is usually owned by the relay whose state it shows and a
second `case` on one param is a duplicate-case compile error).

Both input and LED adapters carry the surface a product actually needs, so
nobody reaches past them for the raw handle (2026-10). `board_button` does
single click (optionally toggling a bool), double click, long press — each
calling a weak `<prefix>_on_*` hook the product overrides — and an optional
`factory_reset_ms` hold, all on the board's own handle; `double_click_ms` sets
the window, because boards ship 100-180 ms, which people cannot double press
in. `board_led_strip` renders full colour (HSV, Matter's 0-254 scales) when a
`hue_param` is bound, and is the fixed-colour on/off indicator otherwise.
Before this, a gesture or a coloured board LED meant learning iot_button,
dev_button and led_strip from source — 143 of one product's lookups.

`drivers/board_audio_codec` (an `audio_codec` device, 2026-10) is the fourth:
it takes the codec handle the board manager already opened, reads the MCLK
ratio from the codec's own I2S peripheral config (esp_codec_dev 2.x needs it
at open; a mismatch is silence with no error), and keeps speaker_es8311's
tone/volume/mute contract so the sound framework drives it unchanged. It
declares `esp_codec_dev` in its own idf_component.yml — the board manager pulls
it in only behind a Kconfig gate, and that gate dropped it from two products'
builds. The sound framework's sequencer drives whichever instance declares a
`tone_param` (it used to match `drivers/speaker_i2s` by id, which left
speaker_es8311 silent under `sound`).

A board's `custom` devices (`type: custom` + `chip:` — the Mosaico's bmi270,
bmm150, bq27220) have no generic handle shape, so there is no adapter for them.
The bus-sensor block for the part (`imu_bmi270` …) drives one through the
board's own I2C bus with no pin, and declares `board_part: <chip>` so a host
can name it for that device (the platform's get_board does). Discovery only —
generation ignores the field. A device the board marks `init_skip` (the
Mosaico's `imu_sensor`, whose init uploads the BMI270's configuration) is
brought up by nobody unless asked: `imu_bmi270`'s `board_device` names it, and
the block calls `esp_board_manager_init_device_by_name()` for it, falling back
to its own bring-up when that fails or the build has no board manager.

```yaml
bmgr:
  init: board_manager
  provided_by: gpio_ctrl   # board device TYPE — which handle struct comes back
  device_param: device     # cfg key holding the NAME — which of them
```

- **The block states NO pin**, and that is the whole mechanism. The board
  claims the line for its own device, so a product claiming it too is an IO
  conflict — correctly. `mosaico-room-panel-board` could not drive the
  Mosaico's orange LED at all before this: pointing `drivers/relay` at GPIO 3
  collides with the board's `gpio_status_led`, so the product drove an
  externally-wired relay on GPIO 4 instead. The way to use someone else's pin
  is to ask them for it.
- **TYPE and NAME are both needed**, unlike the display case where "the first
  panel" is a fair answer. A board carries several devices of one type — the
  ESP-Mosaico declares `status_led` AND `vibration_motor`, both `gpio_ctrl` —
  so first-of-type would silently drive the wrong one.
- **A board-device adapter is board-ONLY and CHECKED.** No board, an unreadable
  pack, or no such device on the board all fail GENERATION, and the error names
  the devices the board does have (the usual mistake is a spelling). Unchecked,
  every one of those generates, compiles, links, boots and reports itself in a
  single `ESP_LOGE` at startup.
- **`dev_gpio_ctrl_init()` drives the line to `active_level` at board init**,
  whatever `default_level` says — so the device is ON by the time
  `app_driver_init()` runs. The adapter deasserts first thing. On an LED that
  is a boot flash; on a relay or a motor the same adapter can drive, it is a
  pulse to the load. Same rule as *Actuators must be born safe*.

## Generator

The engine lives in-repo at `engine/src/` (`generator.ts` / `validator.ts` /
`loader.ts`); `engine/dist/` is gitignored, so run `npm run build` first.

```bash
npm run build
node scripts/generate.mjs <product-id> --chip <chip> [--out <dir>]
```

Reads `product_configurations/<id>/product.yml` → loads instance blocks + framework
blocks → renders slots → copies the base `firmware/` tree + selected
framework components → emits a buildable firmware tree at
`_generated/<id>/`.

Engine layout: `engine/src/generator.ts` runs `generate()` and owns the shared
files (app_driver, app_config, app_logic, sdkconfig, CMake, the board). Each
framework that generates its own `app_<fw>.cpp` has a module in
`engine/src/frameworks/` with that code and the files it writes, listed in
`frameworks/index.ts` in write order. Helpers they share are in
`engine/src/generator-common.ts`.

```bash
# Build the generated tree
cd firmware/templates/_generated/<product-id>
idf.py set-target esp32c6 && idf.py build
```

## Validation

```bash
npm run build && node scripts/validate.mjs --strict
```

Catches:
- Param-type conflicts across blocks (e.g. one block says `bool`,
  another says `u8` for the same `APP_DRIVER_PARAM_*`)
- Params published-with-no-consumer or consumed-with-no-producer
- Missing block references in product.yml

## Block tests (`tests/` beside a block)

A block's tests live in a flat `tests/` folder beside its `block.yml` or
`service.yml`: a setup (`<name>.yml`, `zc-block-test/1`: the product to compose
the block into), Unity cases (`test_*.c`) and an optional host script
(`pytest_<block>.py`). `scripts/block-tests.mjs` checks them (part of
`validate:blocks`) and generates each test firmware; `scripts/test-block.sh`
builds it and runs the cases in esp-emu; the `test:blocks` CI job runs the
tests an MR reaches. The folder is never published (`assemble_blocks.py`), and
a change in it builds no product (`ci-affected.sh`). The contract, the tiers
and the secret rules are in **`tests/emu/README.md`**; `tests/emu/selftest/` is
the harness tested on itself.

**A new block comes with its `tests/`, and a change to a block changes its
tests in the same merge request**, run with `scripts/test-block.sh
<kind>/<id>` before it is proposed. What the cases must cover is the README's
"What to cover" list.

## Chips

Products are chip-agnostic *as catalog entries*, but a generated tree is built
for ONE chosen chip: `generate()` takes a required `chip`, and only that chip's
sdkconfig is merged into the single `sdkconfig.defaults` — no per-chip files are
emitted. A chip is supported by its entry in `engine/src/hardware.ts` — the
default devkit, its usable GPIOs (flash/PSRAM/board-reserved pins already
excluded) and radio features. `chipCapabilities()` reads it, the validator's pin
check reads it, and the agents get their pin budget from it. `features` is what
is on the die; a radio that comes from a companion chip goes in `hostedFeatures`
instead, never in `features`. `generate()` validates `chip` against
`CHIP_MODULES`.

**`target: <chip>`** scopes ANY block to one chip — of any kind (driver,
behavior, framework, sdkconfig fragment). A block with `target:` contributes
only when generating for that chip and is skipped otherwise; a block with no
`target:` is chip-agnostic and always applies (the default). It is the general
"this is meaningful on one chip only" filter, honored uniformly across
instances, frameworks and product-selected fragments (`targetMatches` in the
generator). `check.py` fails a `target:` that is not in `chips.txt`.

The built-in users of it are the **chip base blocks**
`code_blocks/sdkconfig-fragments/<chip>/` — an OPTIONAL `sdkconfig_fragment`
marked `target: <chip>` carrying only what is silicon-specific in its sidecar
`sdkconfig.defaults`, which the generator AUTO-emits for the selected chip by
that name (no product lists it). Only two chips have one: `esp32h2` (the
Thread-only stack — no Wi-Fi) and `esp32p4` (the hosted-radio wiring). Universal
defaults (flash size, size opt, logging) live in `base_firmware/sdkconfig.defaults`,
BLE/Wi-Fi enablement lives in the frameworks that use them, and a key that only
restates a Kconfig default is left out — so every other chip is fully covered by
the common base + frameworks and has no chip base at all. The generator merges a
present chip base in low in the file (a floor the block/fragment/product
contributions sit on top of), so it decides which choice symbols a product can
win. `y`/`n` in the sidecar MUST be quoted (`="y"`) — an unquoted value is
parsed as an int by `assemble_blocks.py`.

Current set: esp32, esp32c3, esp32c5, esp32c6, esp32h2, esp32p4, esp32s3,
esp32s31 — `chips.txt`, the one list `check.py`, `build-product.sh`, the CI
matrix and `Dockerfile.ci` read. A chip joins it only after a real build.

**A framework declares the chips it builds for** — `chips:` in
`code_blocks/frameworks/<fw>/block.yml`, every name from `chips.txt`
(`check.py` enforces both). CI builds a framework only on the chips it claims,
so proving a framework on a new chip is: build it for real, add the chip here.
The platform's framework registry (`supportedChips`) must say the same thing;
a change to one is a change to both.

**A framework also declares `radio: true|false`** — does it need a radio (a
transport, a mesh, a BLE link, the internet) or is it entirely on-device (a
screen, a speaker, a microphone)? The platform's `frameworks/radio.ts` split,
written here too and checked the same way. The generator acts on it for the
**ESP32-P4**: the base manifest pins the ESP-Hosted stack (`esp_wifi_remote` +
`esp_hosted`) for that chip so a networked product keeps the `esp_wifi` API,
but a tree whose frameworks are all local gets the two dropped
(`P4_HOSTED_PACKAGES`). Linked whole-archive, the stack cost the voice product
278 KB of app (measured, ESP-IDF 6.2) for nothing it could send.

**Defaults.** `base_firmware/defaults.yml` lists behaviors every product gets;
a framework's `defaults:` adds its own. The generator appends them as ordinary
instances unless the product lists the block or names it in `exclude:`. A
default must be a chip-agnostic behavior with no required cfg (`check.py`).

**Deprecated components.** `base_firmware/deprecated_components.yml` names the
registry components a product should no longer use and what replaces them
(today `espressif/cjson` → `json_parser` + `json_generator`). The platform's
component tools read it from the published catalog, so a new entry needs no
platform release. `check.py` fails a block that depends on a listed component
unless the entry names that block under `allowed_in`. Neither file is copied
into a generated tree.

**Voice fits 8mb-voice on every chip — on esp-sr 2.4.x.** The audio block pins
`~2.4.7` on purpose: 2.5 added an esp-dl dependency that is 860 KB of code the
framework never calls, and it turned a 1.33 MB S3 image into 2.44 MB (over the
2.25 MB slot). Every "the S31/P4 overflows 8mb-voice" reading of Aug–Sep 2026
was that payload, not the chip. Bumping esp-sr is a measured change.

**esp32p4 has no radio of any kind** — no Wi-Fi, no BLE, no 802.15.4 — which
is why its `features` list is empty. All connectivity belongs to a companion
chip (a C6 on the Function EV board) reached over ESP-Hosted:
`esp_wifi_remote`, pulled in by a `target in [esp32p4]` rule in
`base_firmware/main/idf_component.yml`, keeps the esp_wifi API working, and the
companion's slave firmware must be flashed separately (see the header of the
`sdkconfig-fragments/esp32p4` chip block). The `target in [esp32p4]` component
rules are NOT sdkconfig, so they stay in `base_firmware/main/idf_component.yml`
— only the P4 sdkconfig keys live in the chip block. Three consequences:

- `CONFIG_SOC_WIFI_SUPPORTED` is **false** on P4, so Wi-Fi-conditional slot
  code needs
  `#if CONFIG_SOC_WIFI_SUPPORTED || CONFIG_SOC_WIRELESS_HOST_SUPPORTED`.
- `CONFIG_BT_*` symbols exist, but the controller is remote, never local.
- Matter runs **dual-stack** here where every other chip is IPv6-only:
  `eppp_link`, which comes along with `esp_wifi_remote`, does not compile
  against an IPv4-less lwIP. IPv4 is on by default (`CONFIG_LWIP_IPV4=y`) and the
  matter block does not disable it, so P4 is dual-stack with no extra keys — but
  a P4 product must never add an IPv6-only / Thread override (e.g. the
  `matter_thread` fragment, which is meaningless on P4 anyway) or eppp_link
  fails to compile.

**BLE on P4 needs one extra piece**, already in place — worth knowing
about before touching either. `CONFIG_ESP_HOSTED_ENABLE_BT_NIMBLE=y` builds
esp_hosted's VHCI glue, which implements NimBLE's `ble_transport_*` entry
points against the companion's controller; esp_matter then drives
`nimble_port_init()` as it does anywhere else. That glue only self-binds on
esp_hosted's **2.x** line, which is why `main/idf_component.yml` pins it there
for P4 — 3.x turned it into a feature the app has to start explicitly, and
esp_matter never makes that call.

## When you need a new block

> **Matter device_type blocks: generate the slots, don't hand-write them.**
> The `esp-code-blocks` MCP server emits the five `matter_*` slots
> (endpoint creation, feature claims, attribute↔driver wiring) spec-checked for
> any device type × feature combo. Generate with it first and hand-edit only
> what it can't know; catalog device_type blocks are the fallback, hand-written
> data-model code the last resort. Drivers, behaviors, and non-Matter blocks are
> hand-authored as before.

> **Some Matter device types need a delegate — and the catalog already says which.**
> Some clusters require an application-defined *delegate* (OperationalState, a
> ModeBase mode cluster, ValveConfigurationAndControl, and the like): the generic
> server handles the data model, and calls the app's delegate for commands and for
> list data it cannot know. A device type carrying one needs that C++ delegate, not
> just endpoint creation. An unimplemented one is not silently
> incomplete — it is flagged in `block.yml` by `matter_wiring: endpoint_only`
> with a `matter_wiring_note` naming what it still needs (often "…delegates").
> `scripts/check.py` keeps that field honest against the slots: a device_type
> with no `matter_*_cb_cases` slots MUST declare `endpoint_only`, and one that
> has them MUST drop it — so the marker can never drift from reality. Scan the
> catalog for the stubs with `grep -rl 'matter_wiring: endpoint_only'
> code_blocks/device_types`.
>
> To implement one, do NOT hand-write the delegate contract from memory: a wrong
> terminator convention, a missing command declaration, or a mis-threaded report
> compiles and links cleanly and is then silent on the device — the exact failure
> the block system exists to prevent, and one only hardware testing catches. The
> canonical reference delegates live in the **Matter KB**; the agent retrieves one
> through its Matter knowledge tool and adapts it. The KB covers the esp_matter
> side only — the ZeroCode side (param-bus wiring, the reporting path) is shown by
> any device_type block that already carries a delegate; read its `slots/`. Once a
> stub gets its delegate, drop `matter_wiring: endpoint_only` — `check.py` insists
> on it the moment `matter_*_cb_cases` slots exist.

Use an existing block as a template. The pattern is consistent: a
`block.yml` with metadata + slots, and a `tests/` folder (see **Block tests**). For drivers/device_types/behaviors,
the slot targets are documented above. For frameworks, supply a
`components/app_<name>/` subdir; the generator copies it whole. CMake the
framework needs at project level goes in `cmake/pre_project.cmake` (compile
options, before `project()`) or `cmake/post_project.cmake` (patches to managed
components, after it); the generator copies them to `cmake/frameworks/<name>/`
and the base CMakeLists includes them, so a product without the framework never
runs them.

**`app_logic` and `app_driver` compile every `.c` / `.cpp` in their directory**
(`file(GLOB … CONFIGURE_DEPENDS)` in their CMakeLists, skipped in IDF's
script-mode requirement scan, where the flag is an error). A product adds a
source file there with no CMakeLists edit, and a new file is picked up on the
next build; a stray copy of a file in either directory is compiled too.

**A block's own source files** go in `src/` beside its `block.yml`, flat:
`.c`, `.cpp` and `.h` files only (no links; dotfiles are ignored), each named
`<block>.<ext>` or `<block>_<name>.<ext>` after the block's own id. For code too large to live as slot text — a
client library other blocks share through `requires_blocks:` — and copied
verbatim (no `{{…}}`), once per block however many instances it has, only
when the product composes the block for the chip being generated (`target:`
holds). `.c`/`.cpp` land in the generated `components/app_logic/` (compiled
by its glob; an older base that lists its `SRCS` gets them added), `.h` in
`components/app_logic/include/`, so a `logic_*` slot, another source or
`main/` includes one as `#include "<name>.h"` (nothing else requires
app_logic: a `driver_*` or framework slot cannot), and a header that `.cpp`
code includes needs its own `extern "C"` guard. They share that directory with
every other block's and with what the engine writes there
(`APP_LOGIC_GENERATED_FILES` in `engine/src/generator.ts`), and a header would
shadow any component's public header of the same name. The naming rule only
ties a name to the block's id: it does not keep out a component header that
starts with that id (`drivers/button` shipping `src/button_gpio.h` would shadow
espressif__button's), and nothing can check managed components, which arrive
at build time — so pick a `<name>` no component the block may meet ships.
`check.py` and the generator both refuse a name that breaks the rule, and a
name another block, the engine, the base or a framework component has (a
block `app` naming `app_utils.h`).
Each file is its own translation unit: `check.py` applies to it the slot rules
that hold per file — the legacy `driver/i2c.h` ban, the FreeRTOS include
(directly or through one of the block's own headers), a bus call needing
`requires_bus`/`provides_bus`, the factory-reset rules and `owns_camera` —
and not the slot-family ones (extern linkage across families, `reacts`). A
component the sources need beyond app_logic's own list is the block's
`cmake_priv_requires: { app_logic: [...] }`. A framework ships `components/`
instead and may not have `src/`.

**A product's own component requirements go in `app_logic/product.cmake`.**
Product code there that needs a component the generated list lacks
(`esp_http_client`, `json`, …) sets `PRODUCT_PRIV_REQUIRES` in
`components/app_logic/product.cmake`; the generated CMakeLists clears the
variable, `include()`s the file `OPTIONAL`ly and appends it to `PRIV_REQUIRES` —
outside the script-mode guard, so IDF's requirement scan sees it too. The
engine never writes `product.cmake`, while it rewrites the CMakeLists on every
generate, so an edit there is lost. `generate()` starts from an empty output
directory, so keeping `product.cmake` (like any file the product added) across
a re-generate is up to the caller that holds the product's tree. `applyCmakePrivRequires` merges block
requirements only into a line that STARTS with `PRIV_REQUIRES` (it used to take
the first occurrence anywhere, comments included). Tested by
`engine/tests/product-cmake.test.mjs` (a `cmake -P` stand-in for the scan).

**Out-of-tree SDKs.** A framework whose dependencies are not on the ESP Component
Registry consumes them as local `path:` deps written as `${SOME_SDK_PATH}` in a
**component-level** `idf_component.yml` (see pitfall 8). That variable must already
be exported when `idf.py` runs — **the build environment provides it** (ZeroCode AI's
image and the CI images bake the SDK at `KVS_SDK_REF` and export it; never `git_clone`
it into a product) — because
the component manager expands it while resolving dependencies *inside* `project()`,
before any component's own `CMakeLists.txt`. There is no configure-time hook to fetch
source with: nothing in the firmware tree can supply the path late, and an unset
variable fails resolution with an explicit "Environment variable X is not set".
Repos the platform clones itself land in `../third_party/<name>`, a sibling of the
firmware tree, which `base_firmware/CMakeLists.txt` adds to `EXTRA_COMPONENT_DIRS`.
See `frameworks/vision` and `scripts/ci-kvs-sdk.sh` for the pattern.

Watch out for these common authoring pitfalls:
1. **Cross-TU statics.** `logic_*` slots are now grouped by concern into
   separate files under `app_logic/` (e.g. `persist.cpp`, `indicator.cpp`),
   and `driver_*` slots land in `app_driver.cpp` — each a separate
   translation unit, so a `static` in one isn't visible in another. A
   behavior's own `logic_statics` + `logic_init` land together in its
   concern file, so keep state + the functions that touch it in the same
   slot family.
2. **Missing `cmake_priv_requires`.** A `#include <foo.h>` in a slot
   needs the relevant component listed under
   `cmake_priv_requires.<component>` or you'll get
   `fatal error: foo.h: No such file or directory` at compile time
   even though the dependency was downloaded.
3. **Matter attribute writes off the CHIP thread.**
   `esp_matter::attribute::update(...)` takes the CHIP stack lock itself, so
   it is safe from a driver callback, a sensor poll timer or a console
   command, but only for an attribute esp-matter stores (rule 5). A cluster
   setter or any other direct CHIP data-model call does not lock: off the
   Matter event-loop thread it trips `AssertChipStackLockedByCurrentThread`
   and aborts at runtime (compiles fine, so only functional_testing catches
   it). Hold `esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);`
   around it, as the sensor device_types do; it does nothing on the Matter
   thread, which already holds the lock.
4. **Zigbee ZCL writes off the Zigbee task need the stack lock.** Any
   `ezb_zcl_*` call from a driver callback, timer, or console command
   must be wrapped in `esp_zigbee_lock_acquire(portMAX_DELAY)` /
   `esp_zigbee_lock_release()` — it compiles fine without and corrupts stack
   state at runtime (same class as the Matter chip-stack-lock rule above).
   The generated `zigbee_driver_cb` scaffolding does this; keep the
   discipline in any hand-written additions.
5. **Some attributes are served by a CHIP cluster object, not esp-matter
   storage.** That is every cluster esp_matter has an integration for under
   `components/esp_matter/data_model_provider/clusters/` (the measurement
   clusters, BooleanState, OccupancySensing, AirQuality, ClosureControl,
   FanControl, SmokeCoAlarm, …) and every attribute flagged
   `MANAGED_INTERNALLY`. `attribute::update()` refuses such an attribute with
   `ESP_ERR_NOT_SUPPORTED` unless it is writable, and the controller never sees
   the value — check that return, or the failure is silent in practice. Most
   integrations export the cluster object (`FindClusterOnEndpoint`,
   `GetClusterInstance`) and the measurement ones a `SetMeasuredValue`; for one
   that exports nothing, look the cluster up in the provider registry, as
   `device_types/air_quality_sensor` does for AirQuality. How to change one depends
   on how the server's `Read()` sources that attribute — look it up per
   attribute, not per cluster; the same cluster mixes both:
   - **The server keeps it itself** and exposes a setter (`OperationalState` via
     `SetOperationalState`, `CurrentMode` via `UpdateCurrentMode`): call the
     setter; it stores and reports. Setters are `[[nodiscard]]` with differing
     return types (`Status` vs `CHIP_ERROR`); an unchecked one fails the build.
   - **The server asks the Delegate** on read (`ActivePower` via
     `GetActivePower`, `OperationalStateList` via `GetOperationalStateAtIndex`,
     `SupportedModes`): you own the value. Change your backing data, then mark
     the attribute dirty — the cluster's own helper if it has one
     (`ReportOperationalStateListChange`), else
     `MatterReportingAttributeChangeCallback(...)` under the chip stack lock —
     see `device_types/electrical_sensor`.
6. **Zigbee device factories already include Groups + Scenes.** The
   `ezb_zha_create_*()` factories (`ezb_zha_create_on_off_switch()`,
   `ezb_zha_create_on_off_light()`, …) create endpoints that ALREADY contain the
   mandatory Basic / Identify / Groups / Scenes clusters. Adding Groups/Scenes to
   those endpoints again is a **duplicate cluster registration** — compiles and passes
   review, but the stack **crashes at boot** (only functional_testing catches it,
   same class as #3/#4). Add only the EXTRA clusters the device needs on top of
   the endpoint, or build its cluster list manually if you need full control.
7. **Two sdkconfig mechanisms, and which one a key belongs in.** The generated
   tree has ONE `sdkconfig.defaults`, for the chosen chip, and no
   `sdkconfig.defaults.<chip>` file. IDF takes the last assignment, so its order
   is the precedence, low → high: `base_firmware/sdkconfig.defaults` < the chip
   base block < framework, partition-table and instance-block `sdkconfig` maps <
   framework per-target sidecars < framework per-board (or board-derived) sidecars < the product's
   `sdkconfig_fragments` <
   `extra_sdkconfig`. Being later is also how a key wins a Kconfig **choice**,
   whose members conflict under *different key names*. A block map key the chip
   base also sets is dropped (the chip base stays authoritative); a product key
   never is. Board-owned keys are stripped from everything above the chip base.

   Bool values in a block `sdkconfig.defaults` **must be quoted** (`CONFIG_X="y"`)
   — the assembler runs `int(v)` on unquoted values and raises. A quoted value is
   re-emitted UNQUOTED, which is right for hex and wrong for strings, which
   kconfiglib then rejects — so a string Kconfig cannot be expressed there.

   **Per-target sidecars** (`sdkconfig.defaults.<chip>` next to a FRAMEWORK's
   `block.yml`) are merged **verbatim** for the selected chip only, apart from
   lines naming a board-owned or product key. They sit above the key maps, so
   they beat them, and below the product, so a product can always override one.
   Use one when, and only when, the value is:
   - **chip-specific** — a map is one flat set for every chip, so a PSRAM mode
     that differs between chips cannot be a map;
   - a key the **chip base block itself sets** (a map key yields to those);
   - not a plain `KEY=value` — `# CONFIG_X is not set`, strings.

   **Per-board sidecars** (`sdkconfig.defaults.board.<bmgr board>`, same place)
   are merged after every per-target one when the product's board resolves to
   that bmgr board, filtered the same way. For what differs between boards of
   one chip: which sensor is on the connector, which BSP. A board with no such
   sidecar gets the keys the framework's `board_device_sdkconfig` derives from
   its definition, in the same place. A product with NO board gets
   `sdkconfig.defaults.boardless.<chip>` after the chip sidecar instead: the
   reference board a boardless product of that chip is built for. The board
   definition's `sdkconfig.defaults.board` still loads after the whole file
   (bmgr appends it), so a key the board sets is the board's — unless a
   framework ships `sdkconfig.over_board.<chip>`: keys it must have even over the
   board's (a sensor mode its encoder needs). On a board product the engine
   writes them as the bmgr amend's own `sdkconfig.defaults.board`, which bmgr
   appends after the board's. A key the product sets itself (extra_sdkconfig, a
   fragment, a derived pairing key) is still the product's: that over_board
   line is dropped, and so is one picking another member of the same Kconfig
   choice (a fixed choice, or a block's `board_choice_prefixes` family).
   **Flash size is not one of these.** The partition-table block owns
   `CONFIG_ESPTOOLPY_FLASHSIZE_*` and ships it in its own `sdkconfig.defaults`; a
   framework asserting it would force that size on every product composing the
   framework regardless of the table chosen. Ship only the choice member; Kconfig
   derives the `CONFIG_ESPTOOLPY_FLASHSIZE` string from it. See
   `partition-tables/8mb-voice`.
8. **A block-level `idf_component.yml` supports only scalar version specs.**
   `assemble_blocks.py` folds it into `block.yml` as `name: "version"` pairs, so
   `path:` / `override_path:` / `rules:` / `$CONFIG{}` gates are destroyed. If a
   framework needs those (e.g. local path deps on an out-of-tree SDK), put a
   **component-level** `idf_component.yml` inside `components/app_<id>/` — it is
   copied verbatim and the component manager honours it exactly as it would
   `main/idf_component.yml`. See `frameworks/vision`. (Only the four
   authoring sidecars at the *block root* are stripped during assembly.)
9. **Console backend is not always UART.** `app_console.cpp` selects the REPL by
   Kconfig — `esp_console_dev_uart_config_t` and its config macro only exist under
   `CONFIG_ESP_CONSOLE_UART_DEFAULT/_CUSTOM`, so hardcoding UART fails to compile
   on USB-Serial-JTAG boards (the ESP32-S3-EYE, or any product using
   `sdkconfig-fragments/usb_serial_console`). Note `app_console.h` has no
   `extern "C"` guard and is compiled as C++, so a `.c` translation unit cannot
   link against `app_console_register_cmd()` — framework/behavior sources that
   register commands must be C++.

10. **`CONFIG_NEWLIB_NANO_FORMAT=y` in the base breaks 64-bit printf — and can
   break linking.** Nano printf has no `PRIu64`/`PRIx64` support, so those print
   literal `lu`/`lx` (see commit 5de3690). Less obviously, `=y` adds
   `--specs=nano.specs`, which *replaces* the default GCC link spec and thereby
   drops `-lnosys` — so any no-op stub that only `libnosys.a` provides becomes an
   undefined reference. That is how `frameworks/webrtc` fails to link on a
   target where the override is missing: usrsctp references
   `pthread_rwlockattr_init`/`_destroy`, which ESP-IDF does not implement. The
   webrtc framework sets it to `"n"` in its own
   `sdkconfig.defaults` map (a framework map beats the common base, see 7), so
   no product restates it.
11. **`webrtc_*` slot code runs on a PSRAM stack — it must not touch
   flash or NVS.** The KVS SDK gives its own tasks stacks in external RAM:
   `webrtc_run` (`heap_caps_calloc_prefer(.., MALLOC_CAP_SPIRAM, ..)`, which
   drives the *first* signaling connect), `esp_workq_task`
   (`ESP_WORK_QUEUE_CONFIG_DEFAULT()` sets `.prefer_ext_ram`), and every
   `THREAD_CREATE_EX_EXT` thread — `reconnecter`, `receiveLwsMsg`. Those are the
   contexts that call `event_cases` and any callback a slot installs into the
   signaling config (a `fetch_credentials_cb`, say). **`signaling_cfg`,
   `pipeline_cfg` and `init`/post_init do NOT run there** — they run on the
   framework's own `webrtc_boot` task, which has an internal-RAM stack and may
   touch flash directly; only what they *install* is subject to this rule.
   A flash read disables the cache PSRAM is reached through, so
   `nvs_get_*()`, `esp_rmaker_factory_get()` or anything behind them aborts with
   `assert failed: spi_flash_disable_interrupts_caches_and_other_cpu`. This is
   independent of `CONFIG_SPIRAM_ALLOW_STACK_EXTERNAL_MEMORY` — the allocations
   are inside the SDK and never consult it. Wrap such work in
   `zc_webrtc_run_on_internal_stack()` (declared in `app_webrtc_stream.h`),
   which runs it on the framework's resident `webrtc_boot` task. Builds and
   links clean either way, so only functional_testing catches it — same class as
   #3/#4/#6. The framework's own credential fetch (`zc_webrtc_iot_creds.cpp`) is
   the pattern, including why the request context has to be refcounted.

See `INVENTORY.md` for the current catalog.

## Where this sits (the four repos)

ZeroCode AI is one platform plus three runtime-fetched content repos. Know which
one owns what before proposing a change:

| repo | owns | goes live by |
|---|---|---|
| **esp-zerocode-blocks** (here) | firmware vocabulary — blocks, product configurations, frameworks, the generator engine | `scripts/publish-catalog.sh` |
| esp-virtual-parts | diagram vocabulary — virtual parts + boards the whiteboard renders | `scripts/publish.sh` |
| esp-zerocode-agents | agent vocabulary — per-stage prompts, tool lists, models | `scripts/publish.sh` |
| esp-zerocode-ai | the platform — studio, runner, tools, providers, chip + framework registries | image build + deploy |

Contributor entry points here: `AGENTS.md` (+ `.claude/skills/`) for the guided
flows; the in-product version is the studio's **Library → + Contribute** page.
