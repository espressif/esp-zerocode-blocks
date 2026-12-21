#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

# Put esp-board-manager (its board packs and the bmgr action) at BMGR_PATH, on
# the commit pins.env names — for a board product's build on a worker image
# built before the image carried it.
#
#   BMGR_PATH=$CI_PROJECT_DIR/.bmgr scripts/ci-bmgr.sh
#
# Idempotent: a checkout that already has its board packs is left alone, so on a
# current worker image (Dockerfile.ci clones it) this is a no-op. Called just
# before a board product is built, so a job that builds none never fetches it.
set -euo pipefail
: "${BMGR_PATH:?BMGR_PATH must name the directory to check esp-board-manager out into}"
if [ -d "$BMGR_PATH/esp_boards" ]; then
  echo "esp-board-manager: board packs at $BMGR_PATH"
  exit 0
fi
if [ -z "${BMGR_REF:-}" ]; then
  # shellcheck disable=SC1091
  . "$(dirname "$0")/../pins.env"
fi
: "${BMGR_REF:?BMGR_REF is not set and pins.env does not name it}"
rm -rf "$BMGR_PATH"
git clone -q https://github.com/espressif/esp-board-manager.git "$BMGR_PATH"
git -C "$BMGR_PATH" checkout -q "$BMGR_REF"
echo "esp-board-manager: $BMGR_REF → $BMGR_PATH"
