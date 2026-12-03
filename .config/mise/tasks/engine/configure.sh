#!/usr/bin/env bash
#MISE description="Configure the prepared source (development unless `--configuration performance`)"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py configure "$@"
