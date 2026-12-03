#!/usr/bin/env bash
#MISE description="Capture DOM and pixel snapshots of the desktop interface on the real core in headless Chrome, or compare two captures"
#USAGE arg "<command>" help="capture OUTPUT_DIR [--no-build] [--browser PATH] [--only SCENE ...], or compare DIR_A DIR_B"
#USAGE arg "<arguments>" var=#true help="The output folder and options for capture, or the two folders for compare"
set -euo pipefail

exec node .config/mise/lib/desktop/desktop-snapshots.mjs "$@"
