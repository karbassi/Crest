#!/usr/bin/env bash
#MISE description="Check the core's analyzers, style and whitespace, and that the generated contracts are current"
#MISE depends=["generate --check"]
# The format checks skip while the core's sources and settings are unchanged.
#MISE sources=["global.json", ".editorconfig", "CrestCore/**/*.cs", "CrestCore/**/*.csproj", "CrestCore/**/*.props", "CrestCore/**/*.targets", "CrestCore/**/.editorconfig", "!@gitignore"]
#MISE dir="{{ config_root }}/CrestCore"
set -euo pipefail

projects=(
  src/CrestCore/CrestCore.csproj
  src/CrestCore.Native/CrestCore.Native.csproj
  tools/CrestCore.Generator/CrestCore.Generator.csproj
  tests/CrestCore.Tests/CrestCore.Tests.csproj
)

dotnet restore tests/CrestCore.Tests/CrestCore.Tests.csproj --nologo
dotnet restore tools/CrestCore.Generator/CrestCore.Generator.csproj --nologo
for project in "${projects[@]}"; do
  for check in analyzers style whitespace; do
    dotnet format "$check" "$project" --verify-no-changes --no-restore --verbosity quiet
  done
done
