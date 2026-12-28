# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""Block tests, host side: a pytest plugin that runs a block's test firmware in
esp-emu and reads its Unity cases' results off the console.

scripts/block-tests.mjs writes the plan (which firmware, which cases, what each
needs); scripts/test-block.sh builds and calls pytest with this plugin. A case
with no [host] tag is run by test_cases.py. A block that has to act or check
at the device's peer (press a part, ask a service what arrived) adds
tests/pytest_<block>.py beside its cases and takes the `dut` fixture:

    def test_message_arrives(dut):
        sent = dut.run_case('Discord accepts a message')
        assert fetch(sent.reports['id'])['content'] == sent.reports['marker']
"""

import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BOOTED = 'Console ready'
# What esp-emu's `--net user` access point is called, and its password.
EMU_SSID, EMU_PASSWORD = 'myssid', 'mypassword'
WIFI_BLOCK = 'behaviors/wifi_station'
# Where the virtual parts are published (esp-virtual-parts scripts/publish.sh).
PARTS_URL = 'https://esp-zerocode.ai/catalog/hardware'
PARTS_CACHE = None
ANSI = re.compile(r'\x1b\[[0-9;]*m')
VERDICT = re.compile(r'^.*?:\d+:(?P<name>.+?):(?P<verdict>PASS|FAIL|IGNORE)(?:: ?(?P<message>.*))?$')
REPORT = re.compile(r'^ZCT report (?P<key>[^=\s]+)=(?P<value>.*)$')


class CaseFailed(AssertionError):
    """A case's Unity assertion failed, or the device did not finish it."""


class SecretLeaked(AssertionError):
    """A value given to the device as device data came back out on its console."""


class CaseResult:
    def __init__(self, name, reports, lines):
        self.name = name
        self.reports = reports
        self.lines = lines


class Part:
    """A virtual part wired to the device: what the host can do to it and read off it."""

    def __init__(self, dut, name):
        self._dut = dut
        self.name = name

    def input(self, kind, times=1):
        """Hands the part an interaction its part.json lists under io.emu.inputs (`press`, `warmer`)."""
        self._dut.control('\n'.join([f'part {self.name} input {kind}'] * times))

    def unplug(self):
        """Takes the part off the board while the firmware runs: nothing answers on its pins."""
        self._dut.control(f'part {self.name} remove')

    def plug(self):
        """Puts the part back as the setup wires it. It is a new part: it starts from its defaults."""
        wired = self._dut.wired[self.name]
        pins = ' '.join(f'{pin}={gpio}' for pin, gpio in wired['pins'].items())
        addr = f" addr={int(str(wired['addr']), 0)}" if 'addr' in wired else ''
        self._dut.control(f"part {self.name} add {wired['module']} {pins}{addr}")

    def render(self):
        """What the part draws that is new since it was last asked, as bytes;
        empty when nothing changed. The layout is the part's own (a relay or an
        LED: one byte, 255 when closed or lit)."""
        return bytes.fromhex(self._dut.control(f'part {self.name} render'))

    def state(self):
        """What the part shows, as a dict of strings (`{'temperature': '22.5'}`)."""
        answer = self._dut.control(f'part {self.name} state')
        pairs = re.findall(r'((?:\\.|[^\\ =])+)=((?:\\.|[^\\ ])*)', answer)
        unescape = lambda s: re.sub(r'\\(.)', lambda m: '\n' if m[1] == 'n' else m[1], s)
        return {unescape(k): unescape(v) for k, v in pairs}


class Dut:
    """One emulated device running one test firmware. Fresh flash every time."""

    def __init__(self, entry, secrets, log_path):
        self.entry = entry
        self._secrets = [(var, text) for var, value in secrets.items() for text in secret_lines(value)]
        self._log_path = log_path
        self._lines = []
        self._leaks = []
        self._cursor = 0
        self._eof = False
        self._cond = threading.Condition()
        self._proc = None
        self._control_port = None
        self.wired = {}
        self._work = tempfile.TemporaryDirectory(prefix='zct-')
        self._image = ROOT / entry['image']
        if entry['deviceData']:
            self._image = provision(entry, secrets, Path(self._work.name))

    @property
    def live(self):
        return self.entry['tier'] == 'live'

    def boot(self):
        emu = os.environ.get('ZC_ESP_EMU') or shutil.which('esp-emu')
        if not emu:
            pytest.fail('esp-emu is not on PATH (or set ZC_ESP_EMU to it)')
        args = [emu, '--chip', self.entry['chip'], '--firmware', str(self._image), '--timeout', '1800']
        if self.live:
            # The emulator forwards name lookups to the host's first resolver
            # and cannot use an IPv6 one: ZC_TEST_DNS names another.
            dns = os.environ.get('ZC_TEST_DNS')
            args += ['--net', f'user,dns={dns}' if dns else 'user']
        if self.entry['parts']:
            board = Path(self._work.name) / 'board.json'
            self.wired = {name: wired_part(name, p) for name, p in self.entry['parts'].items()}
            board.write_text(json.dumps({'parts': self.wired}))
            with socket.socket() as free:
                free.bind(('127.0.0.1', 0))
                self._control_port = free.getsockname()[1]
            args += ['--cosim-board', str(board), '--control-tcp', f'127.0.0.1:{self._control_port}']
        self._proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self.expect(BOOTED, timeout=60)
        if self.live and WIFI_BLOCK in self.entry['uses']:
            self.command(f'wifi-set {EMU_SSID} {EMU_PASSWORD}')
            self._expect_network()
        self._settle()

    def part(self, name):
        """The part the setup names `name` under `parts:`."""
        if name not in self.entry['parts']:
            pytest.fail(f"{self.entry['manifest']} wires no part '{name}'")
        return Part(self, name)

    def control(self, line):
        """Commands on the emulator's control channel, one a line; returns what follows the last `ok`."""
        with socket.create_connection(('127.0.0.1', self._control_port), timeout=10) as s:
            s.sendall(line.encode() + b'\n')
            s.shutdown(socket.SHUT_WR)
            answers = b''.join(iter(lambda: s.recv(4096), b'')).decode().splitlines()
        for sent, answer in zip(line.splitlines(), answers):
            if answer != 'ok' and not answer.startswith('ok '):
                raise CaseFailed(f'the emulator refused `{sent}`: {answer}')
        if len(answers) != len(line.splitlines()):
            raise CaseFailed(f'the emulator answered {len(answers)} of {len(line.splitlines())} commands')
        return answers[-1][3:]

    def command(self, line):
        """Types one line on the device console."""
        self._proc.stdin.write(line.encode() + b'\n')
        self._proc.stdin.flush()

    def expect(self, pattern, timeout=30):
        """Waits for a console line matching `pattern` (a regex); returns the match."""
        found = self._wait([re.compile(pattern)], timeout)
        if found is None:
            raise CaseFailed(f'no console line matched {pattern!r} in {timeout} s\n{self.tail()}')
        return found[1]

    def run_case(self, name, timeout=120):
        """Runs one Unity case; returns what it reported, raises CaseFailed if it failed."""
        start = self._cursor
        self.command(f'zc-test run "{name}"')
        patterns = [VERDICT, re.compile(re.escape(BOOTED)), re.compile(r'^ZCT unknown ')]
        while True:
            found = self._wait(patterns, timeout)
            if found is None:
                self._settle()
                raise CaseFailed(f'case "{name}" gave no result in {timeout} s\n{self.tail()}')
            index, match = found
            if index == 0 and match['name'] != name:
                continue
            break
        lines = self._lines[start:self._cursor]
        self._settle()
        if index == 1:
            raise CaseFailed(f'the device restarted during case "{name}"\n{self.tail()}')
        if index == 2:
            raise CaseFailed(f'the firmware has no case "{name}"')
        if match['verdict'] == 'IGNORE':
            pytest.skip(match['message'] or f'case "{name}" was ignored')
        if match['verdict'] == 'FAIL':
            raise CaseFailed(f'case "{name}": {match["message"]}\n{self.tail()}')
        reports = {m['key']: m['value'] for m in map(REPORT.match, lines) if m}
        return CaseResult(name, reports, lines)

    def reboot(self):
        """Restarts the device; its flash is kept."""
        self.command('reboot')
        self.expect(BOOTED, timeout=60)
        if self.live and WIFI_BLOCK in self.entry['uses']:
            self._expect_network()
        self._settle()

    def output(self):
        with self._cond:
            return '\n'.join(self._lines)

    def tail(self, count=40):
        with self._cond:
            return '\n'.join(['--- device console ---'] + self._lines[-count:])

    def close(self):
        if self._proc is not None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self._proc.kill()
            # The last lines are part of the log, and of the leak check.
            self._reader.join(timeout=5)
        self._work.cleanup()
        self._log_path.parent.mkdir(parents=True, exist_ok=True)
        self._log_path.write_text(self.output() + '\n')
        self._settle()

    def _expect_network(self):
        self.expect(rf"connected to '{EMU_SSID}'", timeout=60)

    def _read(self):
        for raw in self._proc.stdout:
            line = ANSI.sub('', raw.decode(errors='replace')).rstrip('\r\n')
            for var, value in self._secrets:
                if value in line:
                    line = line.replace(value, f'<{var}>')
                    self._leaks.append(var)
            with self._cond:
                self._lines.append(line)
                self._cond.notify_all()
        with self._cond:
            self._eof = True
            self._cond.notify_all()

    def _wait(self, patterns, timeout):
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                while self._cursor < len(self._lines):
                    line = self._lines[self._cursor]
                    self._cursor += 1
                    for index, pattern in enumerate(patterns):
                        match = pattern.search(line)
                        if match:
                            return index, match
                left = deadline - time.monotonic()
                if left <= 0 or self._eof:
                    return None
                self._cond.wait(min(left, 0.5))

    def _settle(self):
        if self._leaks:
            leaked, self._leaks = sorted(set(self._leaks)), []
            raise SecretLeaked(f'the device printed the value of {", ".join(leaked)} on its console')


def secret_lines(value):
    """What to look for on the console, which arrives a line at a time: the
    value, or each line of one that spans several (a key file). A short line of
    a long value is skipped: '}' is not a leak."""
    lines = [line.strip() for line in value.splitlines() if line.strip()]
    return lines if len(lines) == 1 else [line for line in lines if len(line) >= 8]


def wired_part(name, wanted):
    """A board-file entry for one part of a setup: its module and its pins."""
    part, module = part_files(wanted['part'])
    emu = part.get('io', {}).get('emu')
    if not emu:
        pytest.fail(f"part '{name}': {wanted['part']} has no emulator model")
    known = [p['name'] for p in part['io'].get('pins', [])]
    for pin in wanted['pins']:
        if pin not in known:
            pytest.fail(f"part '{name}': {wanted['part']} has no pin {pin} (it has {', '.join(known)})")
    entry = {'module': str(module), 'pins': wanted['pins']}
    if 'addr' in wanted:
        entry['addr'] = wanted['addr']
    return entry


def part_files(part_id):
    """A virtual part's part.json and its module: from an esp-virtual-parts
    checkout (ZC_PARTS_DIR, built with emu/scripts/build.sh), else from the
    published catalog, kept for the run in the output directory."""
    local = os.environ.get('ZC_PARTS_DIR')
    if local:
        meta = Path(local) / 'parts' / part_id / 'part.json'
        if not meta.is_file():
            pytest.fail(f'{meta} is missing: no such part in ZC_PARTS_DIR')
        part = json.loads(meta.read_text())
        module = Path(local) / 'emu/dist' / Path(part.get('io', {}).get('emu', {}).get('module', 'none')).name
        if part.get('io', {}).get('emu') and not module.is_file():
            pytest.fail(f'{module} is missing: build the part modules (emu/scripts/build.sh)')
        return part, module
    base = os.environ.get('ZC_PARTS_URL', PARTS_URL)
    cache = PARTS_CACHE / part_id
    meta = cache / 'part.json'
    if not meta.is_file():
        fetch(f'{base}/parts/{part_id}/part.json', meta)
    part = json.loads(meta.read_text())
    emu = part.get('io', {}).get('emu')
    module = cache / Path(emu['module']).name if emu else cache / 'none'
    if emu and not module.is_file():
        fetch(f"{base}/{emu['module']}", module)
    return part, module


def fetch(url, to):
    to.parent.mkdir(parents=True, exist_ok=True)
    try:
        with urllib.request.urlopen(url, timeout=60) as answer:
            data = answer.read()
    except OSError as e:
        pytest.fail(f'{url} could not be fetched: {e}')
    # A missing object on the CDN is answered with the site's HTML and a 200.
    if data.lstrip()[:1] == b'<':
        pytest.fail(f'{url} is not in the published catalog')
    to.write_bytes(data)
    print(f'fetched {url} sha256 {hashlib.sha256(data).hexdigest()}')


def provision(entry, secrets, work):
    """A copy of the firmware image with the device data written to its fctry partition."""
    idf = os.environ.get('IDF_PATH')
    if not idf:
        pytest.fail('IDF_PATH is not set: writing device data needs its NVS partition generator')
    if not entry['fctry']:
        pytest.fail(f"{entry['id']}: the firmware's partition table has no fctry partition")
    rows = ['key,type,encoding,value']
    for namespace in sorted({r['namespace'] for r in entry['deviceDataRows']}):
        rows.append(f'{namespace},namespace,,')
        for r in entry['deviceDataRows']:
            if r['namespace'] != namespace:
                continue
            value = secrets[entry['deviceData'][f"{namespace}/{r['key']}"]]
            if r['type'] == 'file':
                path = work / f"{namespace}-{r['key']}"
                path.write_text(value)
                value = str(path)
            rows.append(f"{r['key']},{r['type']},{r['encoding']},\"{value.replace(chr(34), chr(34) * 2)}\"")
    csv, part, image = work / 'fctry.csv', work / 'fctry.bin', work / 'image.bin'
    csv.write_text('\n'.join(rows) + '\n')
    gen = Path(idf) / 'components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py'
    done = subprocess.run([sys.executable, str(gen), 'generate', str(csv), str(part), hex(entry['fctry']['size'])],
                          capture_output=True, text=True)
    if done.returncode != 0:
        pytest.fail(f'the device data could not be written:\n{done.stdout}{done.stderr}')
    data = bytearray((ROOT / entry['image']).read_bytes())
    offset = entry['fctry']['offset']
    data.extend(b'\xff' * max(0, offset + entry['fctry']['size'] - len(data)))
    data[offset:offset + entry['fctry']['size']] = part.read_bytes()
    image.write_bytes(data)
    return image


def read_secrets(entry):
    """The environment's values for an entry's device data. A missing one skips
    the test, or fails it where the pipeline is supposed to have it."""
    secrets = {}
    for var in entry['deviceData'].values():
        value = os.environ.get(var, '')
        if not value:
            message = f'{var} is not set'
            if os.environ.get('ZC_TEST_REQUIRE_SECRETS'):
                pytest.fail(message)
            pytest.skip(message)
        secrets[var] = value
    return secrets


def pytest_addoption(parser):
    parser.addoption('--zc-out', default='_generated/block-tests',
                     help='where scripts/block-tests.mjs plan wrote plan.json; logs go beside it')


def pytest_configure(config):
    config.addinivalue_line('markers', 'live: the test reaches a real service')
    config.addinivalue_line('markers', 'zc_setup(name): run with this setup (tests/<name>.yml) only')
    out = ROOT / config.getoption('--zc-out')
    plan = out / 'plan.json'
    if not plan.is_file():
        raise pytest.UsageError(f'{plan} is missing: run scripts/test-block.sh, or node scripts/block-tests.mjs plan')
    config.zc_entries = json.loads(plan.read_text())['entries']
    config.zc_logs = out / 'logs'
    config.zc_leaks = []
    global PARTS_CACHE
    PARTS_CACHE = out / 'parts'


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    # A retry must not turn a leak into a pass: it fails the run whatever the
    # test's last attempt did.
    if call.excinfo is not None and call.excinfo.errisinstance(SecretLeaked):
        item.config.zc_leaks.append(f'{item.nodeid}: {call.excinfo.value}')
    yield


def pytest_terminal_summary(terminalreporter):
    for leak in terminalreporter.config.zc_leaks:
        terminalreporter.write_line(f'SECRET LEAKED {leak}', red=True)


def pytest_sessionfinish(session):
    if session.config.zc_leaks:
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


def _param(entry, *more, id=None):
    # `flaky` is pytest-rerunfailures' marker: one retry where it is installed.
    marks = [pytest.mark.live, pytest.mark.flaky(reruns=1)] if entry['tier'] == 'live' else []
    return pytest.param(entry, *more, id=id or entry['id'], marks=marks)


def pytest_generate_tests(metafunc):
    if 'dut' not in metafunc.fixturenames:
        return
    entries = metafunc.config.zc_entries
    if 'zc_case' in metafunc.fixturenames:
        params = [_param(e, c['name'], id=f"{e['id']}::{c['name']}")
                  for e in entries for c in e['cases'] if 'host' not in c['tags']]
        metafunc.parametrize(('dut', 'zc_case'), params, indirect=['dut'])
        return
    here = Path(metafunc.module.__file__).resolve().parent.relative_to(ROOT).as_posix()
    setup = metafunc.definition.get_closest_marker('zc_setup')
    params = [_param(e) for e in entries if e['dir'] == here and (setup is None or e['setup'] == setup.args[0])]
    metafunc.parametrize('dut', params, indirect=True)


@pytest.fixture
def dut(request):
    entry = request.param
    if not (ROOT / entry['image']).is_file():
        pytest.fail(f"{entry['image']} is missing: its build failed or was not run")
    secrets = read_secrets(entry)
    name = re.sub(r'[^A-Za-z0-9_.-]+', '_', request.node.nodeid.split('::', 1)[-1])
    device = Dut(entry, secrets, request.config.zc_logs / f'{name}.log')
    try:
        device.boot()
        yield device
    finally:
        device.close()
