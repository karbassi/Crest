#!/usr/bin/env bash
#MISE description="Check Crest's host patches and overlay against the prepared source; pass `--apply` to install them"
#MISE raw_args=true
# Every worktree shares the one Chromium workspace.
#MISE lock="crest-chromium-workspace"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py apply "$@"
