#!/usr/bin/env bash
#MISE description="Say whether the locked content filter archives are released (needs gh)"
#MISE raw_args=true
set -euo pipefail

exec python .config/mise/lib/content_filter.py published "$@"
