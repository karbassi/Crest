#!/usr/bin/env bash
#MISE description="Maintainers: build the content filter's scriptlet resources from uBlock Origin and check them against their lock (needs Node)"
#USAGE flag "--update" help="Record a new digest in resources.lock.json"
#USAGE flag "--output <path>" help="Copy the built file here"
set -euo pipefail

# Publishing the release stays a deliberate, direct call:
# python Scripts/control-plane/ublock-resources/ublock_resources.py publish
exec python Scripts/control-plane/ublock-resources/ublock_resources.py build "$@"
