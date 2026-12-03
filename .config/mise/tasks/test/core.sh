#!/usr/bin/env bash
#MISE description="Run the core's contract tests"
set -euo pipefail

cd CrestCore
exec dotnet test tests/CrestCore.Tests/CrestCore.Tests.csproj --nologo
