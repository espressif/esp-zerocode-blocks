#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

# Fetch the esp-emu release pins.env names, checked against the checksum pinned
# beside it, and print the directory that holds the binary. A CI job runs it
# before scripts/test-block.sh; on a laptop it gives the same release, which a
# test with virtual parts needs (a local build without the cosim-parts feature
# has no --cosim-board):
#   PATH="$(scripts/ci-esp-emu.sh):$PATH" scripts/test-block.sh drivers/relay
set -euo pipefail
cd "$(dirname "$0")/.."
. ./pins.env

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) TARGET=x86_64-unknown-linux-gnu; SUM="${ESP_EMU_SHA256_X86_64}" ;;
  Linux-aarch64|Linux-arm64) TARGET=aarch64-unknown-linux-gnu; SUM="${ESP_EMU_SHA256_AARCH64}" ;;
  Darwin-arm64) TARGET=aarch64-apple-darwin; SUM="${ESP_EMU_SHA256_DARWIN_ARM64}" ;;
  *) echo "ERROR: no pinned esp-emu for $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac

DIR="${PWD}/.esp-emu/${ESP_EMU_VERSION}"
if [[ ! -x "${DIR}/esp-emu" ]]; then
  ARCHIVE="esp-emu-${ESP_EMU_VERSION}-${TARGET}.tar.gz"
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/esp-emu.XXXXXX")"
  URL="https://github.com/espressif/esp-emulator/releases/download/v${ESP_EMU_VERSION}/${ARCHIVE}"
  if command -v wget >/dev/null 2>&1; then wget -q -O "${TMP}/${ARCHIVE}" "${URL}"; else curl -fsSL -o "${TMP}/${ARCHIVE}" "${URL}"; fi
  if command -v sha256sum >/dev/null 2>&1; then GOT="$(sha256sum "${TMP}/${ARCHIVE}")"; else GOT="$(shasum -a 256 "${TMP}/${ARCHIVE}")"; fi
  [[ "${GOT%% *}" == "${SUM}" ]] || { echo "ERROR: ${ARCHIVE} is not the pinned archive (sha256 ${GOT%% *})" >&2; exit 1; }
  mkdir -p "${DIR}"
  tar -xzf "${TMP}/${ARCHIVE}" -C "${TMP}"
  BIN="$(find "${TMP}" -type f -name esp-emu | head -1)"
  [[ -n "${BIN}" ]] || { echo "ERROR: ${ARCHIVE} holds no esp-emu binary" >&2; exit 1; }
  install -m 755 "${BIN}" "${DIR}/esp-emu"
fi
echo "${DIR}"
