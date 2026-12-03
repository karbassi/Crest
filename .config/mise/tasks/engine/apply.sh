#!/usr/bin/env bash
#MISE description="Check Crest's host patches and overlay against the prepared source; pass `--apply` to install them"
set -euo pipefail

exec python Scripts/control-plane/engine-workspace.py apply "$@"
