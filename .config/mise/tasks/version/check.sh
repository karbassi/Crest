#!/usr/bin/env bash
#MISE description="Check Config/Version.xcconfig, its metadata and the release notes; on macOS also Xcode's build settings, unless `--static`"
#USAGE flag "--static" help="Skip Xcode's build settings"
set -euo pipefail

exec python .config/mise/lib/crest_version.py check "$@"
