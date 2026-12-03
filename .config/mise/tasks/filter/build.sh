#!/usr/bin/env bash
#MISE description="Build a family's content filter archive and manifest from source (needs Rust)"
#USAGE flag "--family <family>" help="The family to build (default: this machine's)" {
#USAGE   choices "apple" "linux" "windows"
#USAGE }
#USAGE flag "--output <path>" help="Where the archive goes (default: the crate's target/artifact)"
set -euo pipefail

exec python Scripts/control-plane/content_filter.py build "$@"
