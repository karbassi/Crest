#!/usr/bin/env bash
#MISE description="Check the declared third-party dependencies and their licenses"
set -euo pipefail

exec python Scripts/audit-licenses.py
