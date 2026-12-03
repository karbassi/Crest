#!/usr/bin/env bash
#MISE description="Prepare the pinned Chromium source in the workspace, or verify it when it exists"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py prepare "$@"
