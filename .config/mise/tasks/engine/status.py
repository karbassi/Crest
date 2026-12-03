#!/usr/bin/env python
#MISE description="Say whether a host's engine for this checkout is published (needs gh); `--require` fails when it is not"
#MISE raw_args=true
"""Whether the engine this checkout's key names is published, for a person or
a workflow, which also reads `ready` and `engine_tag` from $GITHUB_OUTPUT."""

import argparse
import os
from pathlib import Path
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parents[2] / "lib"), str(Path(__file__).resolve().parents[4] / "Scripts/control-plane")]
import chromium_artifact  # noqa: E402
from chromium_artifact import published_release, release_ready  # noqa: E402
import chromium_engine  # noqa: E402
from repository import REPOSITORY  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=chromium_artifact.__doc__)
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", REPOSITORY))
    parser.add_argument("--require", action="store_true", help="Fail when it is not published")
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), default=chromium_engine.MAC)
    args = parser.parse_args()
    key = chromium_engine.engine_key(chromium_engine.REPO, args.host)
    ready = release_ready(published_release(args.repository, key, args.host), key, args.host)
    tag = chromium_engine.release_tag(key, args.host)
    print(f"{tag}: {'published' if ready else 'build required'}")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with Path(output).open("a") as stream:
            stream.write(f"ready={str(ready).lower()}\nengine_tag={tag}\n")
    if args.require and not ready:
        raise SystemExit("The required engine has not been published")


if __name__ == "__main__":
    main()
