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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), help="One host (default: every host)")
    parser.add_argument("--base", default="origin/main", help="The branch the change merges into (default: origin/main)")
    args = parser.parse_args()
    affected_prebuilts.engine(args.base, [args.host] if args.host else sorted(chromium_engine.HOST_INPUTS))


if __name__ == "__main__":
    main()
