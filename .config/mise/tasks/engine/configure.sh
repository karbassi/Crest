#!/usr/bin/env bash
#MISE description="Configure the prepared source (development unless `--configuration performance`)"
#MISE raw_args=true
# Every worktree shares the one Chromium workspace.
#MISE lock="crest-chromium-workspace"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py configure "$@"
