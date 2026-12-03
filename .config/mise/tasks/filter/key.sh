#!/usr/bin/env bash
#MISE description="Print the content filter key"
set -euo pipefail

exec python .config/mise/lib/content_filter.py key
