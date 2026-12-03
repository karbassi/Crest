#!/usr/bin/env bash
#MISE description="List the hosts whose engine this branch needs published, against a base"
#USAGE flag "--base <ref>" default="origin/main" help="The branch the change merges into"
#USAGE flag "--host <host>" help="One host (default: every host)" {
#USAGE   choices "mac-arm64" "win-x64"
#USAGE }
set -euo pipefail

exec python Scripts/control-plane/affected-prebuilts.py engine --base "${usage_base:?}" ${usage_host:+--host "$usage_host"}
