#!/usr/bin/env bash
#MISE description="Run the Python script tests"
set -euo pipefail

export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false
export GIT_CONFIG_KEY_1=tag.gpgsign GIT_CONFIG_VALUE_1=false
exec python -m unittest discover -s .config/mise/tests
