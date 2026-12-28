# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""The harness tested on itself: what it must report, and what it must refuse."""

import os

import pytest
import zc_block_tests as zc

VALUE = 'zct-selftest-0123456789'
os.environ.setdefault('ZC_TEST_SELFTEST_VALUE', VALUE)


@pytest.mark.zc_setup('basic')
def test_reports_reach_the_host(dut):
    result = dut.run_case('a report reaches the host')
    assert result.reports == {'answer': '42', 'words': 'one and two'}


@pytest.mark.zc_setup('basic')
def test_a_failing_case_fails(dut):
    with pytest.raises(zc.CaseFailed, match='meant to fail'):
        dut.run_case('a failing case fails')


@pytest.mark.zc_setup('basic')
def test_a_crash_is_a_failure(dut):
    with pytest.raises(zc.CaseFailed, match='restarted'):
        dut.run_case('a crashing case is seen')


@pytest.mark.zc_setup('basic')
def test_an_unknown_case_is_a_failure(dut):
    with pytest.raises(zc.CaseFailed, match='no case'):
        dut.run_case('there is no such case')


@pytest.mark.zc_setup('basic')
def test_flash_survives_a_reboot(dut):
    dut.run_case('a value is saved')
    dut.reboot()
    dut.run_case('the saved value is there')


def test_a_secret_of_several_lines_is_looked_for_line_by_line():
    assert zc.secret_lines('one-line-value\n') == ['one-line-value']
    assert zc.secret_lines('short') == ['short']
    assert zc.secret_lines('{\n  "private_key": "abc",\n}\n') == ['"private_key": "abc",']


@pytest.mark.zc_setup('live')
def test_a_printed_secret_is_caught(dut):
    with pytest.raises(zc.SecretLeaked, match='ZC_TEST_SELFTEST_VALUE'):
        dut.run_case('a case prints its secret')
    assert VALUE not in dut.output()
    assert '<ZC_TEST_SELFTEST_VALUE>' in dut.output()
