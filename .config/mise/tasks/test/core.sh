#!/usr/bin/env bash
#MISE description="Run the core's contract tests"
#MISE dir="{{ config_root }}/CrestCore"
set -euo pipefail
# ADR 0001: MSBuild runs the content filter fetch with mise's Python
CrestPython="$(python -c 'import sys; print(sys.executable)')"
export CrestPython

exec dotnet test tests/CrestCore.Tests/CrestCore.Tests.csproj --nologo
