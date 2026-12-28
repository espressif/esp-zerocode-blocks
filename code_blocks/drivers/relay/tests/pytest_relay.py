# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""Each output follows its own param and is off after every boot, whichever
level switches it on: `active_low` watches a relay module's contact,
`active_high` an LED on the control pin. Both draw 255 for on."""

OFF, ON, UNCHANGED = b'\x00', b'\xff', b''


def test_the_output_follows_power(dut):
    plug = dut.part('plug')
    assert plug.render() == OFF
    dut.run_case('power is turned on')
    assert plug.render() == ON
    dut.run_case('power is turned off')
    assert plug.render() == OFF


def test_writing_the_same_state_again_moves_nothing(dut):
    plug = dut.part('plug')
    assert plug.render() == OFF
    dut.run_case('power is turned off')
    assert plug.render() == UNCHANGED
    dut.run_case('power is turned on')
    assert plug.render() == ON
    dut.run_case('power is turned on')
    assert plug.render() == UNCHANGED


def test_one_output_does_not_move_the_other(dut):
    plug, lamp = dut.part('plug'), dut.part('lamp')
    assert (plug.render(), lamp.render()) == (OFF, OFF)
    dut.run_case('the lamp is turned on')
    assert (plug.render(), lamp.render()) == (UNCHANGED, ON)
    dut.run_case('power is turned on')
    dut.run_case('power is turned off')
    assert lamp.render() == UNCHANGED


def test_quick_switching_ends_where_it_was_left(dut):
    plug = dut.part('plug')
    assert plug.render() == OFF
    dut.run_case('power is switched ten times and left on')
    assert plug.render() == ON
    dut.run_case('power is switched ten times and left off')
    assert plug.render() == OFF


def test_power_is_off_again_after_a_restart(dut):
    plug, lamp = dut.part('plug'), dut.part('lamp')
    dut.run_case('power is turned on')
    dut.run_case('the lamp is turned on')
    assert (plug.render(), lamp.render()) == (ON, ON)
    dut.reboot()
    assert (plug.render(), lamp.render()) == (OFF, OFF)
    dut.run_case('both outputs are off at boot, as state')
