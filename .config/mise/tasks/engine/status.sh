#!/usr/bin/env bash
#MISE description="Check that a host's engine for this checkout is published (needs gh)"
#USAGE flag "--host <host>" default="mac-arm64" help="The engine's host" {
#USAGE   choices "mac-arm64" "win-x64"
#USAGE }
set -euo pipefail

exec python Scripts/control-plane/chromium_artifact.py --require --host "${usage_host:?}"
