#!/usr/bin/env bash
#MISE description="Say whether this branch needs a new content filter published, against a base"
#USAGE flag "--base <ref>" default="origin/main" help="The branch the change merges into"
set -euo pipefail

exec python Scripts/control-plane/affected-prebuilts.py filter --base "${usage_base:?}"
