# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""Every planned case that needs nothing from the host: boot, run it, read the verdict."""


def test_case(dut, zc_case):
    dut.run_case(zc_case)
