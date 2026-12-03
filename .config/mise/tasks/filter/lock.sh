#!/usr/bin/env bash
#MISE description="Write the content filter sources' key to its lock; `--check` fails when the lock names another key"
#USAGE flag "--check" help="Fail when the lock names another key instead of rewriting it"
set -euo pipefail

exec python Scripts/control-plane/content_filter.py lock ${usage_check:+--check}
