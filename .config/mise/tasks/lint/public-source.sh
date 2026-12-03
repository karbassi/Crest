#!/usr/bin/env bash
#MISE description="Reject private assistant state, machine state and signing material in the Git index"
#MISE tags=["check"]
set -euo pipefail

exec python Scripts/check-public-source.py
