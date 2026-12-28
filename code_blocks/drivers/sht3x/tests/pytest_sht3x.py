# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""The driver publishes what the sensor on its bus measures: across the
sensor's whole range, when it changes, and again after it was away. Every
setup runs these, so the sensor's second address gets them too."""

import pytest


def published(dut):
    reports = dut.run_case('a fresh reading is reported').reports
    return int(reports['temp_x100']) / 100, int(reports['rh_x100']) / 100


def measured(dut):
    state = dut.part('sensor').state()
    return float(state['temperature']), float(state['humidity'])


def close(ours, theirs):
    # The sensor sends 16-bit words; the driver publishes hundredths.
    return abs(ours[0] - theirs[0]) <= 0.02 and abs(ours[1] - theirs[1]) <= 0.02


def test_the_driver_publishes_what_the_sensor_measures(dut):
    room = measured(dut)
    assert close(published(dut), room), room

    sensor = dut.part('sensor')
    sensor.input('warmer', 3)
    sensor.input('wetter')
    warmer = measured(dut)
    assert warmer[0] > room[0] and warmer[1] > room[1]
    assert close(published(dut), warmer), warmer

    sensor.input('cooler', 5)
    sensor.input('drier', 2)
    cooler = measured(dut)
    assert cooler[0] < room[0] and cooler[1] < room[1]
    assert close(published(dut), cooler), cooler


def test_a_temperature_below_zero_is_published_negative(dut):
    dut.part('sensor').input('cooler', 30)
    frost = measured(dut)
    assert frost[0] == pytest.approx(-7.5)
    assert close(published(dut), frost), frost


# The SHT3x measures -45..130 C and 0..100 %RH: the ends of its 16-bit words.
@pytest.mark.parametrize('kinds, end', [
    (('cooler', 'drier'), (-45.0, 0.0)),
    (('warmer', 'wetter'), (130.0, 100.0)),
], ids=['coldest and driest', 'hottest and wettest'])
def test_the_ends_of_the_sensor_range_are_published(dut, kinds, end):
    dut.part('sensor').input(kinds[0], 120)
    dut.part('sensor').input(kinds[1], 25)
    assert measured(dut) == end
    assert published(dut) == end


def test_a_sensor_that_goes_away_stops_the_readings_and_one_that_returns_resumes_them(dut):
    sensor = dut.part('sensor')
    sensor.input('warmer', 4)
    assert close(published(dut), measured(dut))

    sensor.unplug()
    dut.run_case('no reading arrives and the last one is kept')
    assert 'SHT3x read failed' in dut.output()

    sensor.plug()
    back = measured(dut)
    assert back[0] == pytest.approx(22.5)
    assert close(published(dut), back), back


def test_a_sensor_absent_at_boot_publishes_nothing_until_it_is_plugged_in(dut):
    sensor = dut.part('sensor')
    sensor.unplug()
    dut.reboot()
    since_boot = len(dut.output())
    dut.run_case('no reading has been published since boot')
    assert 'SHT3x read failed' in dut.output()[since_boot:]

    sensor.plug()
    assert close(published(dut), measured(dut))
