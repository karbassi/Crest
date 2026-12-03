#!/usr/bin/env bash
#MISE description="Open a new release line (maintainers), for example `mise run version:set --release 1.2.0`"
#USAGE flag "--release <version>" required=#true help="The new release line's anchor version, X.Y.Z"
set -euo pipefail

exec python .config/mise/lib/crest_version.py set --release "${usage_release:?}"
