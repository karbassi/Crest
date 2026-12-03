#!/usr/bin/env bash
#MISE description="Compile the configured engine; pass `--jobs N` and the rest of build-chromium-baseline.py's options"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py build "$@"
