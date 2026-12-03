#!/usr/bin/env bash
#MISE description="swift-format lint of the changed Swift files (Xcode's, or one on PATH); pass `--base REF`, `--all` or paths"
#USAGE flag "--base <ref>" help="Also check the Swift files committed on the branch since REF"
#USAGE flag "--all" help="Check every tracked Swift file"
#USAGE arg "[paths]" var=#true help="Check only these files"
set -euo pipefail

# mise keeps the options and drops a `--`, so anything else is a path.
options=()
paths=()
while (($#)); do
  case "$1" in
    --base) options+=("$1" "$2"); shift 2 ;;
    --all) options+=("$1"); shift ;;
    --) shift ;;
    *) paths+=("$1"); shift ;;
  esac
done
if ((${#paths[@]})); then
  options+=(-- "${paths[@]}")
fi
exec python .config/mise/lib/check-swift-format.py ${options[@]+"${options[@]}"}
