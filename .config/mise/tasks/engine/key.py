#!/usr/bin/env python
#MISE description="Print a host's engine key, or with `tag` or `asset` its release tag or archive name; `--host HOST` (default mac-arm64)"
#MISE raw_args=true
"""Print the key a host's Chromium engine is published under, or the release
tag or archive name that key gives it.

    key.py [key|tag|asset] [--host HOST] [--repo DIR]

The release workflows run it by its path, before mise is set up.
"""

import argparse
from pathlib import Path
import sys

# This file is .config/mise/tasks/engine/key.py.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
import chromium_engine  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("field", nargs="?", default="key", choices=["key", "tag", "asset"])
    parser.add_argument("--repo", type=Path, default=chromium_engine.REPO, help="The checkout to key (default: this one)")
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), default=chromium_engine.MAC,
                        help="The engine's host (default: mac-arm64)")
    args = parser.parse_args()
    key = chromium_engine.engine_key(args.repo.resolve(), args.host)
    print({"key": key,
           "tag": chromium_engine.release_tag(key, args.host),
           "asset": chromium_engine.asset_name(key, args.host)}[args.field])


if __name__ == "__main__":
    main()
