#!/usr/bin/env bash
#MISE description="Regenerate the contract codecs and models from CrestCore.Contracts"
#USAGE flag "--check" help="Fail when a generated file is stale instead of writing it"
set -euo pipefail

exec dotnet run --project CrestCore/tools/CrestCore.Generator --nologo -- --root . ${usage_check:+--check}
