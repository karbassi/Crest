#!/bin/sh
# Runs a mise task from an Xcode build phase: mise-run.sh TASK [ARGUMENT ...]
#
# Xcode starts build phases without the shell's PATH, so its python3 is the
# system's 3.9, which the tasks don't support. This finds mise where its
# installers put it ($CREST_MISE first) and runs the task with the Python and
# other tools mise pins. A build installs nothing, so it stops when mise hasn't
# installed them yet.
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
