#!/usr/bin/env python
#MISE description="Print a host's engine key; `--host HOST` (default mac-arm64)"
#MISE raw_args=true
"""Print the key a host's Chromium engine is published under."""

import argparse
from pathlib import Path
import sys

# This file is .config/mise/tasks/engine/key.py; chromium_engine.py stays in
# Scripts/control-plane beside the engine scripts that import it.
sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "Scripts/control-plane"))
import chromium_engine  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), default=chromium_engine.MAC,
                        help="The engine's host (default: mac-arm64)")
    print(chromium_engine.engine_key(chromium_engine.REPO, parser.parse_args().host))


if __name__ == "__main__":
    main()
