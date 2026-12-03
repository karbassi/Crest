#!/usr/bin/env bash
#MISE description="Print the content filter key"
set -euo pipefail

exec python Scripts/control-plane/content_filter.py key
