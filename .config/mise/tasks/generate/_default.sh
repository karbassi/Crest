#!/usr/bin/env bash
#MISE description="Regenerate the contract codecs and models from CrestCore.Contracts"
# What the generator reads: the contract records, the generator itself, the
# string catalog, every Swift source (it scans them for string keys) and the
# hand-written headers. mise skips the task while none of them changed since
# its last run and every output is there.
#MISE sources=[
#MISE   "global.json",
#MISE   "CrestCore/Directory.Build.*",
#MISE   "CrestCore/src/CrestCore/**",
#MISE   "CrestCore/tools/CrestCore.Generator/**",
#MISE   "CrestShared/Resources/Localizable.xcstrings",
#MISE   "**/*.swift",
#MISE   "CrestContracts/include/*.h",
#MISE   "!@gitignore",
#MISE   "!**/node_modules/**",
#MISE ]
#MISE outputs=[
#MISE   "CrestCore/src/CrestCore.Native/Generated/ContractCodec.g.cs",
#MISE   "CrestShared/Infrastructure/Core/Generated/CoreContracts.generated.swift",
#MISE   "CrestShared/Infrastructure/Core/Generated/CoreCodec.generated.swift",
#MISE   "CrestContracts/include/crest_contracts.h",
#MISE   "CrestDesktop/ui/packages/contracts/src/contracts.generated.ts",
#MISE ]
#USAGE flag "--check" help="Fail when a generated file is stale instead of writing it"
set -euo pipefail

# MSBuild reads environment names as properties; an Xcode build phase's
# TARGETNAME would rename the generator's assembly.
exec env -u TARGETNAME dotnet run --project CrestCore/tools/CrestCore.Generator --nologo -- --root . ${usage_check:+--check}
