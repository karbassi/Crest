#!/usr/bin/env bash
#MISE description="macOS: build the iOS core experiment"
#USAGE arg "<app>" help="The absolute path of a new iOS Simulator CrestNativeCore.app to build"
set -euo pipefail
[[ $OSTYPE == darwin* ]] || { echo "build:ios-experiment needs macOS and Xcode." >&2; exit 1; }

repo_root="$(cd "$(dirname "$0")/../../../.." && pwd)"
if [[ $# -ne 1 || "$1" != /* || "$1" != *.app || -e "$1" ]]; then
    echo "Usage: mise run build:ios-experiment /absolute/new/path/CrestNativeCore.app" >&2
    exit 2
fi
output_app="$1"
build_root="$(mktemp -d "${TMPDIR:-/tmp}/crest-control-plane-ios.XXXXXX")"
cleanup() { if [[ -d "$build_root" ]]; then /usr/bin/trash "$build_root"; fi; }
trap cleanup EXIT INT TERM HUP

cd "$repo_root/CrestCore"
# MSBuild fetches the content filter with mise's Python.
CrestPython="$(python -c 'import sys; print(sys.executable)')"
export CrestPython
dotnet test tests/CrestCore.Tests --nologo
dotnet publish src/CrestCore.Native -c Release -r iossimulator-arm64 \
    -p:PublishAotUsingRuntimePack=true -o "$build_root/core" --nologo
cd "$repo_root"
python3 .config/mise/tasks/package/apple-core.py \
    --library "$build_root/core/CrestCore.Native.dylib" \
    --output "$build_root/frameworks/CrestCoreABI.framework" --platform iphonesimulator
xcodebuild -project Crest.xcodeproj -scheme CrestMobileNativeCore -configuration Debug \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath "$build_root/DerivedData" \
    CREST_CORE_FRAMEWORK_DIR="$build_root/frameworks" CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES build
mkdir -p "$(dirname "$output_app")"
ditto "$build_root/DerivedData/Build/Products/Debug-iphonesimulator/CrestNativeCore.app" "$output_app"
codesign --verify --deep --strict "$output_app"
echo "Built iOS Simulator app $output_app"
