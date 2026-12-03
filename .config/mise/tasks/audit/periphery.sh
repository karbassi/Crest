#!/usr/bin/env bash
#MISE description="macOS: report unused Swift code with Periphery"
set -euo pipefail
[[ $OSTYPE == darwin* ]] || { echo "audit:periphery needs macOS and Xcode." >&2; exit 1; }

# This file is .config/mise/tasks/audit/periphery.sh.
repository_root="${CREST_PERIPHERY_REPOSITORY_ROOT:-$(cd "$(dirname "$0")/../../../.." && pwd)}"
periphery="${CREST_PERIPHERY:-}"

if [[ -z "$periphery" ]]; then
  periphery="$(command -v periphery || true)"
fi

if [[ -z "$periphery" || ! -x "$periphery" ]]; then
  echo "Periphery is not installed. Install it with:" >&2
  echo "  brew install periphery" >&2
  echo "This audit produces evidence for review; it never authorizes automatic deletion." >&2
  exit 69
fi

project="$repository_root/Crest.xcodeproj"
[[ -d "$project" ]] \
  || { echo "error: Crest.xcodeproj is missing; run mise run bootstrap first." >&2; exit 2; }

echo "Periphery findings are evidence, not deletion instructions."
echo "Confirm references, builds, and tests before removing declarations; dynamic WebKit and AppKit entry points need manual review."
echo "Periphery builds into its own cache under ~/Library/Caches; remove it when the audit is done."

# The Chromium product's callers count as uses only when its scheme is scanned
# too; the Crest scheme alone builds the WebKit app.
schemes=(Crest CrestChromiumUIProduct CrestMobile)
configurations=(Debug Release)

for scheme in "${schemes[@]}"; do
  if [[ "$scheme" == "CrestMobile" ]]; then
    destination="generic/platform=iOS Simulator"
  else
    destination="platform=macOS,arch=arm64"
  fi

  for configuration in "${configurations[@]}"; do
    echo "Auditing $scheme ($configuration)..."
    "$periphery" scan \
      --project "$project" \
      --schemes "$scheme" \
      --format xcode \
      --retain-objc-accessible \
      --retain-codable-properties \
      -- \
      -configuration "$configuration" \
      -destination "$destination"
  done
done

echo "Completed the Crest Periphery evidence matrix."
