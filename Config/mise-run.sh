#!/bin/sh
set -eu

for mise in "${CREST_MISE:-}" "$(command -v mise || true)" "$HOME/.local/bin/mise" \
  /opt/homebrew/bin/mise /usr/local/bin/mise ""; do
  [ -x "$mise" ] && break
done
if [ -z "$mise" ]; then
  echo "error: Building Crest needs mise (https://mise.jdx.dev). Install it, then run \`mise trust\` and \`mise install\` in ${SRCROOT:?}." >&2
  exit 1
fi
if ! "$mise" --cd "${SRCROOT:?}" which python >/dev/null 2>&1; then
  echo "error: mise has not installed Crest's tools. Run \`mise trust\` and \`mise install\` in $SRCROOT." >&2
  exit 1
fi
exec "$mise" --cd "$SRCROOT" run --quiet --skip-tools "$@"
