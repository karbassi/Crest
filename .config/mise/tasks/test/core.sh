#!/usr/bin/env bash
#MISE description="Run the core's contract tests"
#MISE dir="{{ config_root }}/CrestCore"
set -euo pipefail
# MSBuild fetches the content filter with mise's Python, as a native path.
CrestPython="$(python -c 'import sys; print(sys.executable)')"
export CrestPython

exec dotnet test tests/CrestCore.Tests/CrestCore.Tests.csproj --nologo
