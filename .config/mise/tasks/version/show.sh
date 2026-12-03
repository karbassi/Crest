#!/usr/bin/env bash
#MISE description="Print the version git gives HEAD; pass `next` for the next commit on main, or `--at REF`"
#MISE raw_args=true
set -euo pipefail

exec python Scripts/crest_version.py "$@"
