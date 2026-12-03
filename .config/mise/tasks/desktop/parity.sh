#!/usr/bin/env bash
#MISE description="macOS: arrange or record native Crest and the Svelte interface side by side (see CrestDesktop/README.md)"
#USAGE arg "<command>" help="arrange, capture, capture-click or capture-hover"
#USAGE arg "<arguments>" var=#true help="NATIVE_PID SVELTE_PID, then the gesture or pointer positions, a new folder and optionally milliseconds"
set -euo pipefail
[[ $OSTYPE == darwin* ]] || { echo "desktop:parity needs macOS." >&2; exit 1; }

exec swift .config/mise/lib/desktop/desktop-parity.swift "$@"
