#!/usr/bin/env bash
#MISE description="Print the workspace's Chromium source directory for this machine's engine; pass `--host HOST`"
#MISE raw_args=true
set -euo pipefail

# The engine steps work in the Chromium workspace ($CREST_CHROMIUM_WORKSPACE,
# else ~/Dev/CrestChromium) and pass every other argument to the step's
# script. Publishing an engine stays a maintainer's explicit script run, from
# .config/mise/publish, where mise looks for no tasks.
exec python .config/mise/lib/engine-workspace.py source "$@"
