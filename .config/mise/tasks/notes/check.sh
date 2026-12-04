#!/usr/bin/env bash
#MISE description="Check that the branch keeps the version and adds its release notes, against `--base REF` (default origin/main)"
#MISE tags=["check"]
#USAGE flag "--base <ref>" default="origin/main" help="The branch the pull request merges into"
set -euo pipefail

exec python .config/mise/tasks/notes/_default.py --pull-request "${usage_base:?}"
