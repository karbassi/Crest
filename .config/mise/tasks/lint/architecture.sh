#!/usr/bin/env bash
#MISE description="Check the architecture boundaries and the Xcode 27 source guardrails"
#MISE tags=["check"]
set -euo pipefail

exec python Scripts/check-architecture.py
