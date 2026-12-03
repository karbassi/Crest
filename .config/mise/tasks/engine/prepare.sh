#!/usr/bin/env bash
#MISE description="Prepare the pinned Chromium source in the workspace, or verify it when it exists"
#MISE raw_args=true
# Every worktree shares the one Chromium workspace.
#MISE lock="crest-chromium-workspace"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py prepare "$@"
