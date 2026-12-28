# Block tests

A block test runs the block the way a product does: the engine composes it
into a firmware, the firmware runs in [esp-emu](https://github.com/espressif/esp-emulator),
and Unity cases call the block's own API there. A test that talks to a real
service talks to the real service; nothing is canned.

```bash
scripts/test-block.sh                                # every block that has tests
scripts/test-block.sh services/discord               # one block
scripts/test-block.sh --changed-since origin/main    # what a change reaches
scripts/test-block.sh selftest -- -k reboot          # after --, pytest's own options
scripts/test-block.sh --lane 2/3                     # every third firmware, from the second
```

`--lane` is how the `test:blocks` job splits a run over parallel jobs. A host
test whose setup went to another lane shows there as skipped ("empty parameter
set") and runs in that lane.

It needs `IDF_PATH`, `esp-emu` on `PATH` (or `ZC_ESP_EMU`) and pytest in IDF's
Python (`pip install pytest pytest-rerunfailures` after `export.sh`). A test
with `parts:` needs a release build of esp-emu (a local build without the
`cosim-parts` feature has no `--cosim-board`); `scripts/ci-esp-emu.sh` fetches
the pinned one and prints its folder: `PATH="$(scripts/ci-esp-emu.sh):$PATH"`.
A firmware that has not changed is not rebuilt. Results, the device console of every test
and the build logs are in `_generated/block-tests/`.

## What a block adds

A flat `tests/` folder beside its `block.yml` (or `service.yml`). It is never
published with the catalog.

```
code_blocks/services/discord/tests/
  test.yml            a setup: the product to build the block into
  test_send.c         Unity cases
  pytest_discord.py   optional: what the host does and checks
```

### A setup: `<name>.yml`

```yaml
schema: zc-block-test/1
tier: live                  # default hermetic
chips: [esp32c6]            # default [esp32c6]
sources: [test_send.c]      # default: every test_*.c in the folder
product:                    # a product.yml, without id / name / description
  frameworks: []
  services: [discord]
  instances:
    - { block: behaviors/wifi_station, prefix: WIFI, cfg: {} }
device_data:                # <namespace>/<key> of the product's device data
  zcs_discord/webhook_url: ZC_TEST_DISCORD_WEBHOOK_URL    # an environment variable's NAME
parts:                      # virtual parts wired to the device's pins
  sensor: { part: sht31, pins: { SDA: 6, SCL: 7 } }       # an esp-virtual-parts id, its pin names → GPIO
mocks: [http]               # a scripted network in place of the real one (hermetic only)
```

One file is one firmware. Several files are several setups (`active_high.yml`,
`active_low.yml`); each runs every case of its sources and is reported as
`<block>[<setup>-<chip>]::<case>`.

- **`tier: hermetic`** needs nothing outside the emulator. It runs on an MR
  whenever anything the firmware is built from changed.
- **`tier: live`** reaches a real service: the emulator gets a network and,
  when the product has `behaviors/wifi_station`, the device is joined to it
  before the first case. It runs only when the block's own folder changed, and
  is retried once. The emulator sends name lookups to the first resolver in
  the host's `/etc/resolv.conf`; where that is an IPv6 address every lookup
  fails, and `ZC_TEST_DNS=<an IPv4 resolver>` names another.
- **`device_data`** values are written to the device's `fctry` partition before
  it boots, as the flash form does for a real device, so a credential is never
  typed on the console. A test whose variable is not set is skipped, and fails
  instead where `ZC_TEST_REQUIRE_SECRETS=1` (CI, except a fork's pipeline). A
  test fails if the device prints one of those values (any line of one that
  spans several), and so does the run, even where a retry of the test passes;
  saved logs carry `<VARIABLE_NAME>` in its place.
- **`parts`** puts esp-virtual-parts models on the emulated pins, so a driver
  talks to its device over the real bus. The pin names are the part's own
  (`io.pins` in its `part.json`); `addr` sets a strapped I2C address. The part
  and its module come from the published catalog (`ZC_PARTS_URL`), or from a
  checkout with built modules when `ZC_PARTS_DIR` names one. They are not
  pinned: a hermetic test with parts follows the catalog.
- **`mocks: [http]`** answers the block's HTTP requests from the case's own
  script, for what a real service cannot be asked to give: an outage, a 429 or
  a 5xx, a body that is cut or is not JSON. The block is not changed and no
  fixture mode is switched on: the linker hands every `esp_http_client_*` call
  `behaviors/net_client` makes to `support/zc_http_mock.c` (`--wrap`), so the
  queue, the retries, the rate limit and the parsing under test are the real
  ones. A case includes `zc_http_mock.h`, scripts the answers in order
  (`zc_http_mock_script`), may take the network away (`zc_http_mock_network`),
  and reads back how many requests were made, their URLs, when each
  started and the headers of the last one. Such a setup is hermetic, in a file of its own beside the live one,
  each naming its `sources:`.

### Cases: `test_*.c`

```c
#include "zc_test.h"

TEST_CASE("Discord accepts a message", "[discord][host]")
{
    TEST_ESP_OK(zc_svc_discord_send("hello"));
    ...
    zc_test_report("id", "%s", s_id);
}
```

The sources are compiled into the product's `components/app_logic/`, so a case
includes what product code includes: `app_config.h`, `app_driver.h`, the
block's own headers, and any component the product's blocks already require.
Each case runs on a freshly flashed device, on the console task, when the host
types `zc-test run "<name>"`. A name holds letters, digits, spaces and
`_ . , -`.

`zc_test_report(key, fmt, ...)` hands the host a value. A case tagged `[host]`
is left to the host script; every other case is run and judged on its own.

### The host script: `pytest_<block>.py`

Needed only to act or check at the device's peer: ask the service what arrived,
read or change a virtual part, restart the device between two cases.

```python
import pytest

def test_message_arrives(dut):
    sent = dut.run_case('Discord accepts a message')     # raises if the case fails
    assert fetch_message(sent.reports['id']) == 'hello'

@pytest.mark.zc_setup('active_low')                      # one setup only
def test_idle_level(dut): ...
```

`dut` is one booted device per test: `run_case(name, timeout=120)`, `reboot()`
(flash kept), `command(line)`, `expect(regex, timeout)`, `output()`.
`dut.part(name)` is a part of the setup: `input(kind)` hands it an interaction
its `part.json` lists (`warmer`, `press`), `state()` is what it shows as a dict
of strings, `render()` what it draws that is new, as bytes (a relay or an LED:
one byte, 255 when closed or lit), `unplug()` takes it off the board and
`plug()` puts a new one back. The check
(`node scripts/block-tests.mjs check`, part of `validate:blocks`) fails a
`[host]` case no script names, a setup with no case, a `test_*.c` no setup
compiles, a `zc_setup` naming no setup of the folder, and two setups whose
firmware would get one name.

Three blocks to copy from: `services/open_meteo/tests/` (a real service and a
host script that asks the service the same question; a second, mocked setup
for the failures), `drivers/sht3x/tests/` (a sensor part the host reads,
changes and unplugs, before boot too; a second setup for its other address) and `drivers/relay/tests/` (output parts the host watches, one
setup per polarity, two instances).

## What to cover

A new block comes with its `tests/` folder, and a change to a block changes
its tests in the same merge request: a new param or behaviour gets a case, a
fixed bug gets the case that would have caught it. A block that has no tests
yet gets a folder covering at least what the change touches.

A block's tests are complete when each of these has a case, or does not apply:

- **Every param** in `block.yml` changes what the device does: an address, a
  polarity, an interval. Two values one firmware cannot hold are two setups.
- **Boot**: the state of each output and of each param the block writes,
  before anything writes to it, and the same after a restart (`dut.reboot()`).
- **The peer saw it**: what the block drives or sends is checked at the part
  (`state()`, `render()`) or at the service, not only read back on the device.
- **The ends of each range**: lowest, highest, zero and below zero, not only a
  value in the middle.
- **The same write again**, and several writes in quick succession.
- **The peer failing and coming back**: a part unplugged and plugged, a
  request the service refuses, an argument that is not valid. The block says
  so, publishes nothing false, and recovers.
- **A second instance** in the same product, where a product may list two.
- **A service**: every endpoint, each argument's signs and limits, each rule
  under `responses`, and each error the API returns at once, against the real
  service; and against a scripted network (`mocks: [http]`) the URL it asks
  for, a server error and a 429 asked again, no connection, no network, a
  refusal, and a body that is not JSON, lacks a value or is too long.

Break the block on purpose and watch the case fail before trusting it. What
the emulator cannot show (a pulse shorter than a part's state, a corrupted
frame no part sends) is named in the merge request as not covered. A driver
with no part in esp-virtual-parts tests what needs no peer and says the same.

## The harness's own tests

`tests/emu/selftest/` is a block's `tests/` folder for the harness itself: a
passing, a failing and a crashing case, a report, a reboot, device data and the
printed-secret check. It runs whenever anything under `tests/emu/` changes.

## Not here yet

A controller for Matter and RainMaker devices, pinned part modules, a second
chip per test by default, and the GitHub Actions copy of the `test:blocks` job.
