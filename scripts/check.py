#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""Standalone structural check — runs on JUST this repo, no monorepo, no
engine, pyyaml only. Catches the common contributor mistakes before a PR:

    python3 scripts/check.py

What it verifies:
  - every block.yml parses; has a description; no id:/kind: (path-derived)
  - driver_params entries carry a type; params are well-formed
  - slots/ holds only .c/.h files; block dirs aren't empty
  - src/ (a block's own sources) holds only .c/.cpp/.h files named after the
    block, under names no other block ships and the engine does not generate
  - requires_blocks: names blocks that exist and may be required, no cycle
  - service files (code_blocks/services/<id>/service.yml) pass the engine's
    own validator (scripts/check-services.mjs: the one place their rules
    live, so this needs `npm run build` first); products name services that
    exist
  - product.yml instances reference blocks that exist here
  - `- include: <name>` resolves to baselines/<name>.yml
  - ids/dirs line up; assembly (scripts/assemble_blocks.py) succeeds
  - component headers that declare functions carry `extern "C"` guards

It does NOT run the generator or a build — that's the engine's job (CI /
scripts/test-product.sh). This is the fast, offline first line of defence.
"""
import hashlib
import pathlib
import re
import subprocess
import sys

import json
import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
KINDS = {'behaviors', 'device_types', 'drivers', 'partition-tables',
         'peripherals', 'frameworks', 'sdkconfig-fragments'}
errors: list[str] = []


# Slot families whose dispatch SENDS something off the device or DRIVES an
# output — the ones product code would otherwise wire a second time. Reporting
# families (mqtt/matter/zigbee state, display widgets) are not listed.
REACTS_REQUIRED = {'driver', 'ble_hid', 'espnow', 'ble_mesh', 'zigbee_action'}


def reacts_family(slot: str):
    """The reacts: key of a dispatch slot (engine reactsKeyOf)."""
    if slot == 'driver_apply_cases':
        return 'driver'
    m = re.match(r'^(.+?)(?:_driver_cb)?_cases$', slot)
    return m.group(1) if m else None


def err(where: str, msg: str) -> None:
    errors.append(f'{where}: {msg}')


block_ids: set[str] = set()
service_ids = {f'services/{p.parent.name}' for p in ROOT.glob('code_blocks/services/*/service.yml')}
SERVICE_NS_PREFIXES = ('zcs_', 'zcp_')   # engine device-data.ts SERVICE_NS_PREFIXES
block_targets: dict[str, str] = {}   # block id -> chip it is scoped to (target:)
block_docs: dict[str, dict] = {}     # block id -> its parsed block.yml
block_requires: dict[str, list] = {}  # block id -> its requires_blocks
block_sources: dict[str, list[tuple[str, str]]] = {}  # lower-cased src/ name -> [(block id, name)]
# Kinds a product never lists as an instance: no requires_blocks, no src/.
NOT_INSTANCE_FOLDERS = {'frameworks', 'partition-tables', 'sdkconfig-fragments'}
LEGACY_I2C = re.compile(r'^\s*#\s*include\s*[<"]driver/i2c\.h[>"]', re.M)


def block_source_problem(bid: str, f: pathlib.Path) -> 'str | None':
    """engine/src/generator.ts blockSourceProblem: why f cannot be one of the
    block's sources, or None."""
    if f.is_symlink():
        return 'is a link — a source is a file of the block itself'
    if not f.is_file() or f.suffix not in ('.c', '.cpp', '.h'):
        return 'is not a .c, .cpp or .h file — src/ holds only those, flat'
    own = bid.split('/')[-1]
    if f.stem != own and not f.stem.startswith(own + '_'):
        return f'is not named after the block — every source is {own}.<ext> or {own}_<name>.<ext>'
    return None


def check_legacy_i2c(bid: str, where: str, text: str) -> None:
    # THE LEGACY I2C DRIVER IS GONE, and it must not come back.
    # driver/i2c.h is end-of-life in IDF 6 and REMOVED in 7, but
    # that is the smaller reason. The bigger one: a bus created by
    # i2c_new_master_bus() — which is every bus in this catalog now,
    # and every bus esp_board_manager creates — cannot be opened by
    # a legacy consumer, so one block written the old way builds,
    # links, boots and is silent on the device. There is no mixed
    # state, which is why this is a hard error and not a warning.
    # See CLAUDE.md → How an I2C block gets its bus.
    # An INCLUDE, not a mention: several blocks name the old
    # header in a comment explaining what they no longer do.
    if LEGACY_I2C.search(text):
        err(bid, f'{where} includes the legacy <driver/i2c.h>. '
                 f'Use <driver/i2c_master.h>: resolve the port with '
                 f'i2c_master_get_bus_handle(), attach a device with '
                 f'i2c_master_bus_add_device(), and transfer with '
                 f'i2c_master_transmit/receive/transmit_receive.')

for bj in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    rel = bj.parent.relative_to(ROOT / 'code_blocks')
    bid = rel.as_posix()
    block_ids.add(bid)
    try:
        d = yaml.safe_load(bj.read_text()) or {}
    except yaml.YAMLError as e:
        err(bid, f'block.yml does not parse: {e}')
        continue
    block_docs[bid] = d
    if rel.parts[0] not in KINDS:
        err(bid, f'unknown kind folder "{rel.parts[0]}"')
    if 'id' in d or 'kind' in d:
        err(bid, 'id:/kind: must NOT be set (derived from the path)')
    if not d.get('description'):
        err(bid, 'missing description')
    # `target: <chip>` scopes a block to one chip — it applies only when
    # generating for that chip (any kind may use it). Its value must name a real
    # chip (checked against the BUILD_CHIP matrix below).
    tgt = d.get('target')
    if tgt is not None:
        if not (isinstance(tgt, str) and tgt):
            err(bid, 'target: must be a chip name (e.g. esp32h2)')
        else:
            block_targets[bid] = tgt
    # `requires_frameworks: [fw, …]` — the block works only beside every one
    # of them (the engine's validator refuses a product without); each must be
    # a framework folder other than the block itself.
    rf = d.get('requires_frameworks')
    if rf is not None:
        if not (isinstance(rf, list) and rf and all(isinstance(f, str) for f in rf)):
            err(bid, 'requires_frameworks: must be a non-empty list of framework names')
        else:
            for f in rf:
                if not (ROOT / 'code_blocks' / 'frameworks' / f / 'block.yml').is_file():
                    err(bid, f'requires_frameworks names "{f}", which is not a framework')
                elif bid == f'frameworks/{f}':
                    err(bid, 'requires_frameworks names the framework itself')
    # enum_by: a param's allowed values per value of another param, which
    # must exist and name only values that param can take.
    for name, spec in (d.get('params') or {}).items():
        by = (spec or {}).get('enum_by') if isinstance(spec, dict) else None
        if by is None:
            continue
        other = (d.get('params') or {}).get(by.get('param')) if isinstance(by, dict) else None
        if not (isinstance(by, dict) and other is not None and isinstance(by.get('values'), dict)
                and all(isinstance(v, list) and all(isinstance(x, str) for x in v) for v in by['values'].values())):
            err(bid, f'params.{name}.enum_by must be {{ param: <another param>, values: {{ <its value>: [<allowed>, …] }} }}')
        elif other.get('enum') and set(by['values']) - set(other['enum']):
            err(bid, f'params.{name}.enum_by names {sorted(set(by["values"]) - set(other["enum"]))}, which {by["param"]} cannot be')
    # `requires_blocks: [<kind>/<id>, …]` — blocks the engine adds for this
    # one; what each may be is checked once every block is read (below).
    rb = d.get('requires_blocks')
    if rb is not None:
        if not (isinstance(rb, list) and rb and all(isinstance(r, str) for r in rb)):
            err(bid, 'requires_blocks: must be a non-empty list of block ids')
        elif rel.parts[0] in NOT_INSTANCE_FOLDERS:
            err(bid, 'requires_blocks: is for blocks a product lists as instances'
                     + (' (a framework adds behaviors with `defaults:`)' if rel.parts[0] == 'frameworks' else ''))
        else:
            block_requires[bid] = rb
    for name, spec in (d.get('driver_params') or {}).items():
        if not isinstance(spec, dict) or 'type' not in spec:
            err(bid, f'driver_param "{name}" needs a type')
    # An instance block's sdkconfig may name its own cfg (`{{cfg.sensor}}`,
    # rendered per instance); a name it does not declare fails generation.
    if rel.parts[0] != 'frameworks':
        for k, v in (d.get('sdkconfig') or {}).items():
            for ref in re.findall(r'\{\{\s*([^}]+?)\s*\}\}', f'{k} {v}'):
                if ref == '/if':
                    continue
                ref = ref[3:].strip() if ref.startswith('#if') else ref
                if not (ref.startswith('cfg.') and ref[4:] in (d.get('params') or {})):
                    err(bid, f'sdkconfig {k}: {{{{{ref}}}}} is not one of the block\'s params (cfg.<param>)')
                else:
                    spec = (d.get('params') or {})[ref[4:]] or {}
                    if not (spec.get('required') or 'default' in spec):
                        err(bid, f'sdkconfig {k}: {{{{{ref}}}}} names a param with no default that is not required — a product leaving it out fails generation')
    slots = bj.parent / 'slots'
    slot_names: set[str] = set()
    slot_text: dict[str, str] = {}
    if slots.is_dir():
        for f in slots.iterdir():
            if not f.is_file():
                continue
            if f.suffix not in ('.c', '.h'):
                err(bid, f'slots/{f.name}: only .c/.h allowed')
            else:
                slot_names.add(f.stem)
                slot_text[f.stem] = f.read_text()
                check_legacy_i2c(bid, f'slots/{f.name}', slot_text[f.stem])

    # A block's own sources (src/): copied into the generated tree's
    # components/app_logic/ (.c/.cpp) and its include/ (.h) — see the engine's
    # BLOCK_SOURCES_DIR. Each file is its own translation unit, so the content
    # rules below hold per file.
    src_text: dict[str, str] = {}
    src = bj.parent / 'src'
    if src.is_symlink() or (src.exists() and not src.is_dir()):
        err(bid, "src is not a directory — a block's own sources go in a src/ directory")
    elif src.exists():
        if rel.parts[0] in NOT_INSTANCE_FOLDERS:
            err(bid, 'src/: only a block a product lists as an instance ships sources'
                     + (' (a framework ships components/)' if rel.parts[0] == 'frameworks' else ''))
        for f in sorted(src.iterdir()):
            if f.name.startswith('.'):
                continue
            problem = block_source_problem(bid, f)
            if problem:
                err(bid, f'src/{f.name} {problem}')
                continue
            src_text[f.name] = f.read_text()
            block_sources.setdefault(f.name.lower(), []).append((bid, f.name))
            check_legacy_i2c(bid, f'src/{f.name}', src_text[f.name])

    # ── FreeRTOS IS NOT TRANSITIVE. ────────────────────────────────────────
    # <driver/i2c.h> used to pull FreeRTOS in (its timeouts are TickType_t) and
    # <driver/i2c_master.h> does not, so a slot calling vTaskDelay() with no
    # include of its own compiled ONLY in products where some other block in
    # the same file happened to supply it. That is a latent break: the block is
    # fine in every product it has been tried in and fails the day it is put in
    # a product on its own — and the error is a compile error in generated
    # code, which is the least legible place we have.
    #
    # Checked PER SLOT FAMILY, not per block: driver_* slots land in
    # app_driver.cpp, logic_* in app_logic/<concern>.cpp, matter_* in
    # app_matter.cpp — separate translation units, so an include in one family
    # does nothing for another. The family's own <family>_includes slot is
    # where the include belongs.
    RTOS_SYMS = re.compile(
        r'\b(vTaskDelay|vTaskDelete|vTaskSuspend|vTaskResume|xTaskCreate'
        r'|xTaskCreatePinnedToCore|xTaskGetTickCount|xTaskNotify\w*|TaskHandle_t'
        r'|pdMS_TO_TICKS|portTICK_PERIOD_MS|taskYIELD)\b')
    RTOS_INCLUDE = re.compile(r'^\s*#\s*include\s*[<"]freertos/task\.h[>"]', re.M)
    families: dict[str, list[str]] = {}
    for name in sorted(slot_names):
        families.setdefault(name.split('_', 1)[0], []).append(name)
    for fam, names in sorted(families.items()):
        users = [n for n in names if RTOS_SYMS.search(slot_text[n])]
        if not users:
            continue
        if any(RTOS_INCLUDE.search(slot_text[n]) for n in names):
            continue
        err(bid, f'slots/{users[0]} uses the FreeRTOS task API but no {fam}_* slot '
                 f'includes <freertos/task.h>. It is not pulled in transitively; '
                 f'add the include to slots/{fam}_includes.h (each slot family is '
                 f'its own translation unit).')
    # A source file may get the include through one of its block's own headers.
    for name, text in sorted(src_text.items()):
        if not RTOS_SYMS.search(text) or RTOS_INCLUDE.search(text):
            continue
        own = re.findall(r'^\s*#\s*include\s*"([^"]+)"', text, re.M)
        if any(RTOS_INCLUDE.search(src_text.get(h, '')) for h in own):
            continue
        err(bid, f'src/{name} uses the FreeRTOS task API but does not include '
                 f'<freertos/task.h>, itself or through one of the block\'s own headers. '
                 f'It is not pulled in transitively.')

    # ── A NAME ANOTHER FAMILY DECLARES extern MUST HAVE EXTERNAL LINKAGE. ──
    # Each slot family is its own translation unit, so a `static` definition in
    # one and an `extern` declaration in another compile and then fail to link.
    # In C++ a namespace-scope `const` is internal too, so it needs `extern` on
    # the definition.
    EXTERN_DECL = re.compile(r'^\s*extern\s+(?!"C")[^;(=]*?\s\**([\w{}.]+)\s*(?:\[[^\]]*\])?\s*;', re.M)
    for name in sorted(slot_names):
        fam = name.split('_', 1)[0]
        for sym in EXTERN_DECL.findall(slot_text[name]):
            for other in sorted(slot_names):
                if other.split('_', 1)[0] == fam:
                    continue
                defn = re.search(r'^\s*(static\s+)?(const\s+)?[\w:<>\s\*]*?(?<![\w{}.])' + re.escape(sym)
                              + r'\s*(?:\[[^\]]*\])?\s*[=;]', slot_text[other], re.M)
                if defn and (defn.group(1) or defn.group(2)):
                    err(bid, f'slots/{other} defines {sym} '
                             f'{"static" if defn.group(1) else "const without extern"}, but '
                             f'slots/{name} declares it extern: each slot family is its own '
                             f'translation unit, so it does not link. Give the definition '
                             f'external linkage.')

    # ── A BLOCK THAT TALKS ON A SHARED BUS MUST SAY SO. ────────────────────
    # Same failure shape as the legacy-header rule above and the same reason it
    # is an error: an undeclared consumer composed above (or without) its bus
    # provider generates, compiles, links and boots, and is silent on the
    # device. The declaration is what lets the validator order the instances.
    # Found this way: drivers/speaker_es8311 configured an ES8311 over I2C from
    # driver_init and sat above peripherals/i2c_bus in mosaico-touch-hub.
    BUS_CALLS = re.compile(
        r'\b(i2c_master_get_bus_handle|i2c_master_bus_add_device|i2c_master_transmit'
        r'|i2c_master_receive|i2c_master_transmit_receive|i2c_new_master_bus'
        r'|audio_codec_new_i2c_ctrl)\b')
    # Blocks that CREATE and own their bus inside a display node-init slot.
    # Those slots run in display_setup_task, which is not ordered against
    # driver_init, so blessing them as providers would bless a race — they are
    # deliberately outside the bus contract in both directions.
    # See CLAUDE.md → Shared buses ("Two things this deliberately does NOT do").
    BUS_EXEMPT = {'drivers/display_touch_cst9220', 'drivers/display_touch_ft5x06'}
    bus_users = [f'slots/{n}' for n in sorted(slot_names) if BUS_CALLS.search(slot_text[n])] + \
        [f'src/{n}' for n in sorted(src_text) if BUS_CALLS.search(src_text[n])]
    if bus_users and bid not in BUS_EXEMPT and not (d.get('requires_bus') or d.get('provides_bus')):
        err(bid, f'{bus_users[0]} performs bus transactions but the block declares '
                 f'neither requires_bus: nor provides_bus:. Undeclared, "some other '
                 f'instance configured this port" is convention only — the product '
                 f'builds and the device is silent. See CLAUDE.md → Shared buses.')

    # ── A SLOT THAT SENDS OR DRIVES ON A PARAM CHANGE SAYS WHAT IT DOES. ──
    # `reacts.<family>` is one sentence (cfg placeholders allowed) that
    # generate() returns with the params the slot dispatches on.
    # Without it, product code wires the same input a second time and the
    # action happens twice.
    reacts = d.get('reacts') or {}
    if not isinstance(reacts, dict) or any(not isinstance(v, str) or not v.strip() for v in reacts.values()):
        err(bid, 'reacts: must map a slot family to one non-empty sentence')
        reacts = {}
    for n in sorted(slot_names):
        fam = reacts_family(n)
        if fam not in REACTS_REQUIRED:
            continue
        if not re.search(r'\bcase\s+[^:]+:|\b(?:param_id|callback_id)\s*==', slot_text[n]):
            continue
        if fam not in reacts:
            err(bid, f'slots/{n} acts on a param change but the block has no reacts.{fam}: '
                     f'say in one sentence what it sends or drives (cfg placeholders allowed) — '
                     f'generate() returns it with the params, so product code does not wire the input twice.')
    for fam in reacts:
        if not any(reacts_family(n) == fam for n in slot_names):
            err(bid, f'reacts.{fam} names no slot of this block')
    declared = set((d.get('params') or {}).keys()) | set((d.get('driver_params') or {}).keys())
    for fam, text in reacts.items():
        for ph in re.findall(r'\{\{\s*([^}]+?)\s*\}\}', text):
            if ph in ('prefix', 'prefix_lc'):
                continue
            if not ph.startswith('cfg.') or ph[4:] not in declared:
                err(bid, f'reacts.{fam} uses {{{{{ph}}}}}, which is not a declared param (params:/driver_params:)')

    # ── A FACTORY RESET GOES THROUGH app_utils_factory_reset(). ───────────
    # It runs the product's app_factory_reset_hook() before erasing; a block
    # that erases NVS itself skips the hook, and a second "factory_reset"
    # console command silently replaces the base console's (esp_console keeps
    # the last registration of a name).
    for n, text in [*((f'slots/{s}', slot_text[s]) for s in sorted(slot_names)),
                    *((f'src/{s}', src_text[s]) for s in sorted(src_text))]:
        code = re.sub(r'/\*.*?\*/|//[^\n]*', '', text, flags=re.S)
        if re.search(r'\bnvs_flash_erase\s*\(\s*\)', code):
            err(bid, f'{n} calls nvs_flash_erase() directly: a factory reset is '
                     f'app_utils_factory_reset() (app_utils.h), which runs the product\'s '
                     f'app_factory_reset_hook() first.')
        if re.search(r'"factory_reset"', code):
            err(bid, f'{n} names a "factory_reset" command: the base console already '
                     f'registers it, and a second registration replaces the first. A product '
                     f'that clears more defines app_factory_reset_hook() instead.')

    # ── A BLOCK THAT OPENS A CAMERA MUST SAY SO. ───────────────────────────
    # A second esp_camera_init() in one image is a use-after-free in an ISR that
    # builds, links and boots. The validator refuses two `owns_camera` blocks in
    # a product, and this keeps the declaration from being on the honour system.
    if re.search(r'\b(?:esp_camera_init|esp_video_init)\s*\(', ''.join([*slot_text.values(), *src_text.values()])) and not d.get('owns_camera'):
        err(bid, 'slots or src/ call esp_camera_init() or esp_video_init() but the block does not declare '
                 '`owns_camera: true` — the validator cannot refuse a second camera '
                 'it cannot see (owns_camera).')

    # ── A MATTER ENDPOINT WITH NO WIRING MUST SAY SO. ──────────────────────
    # 24 of the 53 device_types create a Matter endpoint and wire no
    # attributes: the device appears on the fabric but reflects and accepts
    # nothing. That is a legitimate state (stubs, composed parents, input-only
    # controllers) — but agents and the validator must be able to see it, so
    # it is a FIELD (matter_wiring: endpoint_only), kept honest here: required
    # exactly when no matter_*_cb_cases slot exists, forbidden when one does.
    if rel.parts[0] == 'device_types' and 'matter_endpoint_create' in slot_names:
        wired = {'matter_driver_cb_cases', 'matter_attr_cb_cases'} & slot_names
        binding = d.get('matter_wiring')
        if not wired and binding != 'endpoint_only':
            err(bid, 'creates a Matter endpoint but wires no attributes — declare '
                     'matter_wiring: endpoint_only so the validator and agents can see it')
        if wired and binding == 'endpoint_only':
            err(bid, 'matter_wiring: endpoint_only, but matter_*_cb_cases slots exist — drop the field')

    # bmgr: — the esp-board-manager mapping (see engine/src/types.ts).
    # Checked here because every mistake below is invisible on a boardless
    # product and only shows up as wrong HARDWARE on a board one.
    bmgr = d.get('bmgr')
    if bmgr is not None:
        params = set(d.get('params') or {}) | set(d.get('driver_params') or {})
        if not isinstance(bmgr, dict):
            err(bid, 'bmgr: must be a mapping')
        else:
            if bmgr.get('init') != 'board_manager':
                err(bid, f'bmgr.init must be "board_manager" (got {bmgr.get("init")!r})')
            for s in bmgr.get('replaces_slots') or []:
                # A typo here leaves the block's own init in place AND hands the
                # line to bmgr — two owners, which is the thing this prevents.
                if s not in slot_names:
                    err(bid, f'bmgr.replaces_slots names "{s}", which is not a slots/ file')
            pb = bmgr.get('provided_by')
            if pb is not None:
                # A board DEVICE TYPE (board_devices.yaml `type:`). A typo here
                # matches no board, so the block never steps aside and its init
                # races the board's for the same hardware — silent until a boot
                # on the one board it was written for.
                if not isinstance(pb, str) or not pb:
                    err(bid, 'bmgr.provided_by must be a non-empty board device type')
                elif not bmgr.get('replaces_slots') and not bmgr.get('device_param'):
                    # provided_by does one of two jobs: gate replaces_slots (the
                    # block steps aside), or say which board device TYPE an
                    # adapter binds to. With neither it reads like a
                    # declaration and does nothing.
                    err(bid, 'bmgr.provided_by has neither replaces_slots to gate '
                             'nor device_param to type — it does nothing')
            dp = bmgr.get('device_param')
            if dp is not None:
                # The cfg key holding the board DEVICE NAME. Matched by type,
                # fetched by name — a typo in either resolves to no device, and
                # without these two checks the block still generates and builds.
                if not isinstance(dp, str) or dp not in (d.get('params') or {}):
                    err(bid, f'bmgr.device_param must name a params key holding the '
                             f'board device name (got {dp!r})')
                if not pb:
                    err(bid, 'bmgr.device_param needs bmgr.provided_by — a board device '
                             'is matched by TYPE and only then fetched by name')
            facts = bmgr.get('device_facts')
            if facts is not None:
                # Copied from the BOUND device: without device_param there is
                # none, and the engine would skip them without a word.
                if dp is None:
                    err(bid, 'bmgr.device_facts needs bmgr.device_param — the facts '
                             'are read from the board device it names')
                if not isinstance(facts, dict) or any(k not in (d.get('params') or {}) for k in facts):
                    err(bid, f'bmgr.device_facts must map params keys to device config keys (got {facts!r})')
            for g in bmgr.get('requires') or []:
                if not isinstance(g, dict) or {'cfg', 'equals', 'reason'} - set(g):
                    err(bid, f'bmgr.requires entry needs cfg/equals/reason: {g!r}')
                elif g['cfg'] not in params:
                    # A guard on an undeclared param can never fail.
                    err(bid, f'bmgr.requires guards cfg.{g["cfg"]}, which the block does not declare')
            for kind in ('peripherals', 'devices'):
                for e in bmgr.get(kind) or []:
                    if not isinstance(e, dict) or not e.get('name'):
                        err(bid, f'bmgr.{kind} entry needs a name (bmgr merges fragments by name)')
                        continue
                    sk = e.get('shared_key')
                    if sk is None:
                        continue
                    # A shared fragment is emitted ONCE per distinct resolved
                    # key. A key that does not vary with the resource's own
                    # identity collapses two different buses into one.
                    if not isinstance(sk, (str, int)):
                        err(bid, f'bmgr.{kind} "{e["name"]}": shared_key must be a string or number')
                    elif isinstance(sk, str) and '{{' not in sk:
                        err(bid, f'bmgr.{kind} "{e["name"]}": shared_key "{sk}" has no {{{{…}}}} — '
                                 'a constant key makes every instance the same resource')

    # provides_bus / requires_bus — a block CONFIGURES a shared bus, or only
    # TALKS on one. Undeclared, "some other instance configured this port" is
    # an assumption held by convention: the product builds and the device is
    # silent. See engine/src/types.ts (BusDecl).
    for key in ('provides_bus', 'requires_bus'):
        decl = d.get(key)
        if decl is None:
            continue
        entries = decl if isinstance(decl, list) else [decl]
        for e in entries:
            if not isinstance(e, dict):
                err(bid, f'{key} entry must be a mapping with type: and port_param:')
                continue
            if not e.get('type'):
                err(bid, f'{key} entry needs a type (i2c, spi, …)')
            pp = e.get('port_param')
            if not pp:
                err(bid, f'{key} entry needs a port_param naming the cfg key holding the bus index')
            elif pp not in (d.get('params') or {}):
                # Resolves to an empty port and matches the wrong thing.
                err(bid, f'{key} names port_param "{pp}", which is not in params')

INSTANCE_KEYS = {'block', 'prefix', 'cfg', 'include', 'frameworks'}
# Blocks that publish NOTHING on the param bus although their driver_params
# say otherwise. A ready-made product composing one reports no reading, ever,
# and no build or gate notices: seven catalog products shipped
# drivers/i2c_temp_humidity as their only temperature/humidity source. A
# real-sensor block (sht4x, sht3x, aht21, aht10, ds18b20) behind peripherals/i2c_bus
# is the replacement. The block itself stays — product code may still use it
# as a scaffold — but a catalog product may not.
NOT_IN_PRODUCTS = {
    'drivers/i2c_temp_humidity': 'peripherals/i2c_bus + drivers/sht4x (or sht3x / aht21 / aht10)',
}
baselines = {p.stem for p in ROOT.glob('baselines/*.yml')}
for pj in sorted(ROOT.glob('product_configurations/*/product.yml')):
    pid = pj.parent.name
    try:
        d = yaml.safe_load(pj.read_text()) or {}
    except yaml.YAMLError as e:
        err(pid, f'product.yml does not parse: {e}'); continue
    for i, inst in enumerate(d.get('instances') or []):
        if 'include' in inst:
            if inst['include'] not in baselines:
                err(pid, f'instance {i}: include "{inst["include"]}" has no baselines/*.yml')
        elif 'block' in inst:
            if inst['block'] not in block_ids and inst['block'] not in service_ids:
                err(pid, f'instance {i}: unknown block "{inst["block"]}"')
            elif inst['block'] in NOT_IN_PRODUCTS:
                err(pid, f'instance {i}: {inst["block"]} publishes no readings; '
                         f'use {NOT_IN_PRODUCTS[inst["block"]]}')
        else:
            err(pid, f'instance {i}: neither block: nor include:')
        # A misspelt key does not fail loudly on its own: the engine reads
        # `inst.cfg ?? {}`, so anything else silently becomes an empty config
        # and the instance is generated with defaults. Where a block has no
        # required-without-default param that produces no error at all, and a
        # driver_param quietly falls back to its default bus name.
        for key in inst:
            if key not in INSTANCE_KEYS:
                err(pid, f'instance {i}: unknown key "{key}" '
                         f'(expected one of {", ".join(sorted(INSTANCE_KEYS))})')

    svcs = d.get('services', [])
    if not isinstance(svcs, list) or not all(isinstance(x, str) for x in svcs):
        err(pid, 'services: must be a list of service ids')
    else:
        for x in svcs:
            if f'services/{x}' not in service_ids:
                err(pid, f'services: unknown service "{x}" (code_blocks/services/)')
    # A sample's own product code (engine loader.ts loadProductLogic).
    for f in sorted((pj.parent / 'app_logic').glob('*')) if (pj.parent / 'app_logic').is_dir() else []:
        if not re.fullmatch(r'[A-Za-z0-9_]+\.(c|cpp|h)', f.name) or f.is_symlink():
            err(pid, f'app_logic/{f.name}: only .c, .cpp and .h files, plainly named, are written into the tree')

    excl = d.get('exclude', [])
    if not isinstance(excl, list) or not all(isinstance(x, str) for x in excl):
        err(pid, 'exclude: must be a list of block ids')
    else:
        for x in excl:
            if x not in block_ids:
                err(pid, f'exclude: unknown block "{x}"')

    # A PRODUCT.YML NEVER NAMES A BOARD. The catalog describes what a product
    # DOES; the board describes what hardware one instance of it RUNS ON, and
    # that is a property of a user's product, not of a catalog entry. `board:`
    # here would weld all 76 general products to somebody's desk again, so it
    # is refused in code rather than by convention.
    if 'board' in d:
        err(pid, 'product.yml must not carry `board:` — the board is a separate '
                 'board.yaml (schema zc-board/1); a catalog product is general')

# board.yaml — the hardware one instance runs on. Only the two board SAMPLE
# products carry one here; the shape is checked so a typo degrades loudly
# instead of silently generating a boardless tree that still reports
# "build succeeded".
BOARD_RESOLUTIONS = {'exact', 'fallback', 'custom'}
for bf in sorted(ROOT.glob('product_configurations/*/board.yaml')):
    pid = bf.parent.name
    try:
        b = yaml.safe_load(bf.read_text()) or {}
    except yaml.YAMLError as e:
        err(pid, f'board.yaml does not parse: {e}'); continue
    if b.get('schema') not in (None, 'zc-board/1'):
        err(pid, f'board.yaml: schema must be "zc-board/1" (got {b.get("schema")!r})')
    # `selected` is ALWAYS present: the user picks hardware even when it is a
    # bare module.
    if not isinstance(b.get('selected'), str) or not b['selected']:
        err(pid, 'board.yaml: selected: is required (an esp-virtual-parts board id)')
    if not isinstance(b.get('chip'), str) or not b['chip']:
        err(pid, 'board.yaml: chip: is required')
    bmgr = b.get('bmgr')
    if bmgr is not None:
        if not isinstance(bmgr, dict):
            err(pid, 'board.yaml: bmgr: must be a mapping')
        else:
            # null is legal: no bmgr definition for this hardware YET. That is
            # a coverage fact about our packs, not an error about the board.
            if not (bmgr.get('board') is None or isinstance(bmgr.get('board'), str)):
                err(pid, 'board.yaml: bmgr.board must be a board name or null')
            if bmgr.get('resolved_from') not in BOARD_RESOLUTIONS:
                err(pid, f'board.yaml: bmgr.resolved_from must be one of '
                         f'{"|".join(sorted(BOARD_RESOLUTIONS))} (got {bmgr.get("resolved_from")!r})')

# TARGET-SCOPED BLOCKS: a block's `target:` must name a real chip — a typo
# matches no build and silently drops the block everywhere. chips.txt is the
# canonical list (hardware.ts CHIP_MODULES is the wider "describable" set).
build_chips = {l.strip() for l in (ROOT / 'chips.txt').read_text().splitlines()
               if l.strip() and not l.startswith('#')}
if not build_chips:
    err('chips', 'chips.txt is empty')
for bid, tgt in sorted(block_targets.items()):
    if tgt not in build_chips:
        err(bid, f'target "{tgt}" is not a supported chip (chips.txt)')
# FETCH SOURCES: a block may only fetch from the origins listed below, the
# same allowlist a hosted build enforces on idf_component.yml `git:` entries;
# a `git ...` inside a block's CMakeLists.txt is the one path that check does
# not see, so it is checked here. Prefer a checkout baked into the build image
# over a fetch at all — a hosted build should open no socket — but a fallback
# fetch for local builds must still stay on the list.
FETCH_ALLOWLIST = (
    'https://github.com/espressif/',
    'https://github.com/espressif-components/',
    'https://gitlab.espressif.cn:6688/',
    'https://components.espressif.com/',
)
_URL = re.compile(r'https?://[^\s"\'<>)]+')
for cm in sorted(ROOT.glob('code_blocks/*/*/**/CMakeLists.txt')):
    text = cm.read_text()
    if 'git' not in text:
        continue
    where = cm.relative_to(ROOT).as_posix()
    for url in _URL.findall(text):
        if url.startswith(FETCH_ALLOWLIST):
            continue
        err(where, f'fetches from "{url}", which is outside the platform clone allowlist '
                   f'({", ".join(FETCH_ALLOWLIST)})')

# FRAMEWORK CHIPS: every framework says which chips it builds for, and only
# with names from chips.txt — CI reads this to decide what to compile.
for bd in sorted((ROOT / 'code_blocks' / 'frameworks').iterdir()):
    by = bd / 'block.yml'
    if not by.is_file():
        continue
    fw = yaml.safe_load(by.read_text()) or {}
    fid = f'frameworks/{bd.name}'
    if not isinstance(fw.get('chips'), list) or not fw['chips']:
        err(fid, 'framework block must declare `chips: [...]` (the chips it builds for)')
        continue
    for ch in fw['chips']:
        if ch not in build_chips:
            err(fid, f'chips: "{ch}" is not in chips.txt')
    # NETWORK: the CONFIG_ keys this framework needs when it rides another's
    # network (engine/src/network.ts decides who owns it).
    net = fw.get('network')
    if net is not None:
        if not isinstance(net, dict) or set(net) - {'borrow_sdkconfig'}:
            err(fid, 'network: must be { borrow_sdkconfig: {CONFIG_KEY: value} }')
        elif net.get('borrow_sdkconfig') is not None and not (isinstance(net['borrow_sdkconfig'], dict) and all(str(k).startswith('CONFIG_') for k in net['borrow_sdkconfig'])):
            err(fid, 'network.borrow_sdkconfig must map CONFIG_ keys to values')
    # RADIO: every framework says whether it needs one — the generator drops
    # the ESP32-P4's hosted stack from an all-local tree on the strength of it.
    if not isinstance(fw.get('radio'), bool):
        err(fid, 'framework block must declare `radio: true|false` (needs a radio?)')
    # EARLY BUILD: what a product's first build adds for this framework.
    eb = fw.get('early_build')
    if eb is not None:
        if not isinstance(eb, dict) or set(eb) - {'instances', 'partition_table', 'min_flash_mb'}:
            err(fid, 'early_build: must be a mapping of instances / partition_table / min_flash_mb')
        else:
            for i, inst in enumerate(eb.get('instances') or []):
                if not isinstance(inst, dict) or inst.get('block') not in block_ids or not isinstance(inst.get('prefix'), str):
                    err(fid, f'early_build.instances[{i}]: needs a known block and a prefix')
                elif set(inst) - {'block', 'prefix', 'cfg', 'unless_board_has'}:
                    err(fid, f'early_build.instances[{i}]: unknown key')
            pt = eb.get('partition_table')
            if pt is not None and f'partition-tables/{pt}' not in block_ids:
                err(fid, f'early_build.partition_table: "{pt}" is not a partition table')
            mf = eb.get('min_flash_mb')
            if mf is not None and not (isinstance(mf, int) and mf > 0):
                err(fid, 'early_build.min_flash_mb must be a positive integer')

# ONBOARDING: what a block (a framework, or a behavior that brings up the
# network) says its firmware already ships for first-run onboarding is read by
# consumers of the catalog as fact (a spec names it). A command listed there that nothing registers
# is a spec the firmware cannot meet — so each listed command name must appear
# as a registered string literal in the block's own sources or in the engine
# (frameworks like mqtt and agents are generated there, in engine/src/frameworks/).
_ENGINE_SRC = '\n'.join(f.read_text() for f in [
    ROOT / 'engine' / 'src' / 'generator.ts',
    ROOT / 'engine' / 'src' / 'generator-common.ts',
    *sorted((ROOT / 'engine' / 'src' / 'frameworks').glob('*.ts')),
])
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    bd = by.parent
    fw = yaml.safe_load(by.read_text()) or {}
    onb = fw.get('onboarding')
    if onb is None:
        continue
    fid = bd.relative_to(ROOT / 'code_blocks').as_posix()
    con = onb.get('console') if isinstance(onb, dict) else None
    if not isinstance(onb, dict) or (con is not None and not isinstance(con, dict)):
        err(fid, 'onboarding: must be a mapping (e.g. `onboarding: { console: {...} }`)')
        continue
    if con is None:
        continue
    cmds = con.get('commands')
    if not isinstance(cmds, list) or not cmds or not all(isinstance(c, str) and c.strip() for c in cmds):
        err(fid, 'onboarding.console.commands must be a non-empty list of strings')
        continue
    for key in ('setup', 'api', 'note'):
        if key in con and not isinstance(con[key], str):
            err(fid, f'onboarding.console.{key} must be a string')
    sources = '\n'.join(f.read_text(errors='replace') for f in bd.rglob('*')
                        if f.is_file() and f.suffix in ('.c', '.cc', '.cpp', '.h', '.hpp'))
    names = [c.split()[0] for c in cmds] + ([con['setup'].split()[0]] if isinstance(con.get('setup'), str) else [])
    for name in names:
        if f'"{name}"' not in sources and f'"{name}"' not in _ENGINE_SRC:
            err(fid, f'onboarding lists console command "{name}", but neither the block nor the engine registers it')

# CONSOLE COMMANDS: a non-framework block may list the console commands it
# registers (`console_commands:`), which its facts then promise the owner by
# name. Same rule as onboarding: each command's first word must appear as a
# string literal in the block's own sources.
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    try:
        cc = (yaml.safe_load(by.read_text()) or {}).get('console_commands')
    except yaml.YAMLError:
        continue
    if cc is None:
        continue
    fid = by.parent.relative_to(ROOT / 'code_blocks').as_posix()
    if not isinstance(cc, list) or not cc or not all(isinstance(c, str) and c.strip() for c in cc):
        err(fid, 'console_commands must be a non-empty list of strings')
        continue
    sources = '\n'.join(f.read_text(errors='replace') for f in by.parent.rglob('*')
                        if f.is_file() and f.suffix in ('.c', '.cc', '.cpp', '.h', '.hpp'))
    for c in cc:
        name = c.split()[0]
        if f'"{name}"' not in sources:
            err(fid, f'console_commands lists "{name}", but the block does not register it')

# NET_CLIENT IDS: a block whose sources register a net_client destination or
# result handler lists the ids (`net_client_ids:`), so the engine can refuse a
# service that would take one. Every id a registration names — a string
# literal, or a macro the block's own sources #define to one — must be listed,
# and every listed id must be in the sources.
_NC_REG = re.compile(r'net_client_(?:register|handler_register)\s*\(')
_NC_ID = re.compile(r'\.id\s*=\s*("(?:[^"\\]|\\.)*"|[A-Z][A-Z0-9_]*)')
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    if by.parent.name == 'net_client':
        continue
    try:
        nids = (yaml.safe_load(by.read_text()) or {}).get('net_client_ids')
    except yaml.YAMLError:
        continue
    fid = by.parent.relative_to(ROOT / 'code_blocks').as_posix()
    files = [f for f in by.parent.rglob('*') if f.is_file() and f.suffix in ('.c', '.cc', '.cpp', '.h', '.hpp')]
    sources = '\n'.join(f.read_text(errors='replace') for f in files)
    if nids is not None and (not isinstance(nids, list) or not all(isinstance(x, str) and 0 < len(x) <= 15 for x in nids)):
        err(fid, 'net_client_ids must be a list of ids of 1..15 characters')
        continue
    if not _NC_REG.search(sources):
        if nids:
            err(fid, 'net_client_ids is listed, but the block registers nothing with net_client')
        continue
    macros = dict(re.findall(r'#define\s+([A-Z][A-Z0-9_]*)\s+"([^"]*)"', sources))
    named = set()
    for m in _NC_ID.finditer(sources):
        v = m.group(1)
        if v.startswith('"'):
            named.add(v[1:-1])
        elif v in macros:
            named.add(macros[v])
    for x in sorted(named - set(nids or [])):
        err(fid, f'registers "{x}" with net_client but does not list it in net_client_ids')
    for x in nids or []:
        if f'"{x}"' not in sources:
            err(fid, f'net_client_ids lists "{x}", but no source of the block holds it')

# ZC_SVC_: every external name a service generates starts with it, so nothing
# else may define one — in base_firmware or any block's sources and slots. A
# service's tests/ call that generated API, as product code does.
for f in sorted([*ROOT.glob('base_firmware/**/*'), *ROOT.glob('code_blocks/**/*')]):
    if not f.is_file() or f.suffix not in ('.c', '.cc', '.cpp', '.h', '.hpp') and f.parent.name != 'slots':
        continue
    if f.relative_to(ROOT).parts[3:4] == ('tests',):
        continue
    code = re.sub(r'"(?:[^"\\\n]|\\.)*"', '""', f.read_text(errors='replace'))
    if re.search(r'\b(?:zc_svc_|ZC_SVC_)\w', code):
        err(f.relative_to(ROOT).as_posix(), 'names something zc_svc_*, which only generated service code may')

# FACTS: what a block gives the owner and cannot do, stated to the owner as
# fact (a framework's are copied into every product's seed) — a mapping of
# short snake_case keys to one sentence each.
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    try:
        facts = (yaml.safe_load(by.read_text()) or {}).get('facts')
    except yaml.YAMLError:
        continue
    if facts is None:
        continue
    fid = by.parent.relative_to(ROOT / 'code_blocks').as_posix()
    if not isinstance(facts, dict) or not facts:
        err(fid, 'facts: must be a non-empty mapping of key: "sentence"')
        continue
    for k, v in facts.items():
        if not isinstance(k, str) or not re.fullmatch(r'[a-z][a-z0-9_]*', k):
            err(fid, f'facts key "{k}" must be snake_case')
        if not isinstance(v, str) or not v.strip():
            err(fid, f'facts.{k} must be a non-empty string')
        elif len(v) > 400:
            err(fid, f'facts.{k} is {len(v)} characters; keep a fact to one sentence (400 at most)')

# The display framework's icon fonts (scripts/material_symbols.py): each TTF is
# the one the manifest describes, app_display_icons.h names exactly the
# manifest's icons at their codepoints, the Apache-2.0 text rides in the
# component's NOTICE (what the platform's notice generator reads), and every
# APP_ICON_* the framework's facts promise exists. A hand-edited header or a
# font regenerated without its manifest would otherwise draw blanks.
_app_display = ROOT / 'code_blocks/frameworks/display/components/app_display'
_icons_manifest = _app_display / 'fonts' / 'MaterialSymbols.json'
if _icons_manifest.is_file():
    _fid = 'frameworks/display'
    _m = json.loads(_icons_manifest.read_text())
    for _name, _meta in (_m.get('files') or {}).items():
        _f = _app_display / 'fonts' / _name
        if not _f.is_file():
            err(_fid, f'fonts/{_name} is in MaterialSymbols.json but missing; run scripts/material_symbols.py')
        elif hashlib.sha256(_f.read_bytes()).hexdigest() != _meta.get('sha256'):
            err(_fid, f'fonts/{_name} does not match MaterialSymbols.json; run scripts/material_symbols.py, never edit a font by hand')
    _want = {f'APP_ICON_{n.upper()}': int(cp, 16) for n, cp in (_m.get('icons') or {}).items()}
    _hdr = (_app_display / 'include' / 'app_display_icons.h').read_text()
    _have = {}
    for _mm in re.finditer(r'^#define (APP_ICON_\w+)\s+"((?:\\x[0-9A-Fa-f]{2})+)"', _hdr, re.M):
        _have[_mm.group(1)] = ord(bytes.fromhex(_mm.group(2).replace('\\x', '')).decode('utf-8'))
    if _have != _want:
        err(_fid, 'include/app_display_icons.h does not match fonts/MaterialSymbols.json; run scripts/material_symbols.py')
    if 'Material Symbols' not in (_app_display / 'NOTICE').read_text() or not (_app_display / 'fonts' / 'LICENSE-MaterialSymbols.txt').is_file():
        err(_fid, 'the Material Symbols icons ship without their Apache-2.0 notice (app_display/NOTICE, fonts/LICENSE-MaterialSymbols.txt)')
    _facts_text = (ROOT / 'code_blocks/frameworks/display/block.yml').read_text()
    for _icon in sorted(set(re.findall(r'APP_ICON_\w+', _facts_text))):
        if _icon not in _have:
            err(_fid, f'block.yml names {_icon}, which app_display_icons.h does not define')

# base_firmware/facts.yml: the facts every product's seed carries
# (`firmwareFacts`), same shape as a block's, and every console command it
# names is registered by the base console.
_bf = ROOT / 'base_firmware' / 'facts.yml'
if _bf.is_file():
    _doc = yaml.safe_load(_bf.read_text()) or {}
    _facts = _doc.get('facts')
    if not isinstance(_facts, dict) or not _facts or not all(isinstance(v, str) and v.strip() and len(v) <= 400 for v in _facts.values()):
        err('base_firmware/facts.yml', 'facts: must be a non-empty mapping of key: "sentence" (400 characters at most)')
    _src = (ROOT / 'base_firmware' / 'components' / 'app_console' / 'app_console.cpp').read_text()
    for _c in _doc.get('console_commands') or []:
        if f'"{_c}"' not in _src:
            err('base_firmware/facts.yml', f'console command "{_c}" is not registered by app_console')

# A framework fact keyed `not_*` names device types the framework does NOT
# carry; a type it names that has the framework's binding (any `<fw>_*` slot)
# is a stale fact, and every product's seed would tell the owner a falsehood.
_DT_DIR = ROOT / 'code_blocks' / 'device_types'
for by in sorted(ROOT.glob('code_blocks/frameworks/*/block.yml')):
    try:
        facts = (yaml.safe_load(by.read_text()) or {}).get('facts') or {}
    except yaml.YAMLError:
        continue
    fw = by.parent.name
    for k, v in (facts.items() if isinstance(facts, dict) else []):
        if not (isinstance(k, str) and k.startswith('not_') and isinstance(v, str)):
            continue
        text = v.replace("/", " ")  # "on/off light switch" names on_off_light_switch
        # longest names first, each match blanked, so "heat pump" is not also "pump"
        for dt in sorted(_DT_DIR.iterdir(), key=lambda d: -len(d.name)):
            human = dt.name.replace('_', ' ')
            pat = rf'\b{re.escape(human)}\b'
            if not re.search(pat, text, re.I):
                continue
            text = re.sub(pat, ' ', text, flags=re.I)
            if any(f.name.startswith(f'{fw}_') for f in (dt / 'slots').glob('*')):
                err(f'frameworks/{fw}', f'facts.{k} says "{human}" is not carried, but device_types/{dt.name} has {fw}_* slots')

# VIDEO STREAMS: every block's provides_video / reads_video declaration, checked
# here rather than only when a product composes it (engine/src/video.ts checks
# those). Keys, required strings and formats mirror the engine;
# a max_raw key a block or framework sidecar sets must equal its default, since
# the validator reads only the product's own keys.
FRAME_FORMATS = {'rgb565', 'rgb565_be', 'rgb888', 'gray8', 'h264', 'h265', 'mjpeg'}
FRAME_DECL = {
    'provides_video': ({'name', 'symbol', 'header', 'component'}, {'formats', 'max_raw'}),
    'reads_video': ({'name', 'show', 'header', 'component'}, {'formats', 'width', 'height', 'fps', 'active'}),
}
max_raw_keys = {}
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    d = yaml.safe_load(by.read_text()) or {}
    bid = f'{by.parent.parent.name}/{by.parent.name}'
    for side, (need, opt) in FRAME_DECL.items():
        decl = d.get(side)
        if decl is None:
            continue
        if not isinstance(decl, dict):
            err(bid, f'{side} must be a map')
            continue
        for k in sorted(set(decl) - need - opt):
            err(bid, f'{side}: unknown key "{k}" (known: {", ".join(sorted(need | opt))})')
        for k in sorted(need):
            if not isinstance(decl.get(k), str) or not decl[k].strip():
                err(bid, f'{side}: "{k}" is required (a string)')
        m = re.fullmatch(r'\{\{\s*cfg\.(\w+)\s*\}\}', str(decl.get('name', '')))
        if not m or m.group(1) not in (d.get('params') or {}):
            err(bid, f'{side}: name must be "{{{{cfg.<param>}}}}", naming one of the block\'s params')
        fmts = decl.get('formats')
        if fmts is not None:
            if not isinstance(fmts, list) or not fmts:
                err(bid, f'{side}: formats must be a non-empty list')
            else:
                for f in fmts:
                    if f not in FRAME_FORMATS:
                        err(bid, f'{side}: unknown frame format "{f}" (one of {", ".join(sorted(FRAME_FORMATS))})')
        mr = decl.get('max_raw') if side == 'provides_video' else None
        if mr is not None:
            if not isinstance(mr, dict) or not isinstance(mr.get('default'), int):
                err(bid, 'provides_video.max_raw needs a whole-number default')
                continue
            parts = [mr]
            minus = mr.get('minus')
            if isinstance(minus, dict):
                if not isinstance(minus.get('default'), int) or not isinstance(minus.get('plus', 0), int):
                    err(bid, 'provides_video.max_raw.minus needs a whole-number default (and plus)')
                parts.append(minus)
            elif minus is not None and not isinstance(minus, int):
                err(bid, 'provides_video.max_raw.minus must be a number or { sdkconfig, default, plus }')
            for part in parts:
                key = part.get('sdkconfig')
                if key is not None:
                    if not (isinstance(key, str) and key.startswith('CONFIG_')):
                        err(bid, f'provides_video.max_raw: sdkconfig "{key}" is not a CONFIG_ key')
                    elif isinstance(part.get('default'), int):
                        max_raw_keys[key] = (bid, part['default'])
for key, (owner, default) in sorted(max_raw_keys.items()):
    for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
        bid = f'{by.parent.parent.name}/{by.parent.name}'
        set_in = [((yaml.safe_load(by.read_text()) or {}).get('sdkconfig') or {}).get(key)]
        for side in sorted(by.parent.glob('sdkconfig.*')):
            for line in side.read_text().splitlines():
                m = re.match(rf'^\s*{re.escape(key)}=(.*)$', line)
                if m:
                    set_in.append(m.group(1))
        for v in set_in:
            if v is not None and str(v).strip().strip('"') != str(default):
                err(bid, f'sets {key}={v}, but {owner}\'s provides_video.max_raw counts its room from '
                         f'default {default}: change both together')

# REPLACES: a block may name the removed blocks it took over, so a product still
# listing one is pointed at it. A name that is still a block was not removed.
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    rep = (yaml.safe_load(by.read_text()) or {}).get('replaces')
    if rep is None:
        continue
    bid = f'{by.parent.parent.name}/{by.parent.name}'
    if not isinstance(rep, list) or not all(isinstance(r, str) for r in rep):
        err(bid, '`replaces` must be a list of block ids')
        continue
    for r in rep:
        if (ROOT / 'code_blocks' / r / 'block.yml').is_file():
            err(bid, f'replaces: "{r}" is still a block — only a removed block can be replaced')
    note = (yaml.safe_load(by.read_text()) or {}).get('replaces_note')
    if note is not None and not (isinstance(note, str) and note.strip()):
        err(bid, '`replaces_note` must be a sentence')

# INCOMPATIBLE_FRAMEWORKS: a framework block may name frameworks that cannot
# share a product with it. A name that is not a framework never matches, and
# the pair it meant is silently allowed — catch the typo here, at the block.
_fw_names = {d.name for d in (ROOT / 'code_blocks' / 'frameworks').iterdir()
             if (d / 'block.yml').is_file()}
for by in sorted((ROOT / 'code_blocks' / 'frameworks').glob('*/block.yml')):
    fd = yaml.safe_load(by.read_text()) or {}
    fid = f'frameworks/{by.parent.name}'
    inc = fd.get('incompatible_frameworks')
    if inc is not None:
        if not isinstance(inc, list) or not all(isinstance(f, str) for f in inc):
            err(fid, '`incompatible_frameworks` must be a list of framework names')
            inc = []
        for f in inc:
            if f not in _fw_names:
                err(fid, f'incompatible_frameworks: "{f}" is not a framework (code_blocks/frameworks/)')
            elif f == by.parent.name:
                err(fid, 'incompatible_frameworks names the framework itself')
    # INCOMPATIBLE REASONS: each key names a framework this block's
    # incompatible_frameworks lists, and says why in one sentence.
    reasons = fd.get('incompatible_reasons')
    if reasons is not None:
        if not isinstance(reasons, dict) or not all(isinstance(v, str) and v.strip() for v in reasons.values()):
            err(fid, 'incompatible_reasons must map a framework name to one sentence')
        else:
            for k in reasons:
                if k not in (inc or []):
                    err(fid, f'incompatible_reasons.{k}: {k} is not in incompatible_frameworks')

# PARTITION TABLES: provides_partitions is what the engine matches framework
# needs against, so it must be exactly the names in the table's partitions.csv.
for td in sorted((ROOT / 'code_blocks' / 'partition-tables').iterdir()):
    if not (td / 'block.yml').is_file() or not (td / 'partitions.csv').is_file():
        continue
    have = (yaml.safe_load((td / 'block.yml').read_text()) or {}).get('provides_partitions')
    csv = [l.split(',')[0].strip() for l in (td / 'partitions.csv').read_text().splitlines()
           if l.strip() and not l.lstrip().startswith('#')]
    if have != csv:
        err(f'partition-tables/{td.name}', f'provides_partitions {have} differs from partitions.csv {csv}')
# ...and the base layout (a product naming no table) is engine/src/partitions.ts
# BASE_PARTITIONS: the engine judges a framework's needs against that list.
_base_csv = [l.split(',')[0].strip() for l in (ROOT / 'base_firmware' / 'partitions.csv').read_text().splitlines()
             if l.strip() and not l.lstrip().startswith('#')]
_m = re.search(r'BASE_PARTITIONS\s*=\s*\[([^\]]*)\]', (ROOT / 'engine' / 'src' / 'partitions.ts').read_text())
if not _m or [x.strip().strip("'\"") for x in _m.group(1).split(',') if x.strip()] != _base_csv:
    err('engine/src/partitions.ts', f'BASE_PARTITIONS must be base_firmware/partitions.csv\'s names, in order: {_base_csv}')
# PARTITIONS: what a framework needs its product's table to carry.
for by in sorted((ROOT / 'code_blocks' / 'frameworks').glob('*/block.yml')):
    parts = (yaml.safe_load(by.read_text()) or {}).get('partitions')
    if parts is not None and not (isinstance(parts, list) and all(isinstance(x, str) and x for x in parts)):
        err(f'frameworks/{by.parent.name}', 'partitions: must be a list of partition names')

# DEFAULTS: base_firmware/defaults.yml and a framework's `defaults:` name
# blocks every product gets, so each must be a chip-agnostic behavior (or, for a
# framework, a device type) that needs no cfg.
def auto_add_problems(bid: str) -> list[str]:
    """Why the engine cannot add `bid` to a product with no cfg of its own:
    it must exist, apply on every chip and need no cfg (engine autoAddProblems).
    What kind it must be is the caller's rule."""
    if bid not in block_ids:
        return [f'"{bid}" is not a block']
    if bid in block_targets:
        return [f'"{bid}" is for {block_targets[bid]} only']
    return [f'"{bid}" needs cfg.{name}' for name, spec in (block_docs[bid].get('params') or {}).items()
            if isinstance(spec, dict) and spec.get('required') and 'default' not in spec]


def check_defaults(owner: str, ids) -> None:
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
        err(owner, 'defaults: must be a list of block ids')
        return
    for bid in ids:
        if bid in block_ids and not (bid.startswith('behaviors/') or (owner.startswith('frameworks/') and bid.startswith('device_types/'))):
            err(owner, f'default "{bid}" is not a behavior' + (' or device type' if owner.startswith('frameworks/') else ''))
        else:
            for p in auto_add_problems(bid):
                err(owner, f'default {p}')


base_defaults = ROOT / 'base_firmware' / 'defaults.yml'
if base_defaults.exists():
    check_defaults('base_firmware/defaults.yml', (yaml.safe_load(base_defaults.read_text()) or {}).get('defaults') or [])
for bd in sorted((ROOT / 'code_blocks' / 'frameworks').iterdir()):
    fd = (yaml.safe_load((bd / 'block.yml').read_text()) or {}) if (bd / 'block.yml').exists() else {}
    if 'defaults' in fd:
        check_defaults(f'frameworks/{bd.name}', fd['defaults'])
    for rule in fd.get('with_frameworks') or []:
        if isinstance(rule, dict):
            extra = set(rule) - {'any', 'extra_sdkconfig'}
            if extra:
                err(f'frameworks/{bd.name}', f'with_frameworks: unknown key(s) {sorted(extra)}')
            # A misspelt framework in `any:` never matches, and the rule
            # silently never applies.
            for f in rule.get('any') or []:
                if not (ROOT / 'code_blocks' / 'frameworks' / str(f) / 'block.yml').is_file():
                    err(f'frameworks/{bd.name}', f'with_frameworks.any: "{f}" is not a framework (code_blocks/frameworks/)')
    # A framework's own partition_table must be a bundled table, or every
    # product of the framework fails at generation.
    pt = fd.get('partition_table')
    if pt is not None and not (ROOT / 'code_blocks' / 'partition-tables' / str(pt) / 'partitions.csv').is_file():
        err(f'frameworks/{bd.name}', f'partition_table: "{pt}" is not a bundled partition table (code_blocks/partition-tables/)')

    # BOARD-DERIVED SDKCONFIG: device type -> sub_type (or *) -> CONFIG_ key ->
    # literal or {{path}} into the board device (see boardDerivedSdkconfig).
    bds = fd.get('board_device_sdkconfig')
    if bds is not None:
        ok = isinstance(bds, dict) and all(
            isinstance(subs, dict) and all(
                isinstance(keys, dict) and all(isinstance(k, str) and k.startswith('CONFIG_') for k in keys)
                for keys in subs.values())
            for subs in bds.values())
        if not ok:
            err(f'frameworks/{bd.name}', 'board_device_sdkconfig must be {device type: {sub_type: {CONFIG_KEY: value}}}')
        else:
            for dtype in bds:
                if dtype not in (fd.get('drives_board_devices') or []):
                    err(f'frameworks/{bd.name}', f'board_device_sdkconfig: "{dtype}" is not in drives_board_devices')
            # An empty fallback renders `CONFIG_X=` with no value, a line Kconfig
            # warns about and ignores for an int or hex option.
            for subs in bds.values():
                for keys in subs.values():
                    for k, v in keys.items():
                        for m in re.finditer(r'\{\{\s*[\w.]+\s*\?\?\s*(.*?)\s*\}\}', str(v)):
                            if m.group(1) == '':
                                err(f'frameworks/{bd.name}', f'board_device_sdkconfig {k}: an empty ?? fallback renders "{k}=" with no value; give it a value or no fallback')
    # BOARD DEVICES A FRAMEWORK NEEDS / CHOICES IT DECLARES: lists of names.
    for field in ('needs_board_devices', 'board_choice_prefixes'):
        v = fd.get(field)
        if v is not None and not (isinstance(v, list) and all(isinstance(x, str) and x for x in v)):
            err(f'frameworks/{bd.name}', f'{field} must be a list of names')
    for pfx in fd.get('board_choice_prefixes') or []:
        if not (isinstance(pfx, str) and pfx.startswith('CONFIG_') and pfx.endswith('_')):
            err(f'frameworks/{bd.name}', f'board_choice_prefixes: "{pfx}" must start with CONFIG_ and end with _ (a choice prefix; * for the varying part)')

# REQUIRES_BLOCKS: the engine adds a required block to every product that
# composes the block naming it, so a target must be one it can add on its own —
# the defaults rule (above) plus a kind's own (engine requires.ts REQUIRABLE) —
# and the requirements must not loop.
REQUIRABLE = {'behaviors': lambda d: None if d.get('singleton') else 'is not a singleton',
              'services': lambda d: None}
for bid, reqs in sorted(block_requires.items()):
    for r in reqs:
        kind = r.split('/', 1)[0]
        if kind == 'services':
            if r not in service_ids:
                err(bid, f'requires_blocks: "{r}" is not a service (code_blocks/services/<id>/service.yml)')
            continue
        if r in block_ids and kind not in REQUIRABLE:
            err(bid, f'requires_blocks: "{r}" cannot be required ({", ".join(REQUIRABLE)} only)')
            continue
        problems = auto_add_problems(r)
        if not problems:
            own = REQUIRABLE[kind](block_docs[r])
            problems = [f'"{r}" {own}'] if own else []
        for p in problems:
            err(bid, f'requires_blocks: {p}')


def _requires_cycle(start: str):
    stack = [(start, [start])]
    while stack:
        node, path = stack.pop()
        for nxt in block_requires.get(node, []):
            if nxt == start:
                return [*path, nxt]
            if nxt not in path:
                stack.append((nxt, [*path, nxt]))
    return None


_cycles: set[frozenset] = set()
for bid in sorted(block_requires):
    cyc = _requires_cycle(bid)
    if cyc and frozenset(cyc) not in _cycles:
        _cycles.add(frozenset(cyc))
        err(bid, f'requires_blocks cycle: {" → ".join(cyc)}')

# BLOCK SOURCES (src/) land side by side in a generated tree's
# components/app_logic/, beside what the engine writes there itself
# (generator.ts APP_LOGIC_GENERATED_FILES) and the base's own files: a name
# taken twice is one file silently replacing another. A header must also not
# share a name with any component's public header (the base's, a framework's,
# one the engine writes), which it would shadow inside app_logic.
_gen = re.search(r'APP_LOGIC_GENERATED_FILES\s*=\s*\[([^\]]*)\]', (ROOT / 'engine' / 'src' / 'generator.ts').read_text())
if not _gen:
    err('engine/src/generator.ts', 'APP_LOGIC_GENERATED_FILES not found — block sources cannot be checked against it')
_gen_names = [x.strip().strip("'\"") for x in (_gen.group(1).split(',') if _gen else []) if x.strip()]
_reserved = {n.lower(): f'components/app_logic/{n}' for n in _gen_names}
_base_logic = ROOT / 'base_firmware' / 'components' / 'app_logic'
for _d in (_base_logic, _base_logic / 'include'):
    if _d.is_dir():
        _reserved.update({f.name.lower(): f.relative_to(ROOT).as_posix() for f in _d.iterdir()})
for _h in [*ROOT.glob('base_firmware/components/*/include/*.h'),
           *ROOT.glob('code_blocks/frameworks/*/components/*/include/*.h')]:
    _reserved.setdefault(_h.name.lower(), _h.relative_to(ROOT).as_posix())
for _ts in sorted((ROOT / 'engine' / 'src').rglob('*.ts')):
    for _m in re.finditer(r'components/(\w+)/include/(\w+\.h)\b', _ts.read_text()):
        _reserved.setdefault(_m.group(2).lower(), f'components/{_m.group(1)}/include/{_m.group(2)} (written by the engine)')
for _key, owners in sorted(block_sources.items()):
    bid, name = owners[0]
    if len(owners) > 1:
        err(bid, f'src/{name} is also shipped by {", ".join(o for o, _ in owners[1:])}: block sources share '
                 f'components/app_logic/, so one would replace the other — rename one of them')
    if _key in _reserved:
        err(bid, f'src/{name} is a name the generated tree already has ({_reserved[_key]}) — rename it after the block')

# DEPRECATED COMPONENTS: base_firmware/deprecated_components.yml is read by the
# platform's component tools, so its shape is checked here, and no block may
# depend on a listed component unless the entry names it under `allowed_in`.
def dep_key(name: str) -> str:
    # A dependency with no namespace is the component manager's `espressif/`.
    n = name.strip().lower()
    return n if '/' in n else f'espressif/{n}'


deprecated_file = ROOT / 'base_firmware' / 'deprecated_components.yml'
deprecated: dict[str, set[str]] = {}
if deprecated_file.exists():
    where = 'base_firmware/deprecated_components.yml'
    entries = (yaml.safe_load(deprecated_file.read_text()) or {}).get('deprecated')
    if not isinstance(entries, list):
        err(where, 'deprecated: must be a list')
        entries = []
    for e in entries:
        if not isinstance(e, dict) or not isinstance(e.get('component'), str) or '/' not in e['component']:
            err(where, 'each entry needs component: <namespace>/<name>')
            continue
        if not isinstance(e.get('reason'), str) or not e['reason'].strip():
            err(where, f'{e["component"]}: missing reason')
        reps = e.get('replacements')
        if not isinstance(reps, list) or not reps or not all(
                isinstance(r, dict) and isinstance(r.get('component'), str) and isinstance(r.get('use'), str) for r in reps):
            err(where, f'{e["component"]}: replacements must be a non-empty list of {{component, use}}')
        allowed = e.get('allowed_in') or []
        if not isinstance(allowed, list) or not all(isinstance(a, str) for a in allowed):
            err(where, f'{e["component"]}: allowed_in must be a list of block ids')
            allowed = []
        for a in allowed:
            if a not in block_ids:
                err(where, f'{e["component"]}: allowed_in names "{a}", which is not a block')
        deprecated[e['component'].lower()] = set(allowed)

for manifest in sorted([*ROOT.glob('code_blocks/**/idf_component.yml'), *ROOT.glob('base_firmware/**/idf_component.yml')]):
    rel = manifest.relative_to(ROOT)
    owner = '/'.join(rel.parts[1:3]) if rel.parts[0] == 'code_blocks' else 'base_firmware'
    deps = (yaml.safe_load(manifest.read_text()) or {}).get('dependencies') or {}
    for name in deps:
        key = dep_key(str(name))
        if key in deprecated and owner not in deprecated[key]:
            err(rel.as_posix(), f'depends on {key}, which is deprecated (base_firmware/deprecated_components.yml) — use its replacements, or list {owner} under allowed_in with the reason')

# A component header that declares functions carries C linkage guards. The
# components are C++ while block slots and a product's own components may be
# C: without `extern "C"` a C caller compiles and then fails at link against
# the mangled names.
_PROTO = re.compile(r'^[A-Za-z_][\w \t*]*?\b\w+\s*\([^;{]*\)\s*(?:__attribute__\(\(\w+\)\)\s*)?;', re.M)
for h in sorted([*ROOT.glob('base_firmware/components/*/include/**/*.h'),
                 *ROOT.glob('code_blocks/**/include/**/*.h')]):
    text = h.read_text(errors='ignore')
    code = re.sub(r'//[^\n]*', '', re.sub(r'/\*.*?\*/', '', text, flags=re.S))
    if re.search(r'\b(namespace|class|template)\b', code):
        continue  # a C++-only header
    if _PROTO.search(code) and '__cplusplus' not in text:
        err(h.relative_to(ROOT).as_posix(), 'declares functions without an `extern "C"` guard (#ifdef __cplusplus) — C callers would not link')
    if len(re.findall(r'extern\s+"C"\s*\{', code)) > 1:
        err(h.relative_to(ROOT).as_posix(), 'opens `extern "C" {` more than once — one guard per header, or a brace is left unclosed')

# MQTT PUBLISHES: an mqtt_* slot publishes with zc_mqtt_publish, which only
# queues. esp_mqtt_client_publish blocks its caller on the network, and these
# slots run on whatever task changed the param (often the esp_timer task).
for slot in sorted(ROOT.glob('code_blocks/*/*/slots/mqtt_*')):
    if 'esp_mqtt_client_publish' in slot.read_text():
        err(slot.relative_to(ROOT).as_posix(), 'calls esp_mqtt_client_publish; use zc_mqtt_publish (same arguments without the client), which never blocks')

# assembly must succeed (proves the authoring→consumption transform is valid)
r = subprocess.run([sys.executable, str(ROOT / 'scripts/assemble_blocks.py'), '--check'],
                   capture_output=True, text=True)
if r.returncode != 0:
    err('assemble', r.stderr.strip() or 'assembly failed')

# scenes/ — a `ui: scene` sample's own screens, one GSP scene per JSON file,
# written into the tree in place of the seed main.json (engine loader.ts
# loadProductScenes). Only the shape is checked here: gspc judges the scenes
# themselves when CI builds the sample.
for sd in sorted(ROOT.glob('product_configurations/*/scenes')):
    pid = sd.parent.name
    try:
        d = yaml.safe_load((sd.parent / 'product.yml').read_text()) or {}
    except yaml.YAMLError:
        continue
    if d.get('ui') != 'scene':
        err(pid, 'scenes/: only a `ui: scene` product carries scene files')
    files = sorted(sd.iterdir())
    for f in files:
        if f.is_dir() or f.suffix != '.json':
            err(pid, f'scenes/{f.name}: only .json scene files here (fonts and images belong to the block)'); continue
        try:
            sc = json.loads(f.read_text())
        except ValueError as e:
            err(pid, f'scenes/{f.name}: not JSON: {e}'); continue
        if not isinstance(sc, dict) or not isinstance(sc.get('screen'), str) or not isinstance(sc.get('objects'), list):
            err(pid, f'scenes/{f.name}: a scene is an object with "screen" (its name) and "objects"')
        elif sc['screen'] != f.stem:
            err(pid, f'scenes/{f.name}: "screen" must be the file name ({f.stem}), got {sc["screen"]!r}')
    if not (sd / 'main.json').exists():
        err(pid, 'scenes/: main.json is required (the firmware starts on the main scene)')

# INTERFACE: what a block's firmware creates as a PHONE sees it (zc-interface/1;
# the platform derives interface.json from these declarations — esp-zerocode-ai
# docs/contracts/device-app-contract.md). Declared, never parsed from the
# slots, so the shape is checked here: ids are [a-z0-9_]+, every param names
# the RainMaker param the slot creates, an event names a param the same block
# declares, and services belong to framework blocks only.
_IF_TYPES = {'bool', 'int', 'float', 'string'}
_IF_UIS = {'toggle', 'slider', 'hue', 'number', 'text', 'timestamp', 'timezone'}
_IF_ID = re.compile(r'^[a-z0-9_]+$')

def _check_if_params(owner: str, where: str, params) -> set:
    ids = set()
    if not isinstance(params, list):
        err(owner, f'{where}: params must be a list')
        return ids
    for i, p in enumerate(params):
        at = f'{where}.params[{i}]'
        if not isinstance(p, dict):
            err(owner, f'{at}: must be a mapping'); continue
        pid = p.get('id')
        if not isinstance(pid, str) or not _IF_ID.match(pid):
            err(owner, f'{at}.id must match [a-z0-9_]+')
        elif pid in ids:
            err(owner, f'{at}.id "{pid}" is declared twice')
        else:
            ids.add(pid)
        if not isinstance(p.get('label'), str) or not p['label'].strip():
            err(owner, f'{at}.label must be a non-empty string')
        if p.get('type') not in _IF_TYPES:
            err(owner, f'{at}.type must be one of {sorted(_IF_TYPES)}')
        if p.get('access') not in ('r', 'rw'):
            err(owner, f'{at}.access must be r or rw')
        if 'ui' in p and p['ui'] not in _IF_UIS:
            err(owner, f'{at}.ui must be one of {sorted(_IF_UIS)}')
        if not isinstance(p.get('param'), str) or not p['param'].strip():
            err(owner, f'{at}.param (the RainMaker param id the slot creates) must be a non-empty string')
        for k in ('min', 'max', 'step'):
            if k in p and not isinstance(p[k], (int, float)):
                err(owner, f'{at}.{k} must be a number')
        if 'suggest' in p and p['suggest'] != 'phone':
            err(owner, f'{at}.suggest may only be "phone"')
        for k in p:
            if k not in {'id', 'label', 'type', 'access', 'ui', 'min', 'max', 'step', 'unit', 'suggest', 'param', 'rmaker_type', 'section'}:
                err(owner, f'{at}: unknown key "{k}"')
    return ids

for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    bd = by.parent
    owner = f'{bd.parent.name}/{bd.name}'
    doc = yaml.safe_load(by.read_text()) or {}
    decl = doc.get('interface')
    if decl is None:
        continue
    if not isinstance(decl, dict) or set(decl) - {'rainmaker'}:
        err(owner, 'interface: must be a mapping with only `rainmaker:` (zc-interface/1 binds through RainMaker)')
        continue
    rm = decl.get('rainmaker')
    if not isinstance(rm, dict):
        err(owner, 'interface.rainmaker must be a mapping'); continue
    for k in rm:
        if k not in {'device', 'device_of', 'params', 'events', 'services'}:
            err(owner, f'interface.rainmaker: unknown key "{k}"')
    if 'device' in rm and not isinstance(rm['device'], str):
        err(owner, 'interface.rainmaker.device must be a string ("{{cfg.label}}" or "*")')
    # device_of: the params go on the device an EARLIER instance created, named
    # by that instance's prefix through one of this block's own params.
    if 'device_of' in rm:
        m = re.fullmatch(r'\{\{\s*cfg\.([A-Za-z0-9_]+)\s*\}\}', rm['device_of']) if isinstance(rm['device_of'], str) else None
        if 'device' in rm:
            err(owner, 'interface.rainmaker: declare device or device_of, not both')
        elif not m:
            err(owner, 'interface.rainmaker.device_of must be "{{cfg.<param>}}"')
        elif m.group(1) not in (doc.get('params') or {}):
            err(owner, f'interface.rainmaker.device_of names cfg.{m.group(1)}, which is not one of the block\'s params')
    ids = _check_if_params(owner, 'interface.rainmaker', rm['params']) if 'params' in rm else set()
    for i, e in enumerate(rm.get('events') or []):
        at = f'interface.rainmaker.events[{i}]'
        if not isinstance(e, dict):
            err(owner, f'{at}: must be a mapping'); continue
        if not isinstance(e.get('id'), str) or not _IF_ID.match(e['id']):
            err(owner, f'{at}.id must match [a-z0-9_]+')
        if not isinstance(e.get('label'), str) or not e['label'].strip():
            err(owner, f'{at}.label must be a non-empty string')
        if e.get('on_param') not in ids:
            err(owner, f'{at}.on_param must name a param this block declares')
    if 'services' in rm:
        if bd.parent.name != 'frameworks':
            err(owner, 'interface.rainmaker.services: only a framework block declares services')
        for i, svc in enumerate(rm['services'] or []):
            at = f'interface.rainmaker.services[{i}]'
            if not isinstance(svc, dict) or not isinstance(svc.get('name'), str):
                err(owner, f'{at}: needs a name'); continue
            _check_if_params(owner, at, svc.get('params') or [])
    if bd.parent.name in ('frameworks',) and ('device' in rm or 'device_of' in rm):
        err(owner, 'interface.rainmaker.device: a framework block declares services, not a device')

# A generated device-data key (source: generated) is the flash form's to mint:
# data/string, required, no default, with a shape.
for by in sorted(ROOT.glob('code_blocks/*/*/block.yml')):
    bd = by.parent
    owner = f'{bd.parent.name}/{bd.name}'
    dd = (yaml.safe_load(by.read_text()) or {}).get('device_data') or {}
    ns = dd.get('namespace') if isinstance(dd, dict) else None
    if isinstance(ns, str) and ns.startswith(SERVICE_NS_PREFIXES):
        err(owner, f'device_data.namespace "{ns}": {" and ".join(SERVICE_NS_PREFIXES)} are kept for service files')
    for k in (dd.get('keys') or []) if isinstance(dd, dict) else []:
        if not isinstance(k, dict):
            continue
        src = k.get('source')
        if src not in (None, 'user', 'generated', 'product'):
            err(owner, f'device_data key "{k.get("key")}": source must be user, generated or product')
        if src == 'product':
            if k.get('type', 'data') != 'data' or k.get('encoding') != 'string' or 'default' in k or k.get('required') is False:
                err(owner, f'device_data key "{k.get("key")}": a product key is data/string, required, with no default')
        if src == 'generated':
            if k.get('generate') not in ('hex4', 'hex8', 'hex16', 'hex32'):
                err(owner, f'device_data key "{k.get("key")}": a generated key needs generate = hex4 | hex8 | hex16 | hex32')
            if k.get('type', 'data') != 'data' or k.get('encoding') != 'string' or 'default' in k or k.get('required') is False:
                err(owner, f'device_data key "{k.get("key")}": a generated key is data/string, required, with no default')
        elif 'generate' in k:
            err(owner, f'device_data key "{k.get("key")}": generate is only for a generated key')

# SERVICE FILES: the engine's validator, the same one a product's own service
# goes through — not a second copy of its rules here.
for sd in sorted((ROOT / 'code_blocks' / 'services').glob('*')):
    if sd.is_dir() and not (sd / 'service.yml').is_file():
        err(f'services/{sd.name}', 'no service.yml')
if service_ids:
    if not (ROOT / 'engine' / 'dist' / 'index.js').is_file():
        err('services', 'checking service files needs the engine built: npm run build')
    else:
        try:
            res = subprocess.run(['node', str(ROOT / 'scripts' / 'check-services.mjs')],
                                 capture_output=True, text=True, check=True, timeout=120)
            for sid, problems in json.loads(res.stdout).items():
                for pr in problems:
                    err(f'services/{sid}', pr)
        except (OSError, subprocess.SubprocessError, ValueError) as e:
            err('services', f'scripts/check-services.mjs failed: {e}')

if errors:
    print('\n'.join(f'ERROR {e}' for e in errors))
    print(f'\n{len(errors)} error(s)')
    sys.exit(1)
print(f'OK: {len(block_ids)} blocks, {len(service_ids)} services, {len(baselines)} baselines, '
      f'{len(list(ROOT.glob("product_configurations/*/product.yml")))} products — structurally valid')
