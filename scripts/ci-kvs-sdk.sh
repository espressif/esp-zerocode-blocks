#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

# Put the KVS WebRTC SDK (esp-port-for-amazon-kvs-sdk) at KVS_SDK_PATH, on the
# commit pins.env names, with its submodules populated and its webrtc-c patches
# applied.
#
#   KVS_SDK_PATH=/opt/esp/esp-port-for-amazon-kvs-sdk scripts/ci-kvs-sdk.sh
#
# The vision framework and the camera blocks name SDK components as
# ${KVS_SDK_PATH}/components/... in idf_component.yml. The component manager
# expands that while resolving dependencies inside project(), so the variable
# has to be in the ENVIRONMENT before idf.py runs — nothing in the firmware tree
# can supply it late. Unset, configure stops at
#   Environment variable "KVS_SDK_PATH" is not set
#
# Idempotent: a checkout already on the pin is left alone. Dockerfile.ci runs
# this at image build, so on a current worker image it is a no-op; on an image
# built before the pin existed it clones (~300 MB, shallow) instead of failing.
#
# KVS_SDK_REF comes from the environment (the image job passes it as a build
# arg) or pins.env.
#
#   scripts/ci-kvs-sdk.sh --for-chip <chip>
#
# does it only when a framework that consumes the SDK (its component manifest
# names ${KVS_SDK_PATH}) claims that chip, and only with KVS_SDK_PATH set — so a
# build lane for any other chip never reaches GitHub.
set -euo pipefail
if [ "${1:-}" = --for-chip ]; then
  chip="${2:?--for-chip needs a chip}"
  [ -n "${KVS_SDK_PATH:-}" ] || exit 0
  cd "$(dirname "$0")/.."
  for m in code_blocks/frameworks/*/components/*/idf_component.yml; do
    grep -q 'KVS_SDK_PATH' "$m" || continue
    case " $(sed -n 's/^chips: *\[\(.*\)\]/\1/p' "$(dirname "$m")/../../block.yml" | tr ',' ' ') " in
      *" $chip "*) exec "$0" ;;
    esac
  done
  echo "kvs-sdk: no framework on $chip consumes it — skipped"
  exit 0
fi
: "${KVS_SDK_PATH:?KVS_SDK_PATH must name the directory to check the SDK out into}"
if [ -z "${KVS_SDK_REF:-}" ]; then
  # shellcheck disable=SC1091
  . "$(dirname "$0")/../pins.env"
fi
: "${KVS_SDK_REF:?KVS_SDK_REF is not set and pins.env does not name it}"
URL=https://github.com/espressif/esp-port-for-amazon-kvs-sdk.git

if [ "$(git -C "$KVS_SDK_PATH" rev-parse HEAD 2>/dev/null || true)" = "$KVS_SDK_REF" ]; then
  echo "kvs-sdk: already on $KVS_SDK_REF"
  fresh=0
else
  fresh=1
  echo "kvs-sdk: $KVS_SDK_REF → $KVS_SDK_PATH"
  mkdir -p "$KVS_SDK_PATH"
  [ -d "$KVS_SDK_PATH/.git" ] || { git -C "$KVS_SDK_PATH" init -q && git -C "$KVS_SDK_PATH" remote add origin "$URL"; }
  # A commit cannot be `git clone --branch`; fetch it by sha (GitHub serves
  # reachable commits) and check out detached — the ci-pin-idf.sh shape.
  git -C "$KVS_SDK_PATH" fetch -q --depth 1 origin "$KVS_SDK_REF"
  git -C "$KVS_SDK_PATH" checkout -q FETCH_HEAD
fi

# Shallow submodules are what keep this small (~300 MB instead of 1.5 GB): the
# upstream webrtc-c submodule alone carries 890 MB of history. They must end up
# POPULATED — kvs_webrtc and app_webrtc compile sources straight out of them.
# Only on a fresh checkout: an update resets webrtc-c to its recorded commit,
# which would throw away the patches applied below on every rerun.
if [ "$fresh" = 1 ] || [ ! -e "$KVS_SDK_PATH/amazon-kinesis-video-streams-webrtc-sdk-c/.git" ]; then
  git -C "$KVS_SDK_PATH" submodule update -q --init --depth 1 --recursive --jobs 4
fi

# kvs_webrtc applies these with `git am` at configure time anyway; doing it here
# means N builds sharing one checkout never race to rewrite the same submodule.
# The script is idempotent and finds the repo from its working directory.
(cd "$KVS_SDK_PATH" && patches/apply_patches.sh)
echo "kvs-sdk: ready ($(git -C "$KVS_SDK_PATH" rev-parse --short HEAD))"
