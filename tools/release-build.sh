#!/usr/bin/env bash
# Build TeleJibo from a checkout to dist/TeleJibo.zip: the unit tests, the Telegram helper from
# its pinned sources, the helper's host tests, the package. The release workflow runs this file.
#
#   tools/release-build.sh [--jobs N] [--api-file <private api.json>]
#
# --jobs is the number of parallel compile jobs (default 8). Without --api-file the ZIP carries
# no Telegram app key (see docs/BUILD.md).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
jobs=8
api=()
while [ $# -gt 0 ]; do
    case "$1" in
        --jobs) jobs="${2:?--jobs needs a number}"; shift 2 ;;
        --api-file) api=(--api-file "${2:?--api-file needs a path}"); shift 2 ;;
        *) echo "usage: tools/release-build.sh [--jobs N] [--api-file <private api.json>]" >&2; exit 64 ;;
    esac
done

cd "$root"
node --test tests/*.test.mjs

cd "$root/helper"
python3 tools/setup.py
python3 fetch.py
python3 build-tdlib.py --jobs "$jobs"
python3 fetch-media.py
python3 build-media.py --jobs "$jobs"
python3 verify-media-sources.py
python3 relink-tdlib.py --optimize-generated --jobs "$jobs"
python3 stage.py
python3 tools/test-account.py
python3 tools/test-media.py

cd "$root"
python3 tools/package.py ${api[@]+"${api[@]}"}
sha256sum helper/data/payload/bin/* dist/TeleJibo.zip
