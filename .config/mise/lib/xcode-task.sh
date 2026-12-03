#!/usr/bin/env bash
# Runs a mise task from an Xcode build phase: xcode-task.sh TASK [ARGUMENT ...]
#
# Building in Xcode needs mise. Xcode starts build phases without the shell's
# PATH, so this finds mise where its installers put it ($CREST_MISE first).
# The task installs nothing: it runs with the tools mise already has, else the
# system's, which is why the scripts it runs stay Python 3.9 compatible
# (`mise run lint:python39`).
set -euo pipefail

mise=""
for candidate in "${CREST_MISE:-}" "$(command -v mise || true)" "$HOME/.local/bin/mise" \
  /opt/homebrew/bin/mise /usr/local/bin/mise; do
  [[ -x "$candidate" ]] && { mise="$candidate"; break; }
done
if [[ -z "$mise" ]]; then
  echo "error: Building Crest needs mise (https://mise.jdx.dev). Install it, then run \`mise trust\` and \`mise install\` in ${SRCROOT:?}." >&2
  exit 1
fi

exec "$mise" --cd "$SRCROOT" run --quiet --skip-tools "$@"
