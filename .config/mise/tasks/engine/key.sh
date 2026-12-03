#!/usr/bin/env bash
#MISE description="Print a host's engine key"
#USAGE flag "--host <host>" default="mac-arm64" help="The engine's host" {
#USAGE   choices "mac-arm64" "win-x64"
#USAGE }
set -euo pipefail

exec python Scripts/control-plane/chromium_engine.py key --host "${usage_host:?}"
