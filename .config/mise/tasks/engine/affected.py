#!/usr/bin/env python
#MISE description="List the hosts whose engine this branch needs published, against `--base REF` (default origin/main); `--host HOST` for one"
#MISE raw_args=true
"""Which hosts' engines a branch needs published; `mise run filter affected`
answers the same for the content filter."""

import argparse
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
import affected_prebuilts  # noqa: E402
import chromium_engine  # noqa: E402


def engine(base: str, hosts):
    commit = affected_prebuilts.merge_base(base)
    print(f"Engine keys, {base} (merge base {commit[:12]}) and this checkout:")
    needed = []
    for host in hosts:
        before = affected_prebuilts.commit_keys(commit, affected_prebuilts.ENGINE_INPUTS,
                                                affected_prebuilts.ENGINE_KEY, host)
        after = chromium_engine.engine_key(chromium_engine.REPO, host)
        if before == after:
            print(f"  {host:<10} {after[:16]}  unchanged, published with the base")
            continue
        tag = chromium_engine.release_tag(after, host)
        needed.append(tag)
        print(f"  {host:<10} {after[:16]}  changed from {before[:16] if before else 'no engine'}: needs {tag}")
    if needed:
        print("A maintainer publishes each before the merge (CrestEngines/Chromium/README.md, Releasing).")
    else:
        print("No engine needs publishing.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), help="One host (default: every host)")
    parser.add_argument("--base", default="origin/main", help="The branch the change merges into (default: origin/main)")
    args = parser.parse_args()
    engine(args.base, [args.host] if args.host else sorted(chromium_engine.HOST_INPUTS))


if __name__ == "__main__":
    main()
