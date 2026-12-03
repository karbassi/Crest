#!/usr/bin/env bash
#MISE description="macOS: script tests, bootstrap, then the macOS and iOS test suites"
#MISE depends=["test:scripts", "bootstrap"]
# One run at a time across worktrees: the suites share the Simulator.
#MISE lock="crest-xcode-tests"
set -euo pipefail
[[ $OSTYPE == darwin* ]] || { echo "validate needs macOS and Xcode." >&2; exit 1; }

# One Derived Data for both suites: CREST_DERIVED_DATA_PATH's, kept, or a
# temporary one removed on success, failure or interruption.
if [[ -n ${CREST_DERIVED_DATA_PATH:-} ]]; then
  derived_data=$CREST_DERIVED_DATA_PATH
  mkdir -p "$derived_data"
else
  derived_data=$(mktemp -d /private/tmp/crest-validation.XXXXXX)
  trap 'rm -rf "$derived_data"' EXIT
  trap 'exit 130' INT TERM HUP
fi
ios_destination=${CREST_IOS_DESTINATION:-platform=iOS Simulator,name=iPhone 17 Pro,OS=latest}

xcodebuild -project Crest.xcodeproj -scheme Crest -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath "$derived_data" test
xcodebuild -project Crest.xcodeproj -scheme CrestMobile -destination "$ios_destination" \
  -only-testing:CrestMobileTests -derivedDataPath "$derived_data" test
