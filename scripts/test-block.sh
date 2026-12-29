#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

# Run block tests: generate each test firmware, build what changed, run the
# cases in esp-emu. What a block's tests/ folder holds is in tests/emu/README.md.
#
#   scripts/test-block.sh                         every block that has tests
#   scripts/test-block.sh services/discord        one block (or several)
#   scripts/test-block.sh --changed-since origin/main   what a change reaches
#   scripts/test-block.sh --chip esp32c6 ...      one chip of those a test lists
#   scripts/test-block.sh --lane 2/3 ...          the second third of those (parallel CI jobs)
#   scripts/test-block.sh ... -- -k reboot        anything after -- goes to pytest
#
# Needs IDF_PATH, esp-emu on PATH (or ZC_ESP_EMU), and pytest in IDF's Python.
# An unchanged firmware is not rebuilt, so a rerun goes straight to the cases.
# A live test reads its credentials from the environment variables its manifest
# names and is skipped without them; ZC_TEST_REQUIRE_SECRETS=1 fails it instead.
set -u
set -o pipefail
cd "$(dirname "$0")/.."

PLAN_ARGS=()
PYTEST_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --) shift; PYTEST_ARGS=("$@"); break ;;
    --changed-since|--chip|--lane) PLAN_ARGS+=("$1" "$2"); shift 2 ;;
    -*) echo "usage: $0 [--changed-since <ref>] [--chip <chip>] [--lane <i>/<n>] [block ...] [-- pytest args]" >&2; exit 2 ;;
    *) PLAN_ARGS+=("$1"); shift ;;
  esac
done

[[ -n "${IDF_PATH:-}" && -f "${IDF_PATH}/export.sh" ]] || { echo "ERROR: IDF_PATH must point at an ESP-IDF checkout" >&2; exit 2; }
source "${IDF_PATH}/export.sh" >/dev/null 2>&1 || { echo "ERROR: failed to source ${IDF_PATH}/export.sh" >&2; exit 2; }

OUT=_generated/block-tests
mkdir -p "${OUT}/logs"
npm run --silent build || exit 1
node scripts/block-tests.mjs plan ${PLAN_ARGS[@]+"${PLAN_ARGS[@]}"} || exit 1
[[ -s "${OUT}/paths.txt" ]] || { echo "Nothing to run."; exit 0; }

BUILD_RC=0
while IFS=$'\t' read -r TREE CHIP HASH; do
  LOG="${OUT}/logs/build-$(basename "${TREE}").log"
  echo "Building ${TREE}"
  START=$(date +%s)
  (
    cd "${TREE}" || exit 1
    # No sdkconfig is a tree never configured, or one whose configure failed
    # and left a build directory idf.py will neither use nor clean.
    if [[ ! -f sdkconfig ]]; then
      rm -rf build
      idf.py --preview set-target "${CHIP}" || exit 1
    fi
    # A build that fails must not leave the last one's image to be tested.
    rm -f build/merged_flash.bin
    idf.py build || exit 1
    idf.py merge-bin -o merged_flash.bin || exit 1
    echo "${HASH}" > build/.zc-built
  ) > "${LOG}" 2>&1
  if [[ $? -eq 0 ]]; then
    echo "  ✓ built ($(( $(date +%s) - START ))s)"
  else
    echo "  ✗ build FAILED ($(( $(date +%s) - START ))s)  log=${LOG}"
    tail -n 40 "${LOG}" | sed 's/^/    /'
    BUILD_RC=1
  fi
done < "${OUT}/builds.tsv"

# A failed build is not a reason to skip the rest: its tests fail on the
# missing image, by name, and every other test still runs.
PATHS=()
while IFS= read -r P; do PATHS+=("${P}"); done < "${OUT}/paths.txt"
PYTHONPATH="tests/emu${PYTHONPATH:+:${PYTHONPATH}}" python -m pytest -c tests/emu/pytest.ini --rootdir . -p zc_block_tests \
  --junitxml="${OUT}/junit.xml" tests/emu/test_cases.py "${PATHS[@]}" ${PYTEST_ARGS[@]+"${PYTEST_ARGS[@]}"}
RC=$?
[[ ${RC} -eq 0 && ${BUILD_RC} -ne 0 ]] && RC=1
exit ${RC}
