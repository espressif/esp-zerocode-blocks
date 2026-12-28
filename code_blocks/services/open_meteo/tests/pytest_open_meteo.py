# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""What the device read is what Open-Meteo is serving: the host asks too, and
compares. The console command is also tried against a scripted network."""

import json
import urllib.request

import pytest

live = pytest.mark.zc_setup('test')
mocked = pytest.mark.zc_setup('mocked')

URL = ('https://api.open-meteo.com/v1/forecast?latitude={}&longitude={}&current=temperature_2m,'
       'relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m')
FIELDS = {
    'temperature_c': 'temperature_2m',
    'humidity': 'relative_humidity_2m',
    'feels_like_c': 'apparent_temperature',
    'is_day': 'is_day',
    'precipitation_mm': 'precipitation',
    'weather_code': 'weather_code',
    'wind_kmh': 'wind_speed_10m',
}
BERLIN = (52.52, 13.41)
# AROUND_THE_GLOBE in test_current.c, in its order.
AROUND_THE_GLOBE = [(-33.87, 151.21), (-34.61, -58.38), (40.71, -74.01), (62.03, 129.73),
                    (-90, 0), (90, 0), (0, -180), (0, 180)]


def served(place):
    # The host's own request failing says nothing about the device: ask again.
    for attempt in range(3):
        try:
            with urllib.request.urlopen(URL.format(*place), timeout=30) as answer:
                return json.load(answer)['current']
        except OSError:
            if attempt == 2:
                raise


def same_reading(device, suffix, before, after):
    """Open-Meteo moves to a new reading every 15 minutes: the device's is the
    one served just before it asked, or just after."""
    time = device['time' + suffix]
    read = {theirs: float(device[ours + suffix]) for ours, theirs in FIELDS.items()}
    served_then = [{theirs: float(s[theirs]) for theirs in FIELDS.values()} for s in (before, after) if s['time'] == time]
    assert served_then, f"the device read {time}; the service served {before['time']} then {after['time']}"
    assert read in served_then, f'at {time}{suffix}'


@live
def test_the_device_reads_what_the_service_serves(dut):
    before = served(BERLIN)
    device = dut.run_case('the current weather is read').reports
    same_reading(device, '', before, served(BERLIN))


@live
def test_every_corner_of_the_globe_reads_as_served(dut):
    before = [served(place) for place in AROUND_THE_GLOBE]
    # The service's rate limit spaces the calls 8.64 s apart.
    device = dut.run_case('the weather is read around the globe', timeout=300).reports
    for i, place in enumerate(AROUND_THE_GLOBE):
        same_reading(device, f'_{i}', before[i], served(place))


@live
def test_the_console_command_prints_the_reading(dut):
    before = served(BERLIN)
    dut.command('open-meteo-test {} {}'.format(*BERLIN))
    dut.expect(r'^open_meteo current: ESP_OK, HTTP 200$', timeout=60)
    printed = {name: dut.expect(rf'^  {name} = "?([^"]*)"?$', timeout=10).group(1) for name in [*FIELDS, 'time']}
    same_reading(printed, '', before, served(BERLIN))


@mocked
@pytest.mark.parametrize('case, printed', [
    ('the server is silent', 'ESP_ERR_TIMEOUT, HTTP 0'),
    ('the server is overloaded', 'ESP_FAIL, HTTP 503'),
], ids=['no answer', 'a 503'])
def test_the_console_command_tries_once_and_prints_the_failure(dut, case, printed):
    dut.run_case(case)
    dut.command('open-meteo-test {} {}'.format(*BERLIN))
    dut.expect(rf'^open_meteo current: {printed}$', timeout=30)
    assert dut.run_case('the requests made are counted after a wait').reports['requests'] == '1'
