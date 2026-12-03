#!/bin/sh

set -eu

if [ "${CI_XCODE_CLOUD:-FALSE}" != "TRUE" ]; then
    echo "Crest Xcode Cloud guard skipped outside Xcode Cloud."
    exit 0
fi

fail() {
    echo "error: $1" >&2
    exit 64
}

case "${CI_START_CONDITION:-}" in
    manual|manual_rebuild)
        ;;
    *)
        fail "Crest release archives must be started manually; received '${CI_START_CONDITION:-unset}'."
        ;;
esac

[ "${CI_XCODEBUILD_ACTION:-}" = "archive" ] \
    || fail "The manual Crest workflow only permits archive actions."

case "${CI_PRODUCT_PLATFORM:-}" in
    iOS)
        expected_scheme="CrestMobile"
        ;;
    macOS)
        expected_scheme="Crest"
        ;;
    *)
        fail "Unsupported Xcode Cloud platform '${CI_PRODUCT_PLATFORM:-unset}'."
        ;;
esac

[ "${CI_XCODE_SCHEME:-}" = "$expected_scheme" ] \
    || fail "${CI_PRODUCT_PLATFORM} archives must use the ${expected_scheme} scheme."

repository_path="${CI_PRIMARY_REPOSITORY_PATH:-}"
[ -n "$repository_path" ] \
    || fail "CI_PRIMARY_REPOSITORY_PATH is unavailable."
project="$repository_path/project.yml"
[ -f "$project" ] || fail "project.yml is missing from the primary repository."

# The project's own Xcode pin is the oldest Xcode that builds it.
required_xcode="$(sed -n 's/^  xcodeVersion: "\([0-9][0-9.]*\)"$/\1/p' "$project")"
required_major="${required_xcode%%.*}"
case "$required_major" in
    ''|*[!0-9]*)
        fail "project.yml names no Xcode version."
        ;;
esac

xcode_version="$(xcodebuild -version | awk 'NR == 1 { print $2 }')"
xcode_build="$(xcodebuild -version | awk 'NR == 2 { print $3 }')"
xcode_major="${xcode_version%%.*}"
case "$xcode_major" in
    ''|*[!0-9]*)
        fail "Unable to determine the Xcode major version from '$xcode_version'."
        ;;
esac
[ "$xcode_major" -ge "$required_major" ] \
    || fail "Crest requires Xcode $required_major or newer; Xcode Cloud selected $xcode_version."
case "$xcode_build" in
    27A266a)
        # Apple accepts Xcode 27 RC for App Store and TestFlight submissions.
        # Release-capable builds can retain a trailing letter.
        # https://developer.apple.com/help/app-store-connect/release-notes/
        ;;
    *[abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ])
        fail "Crest Cloud archives require a release Xcode or an explicitly supported submission build; build $xcode_build is an unverified beta or prerelease image."
        ;;
esac

repository_url="$(git -C "$repository_path" remote get-url origin 2>/dev/null || true)"
case "$repository_url" in
    http://github.com/crest-browser/Crest.git|https://github.com/crest-browser/Crest.git|git@github.com:crest-browser/Crest.git|http://*@github.com/crest-browser/Crest.git|https://*@github.com/crest-browser/Crest.git)
        ;;
    *)
        fail "The Crest workflow must use https://github.com/crest-browser/Crest.git as its primary repository; received '${repository_url:-unset}'."
        ;;
esac

cloud_commit="${CI_COMMIT:-}"
[ -n "$cloud_commit" ] \
    || fail "CI_COMMIT is unavailable."
checked_out_commit="$(git -C "$repository_path" rev-parse HEAD)"
[ "$checked_out_commit" = "$cloud_commit" ] \
    || fail "Xcode Cloud reports commit $cloud_commit but checked out $checked_out_commit."

# The pinned .NET SDK and XcodeGen, through the pinned mise. Installing
# generates the contract sources; XcodeGen then writes the Xcode project,
# which the repository does not track either.
mise="$(command -v mise || true)"
if [ -z "$mise" ]; then
    mise_version="v2026.12.1"
    case "$(uname -m)" in
        arm64) mise_platform="macos-arm64"; mise_sha256="6e4146328883ab8de77476e7944ee8003e623b3eaede36912ade3f2869ee1e58" ;;
        x86_64) mise_platform="macos-x64"; mise_sha256="e6ffa0c48a63a75238f7ae3acf1a967a46edd7b28b5107cb0b694591ebfed51d" ;;
        *) fail "No pinned mise for $(uname -m)." ;;
    esac
    mise_archive="$(mktemp -d)/mise.tar.gz"
    curl --fail --silent --show-error --location --retry 3 --output "$mise_archive" \
        "https://github.com/jdx/mise/releases/download/$mise_version/mise-$mise_version-$mise_platform.tar.gz"
    echo "$mise_sha256  $mise_archive" | shasum -a 256 -c - >/dev/null \
        || fail "The mise download does not match its pinned checksum."
    tar -xzf "$mise_archive" -C "$(dirname "$mise_archive")"
    mkdir -p "$HOME/.local/bin"
    mise="$HOME/.local/bin/mise"
    mv "$(dirname "$mise_archive")/mise/bin/mise" "$mise"
fi
# Trusting persists, so the Xcode build's core phase finds the same SDK.
"$mise" trust --quiet "$repository_path/.config/mise/config.toml"
(cd "$repository_path" && "$mise" install dotnet aqua:yonaskolb/XcodeGen && "$mise" exec -- xcodegen generate --quiet) \
    || fail "Unable to install the pinned tools or generate the project."

scheme="$repository_path/Crest.xcodeproj/xcshareddata/xcschemes/${expected_scheme}.xcscheme"
[ -f "$scheme" ] || fail "The shared ${expected_scheme} archive scheme is missing."

CREST_VERSION_REPOSITORY_ROOT="$repository_path" \
    python3 "$repository_path/Scripts/crest_version.py" check --static

echo "Validated manual ${CI_PRODUCT_PLATFORM} archive for ${cloud_commit} from ${repository_url} with ${expected_scheme} on submission-supported Xcode ${xcode_version} (${xcode_build})."
