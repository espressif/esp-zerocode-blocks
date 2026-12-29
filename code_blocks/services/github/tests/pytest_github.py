# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

"""What the device read is what GitHub is serving: the host asks too, and
compares. The console command is tried against a scripted network."""

import json
import urllib.request

import pytest

live = pytest.mark.zc_setup('test')
mocked = pytest.mark.zc_setup('mocked')

API = 'https://api.github.com'
# OWNER and REPO in test_live.c.
REPO = '/repos/espressif/esp-idf'
# A run makes seven requests, three of them the device's.
REQUESTS_A_RUN = 7
# Two answers a moment apart can come from servers that are not yet in step.
COUNT_SLACK = 10


def served(path):
    # The host's own request failing says nothing about the device: ask again.
    for attempt in range(3):
        try:
            with urllib.request.urlopen(API + path, timeout=30) as answer:
                return json.load(answer)
        except OSError:
            if attempt == 2:
                raise


@pytest.fixture
def allowance():
    """GitHub allows an address 60 requests an hour without a token, shared by
    everything behind it. Over the limit the device waits 15 minutes, so a run
    that cannot finish is skipped. Asking for the allowance costs none of it."""
    left = served('/rate_limit')['resources']['core']['remaining']
    if left < REQUESTS_A_RUN:
        pytest.skip(f'GitHub allows this address {left} more requests this hour')


@live
def test_the_device_reads_the_counts_github_serves(allowance, dut):
    before = served(REPO)
    device = dut.run_case('the counts of a repository are read').reports
    after = served(REPO)
    for ours, theirs in {'stars': 'stargazers_count', 'forks': 'forks_count', 'open_issues': 'open_issues_count'}.items():
        low, high = sorted([before[theirs], after[theirs]])
        assert low - COUNT_SLACK <= int(device[ours]) <= high + COUNT_SLACK, ours
    assert before['pushed_at'] <= device['pushed_at'] <= after['pushed_at']


@live
def test_the_device_reads_the_release_github_serves(allowance, dut):
    def release(answer):
        return {'tag': answer['tag_name'], 'name': answer['name'], 'published_at': answer['published_at'],
                'prerelease': str(int(answer['prerelease']))}
    before = release(served(REPO + '/releases/latest'))
    device = dut.run_case('the latest release is read').reports
    assert device in (before, release(served(REPO + '/releases/latest')))


@live
def test_a_missing_repository_is_refused(allowance, dut):
    dut.run_case('a repository that does not exist is refused')


@mocked
def test_the_console_command_prints_the_counts(dut):
    dut.run_case('the repository is served')
    dut.command('github-test espressif esp-idf')
    dut.expect(r'^github repo: ESP_OK, HTTP 200$', timeout=30)
    printed = {name: dut.expect(rf'^  {name} = "?([^"]*)"?$', timeout=10).group(1)
               for name in ['stars', 'forks', 'open_issues', 'pushed_at']}
    assert printed == {'stars': '19799', 'forks': '8685', 'open_issues': '1988', 'pushed_at': '2026-12-21T17:00:34Z'}
