#!/usr/bin/env bash
#MISE description="Run the core's contract tests"
#MISE dir="{{ config_root }}/CrestCore"
set -euo pipefail

exec dotnet test tests/CrestCore.Tests/CrestCore.Tests.csproj --nologo
