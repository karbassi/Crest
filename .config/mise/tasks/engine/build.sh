#!/usr/bin/env bash
#MISE description="Compile the configured engine; pass `--jobs N` and the rest of build-chromium-baseline.py's options"
#MISE raw_args=true
# Every worktree shares the one Chromium workspace.
#MISE lock="crest-chromium-workspace"
set -euo pipefail

exec python .config/mise/lib/engine-workspace.py build "$@"
