#!/usr/bin/env python
#MISE description="Print the version git gives HEAD; `next` for the next commit on main, `--at REF`, `check [--static]`, or `set --release X.Y.Z` (maintainers)"
#MISE raw_args=true
"""Crest's version from git: show it, check its metadata, or open a release line.

    version.py [next] [--at REF] [--main REF] [--on-main]
    version.py check [--static]
    version.py set --release X.Y.Z

The App Store archive guard runs this before mise, so it stays Python 3.9
compatible (`mise run lint:python39`).
"""

from __future__ import annotations

import argparse
import os
import pathlib
import sys
from typing import NoReturn

# This file is .config/mise/tasks/version.py.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "lib"))
import crest_version  # noqa: E402
from crest_version import (  # noqa: E402
    SCRIPT_ROOT, USAGE_STATUS, ReportedFailure, VersionError, VersionMetadata, place)


class ArgumentParser(argparse.ArgumentParser):
    """Exits with EX_USAGE on misuse, as Crest's other checks do."""

    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        print(f"{self.prog}: error: {message}", file=sys.stderr)
        raise SystemExit(USAGE_STATUS)


def parse_arguments() -> argparse.Namespace:
    parser = ArgumentParser(description=crest_version.__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", nargs="?", choices=("next", "check", "set"))
    parser.add_argument(
        "--repository-root",
        type=pathlib.Path,
        help="the checkout; defaults to the working directory, or for check and set to "
        "CREST_VERSION_REPOSITORY_ROOT, then this script's checkout",
    )
    parser.add_argument("--at", default="HEAD", metavar="REF")
    parser.add_argument("--main", metavar="REF", help="main's ref; defaults to origin/main, then main")
    parser.add_argument("--on-main", action="store_true", help="fail unless REF is on main's first-parent history")
    parser.add_argument("--static", action="store_true", help="check: skip resolving the Xcode build settings")
    parser.add_argument("--release", metavar="X.Y.Z", help="set: the anchor version of the new release line")
    arguments = parser.parse_args()
    if arguments.static and arguments.command != "check":
        parser.error("--static applies only to check")
    if arguments.release is not None and arguments.command != "set":
        parser.error("--release applies only to set")
    return arguments


def metadata_root(arguments: argparse.Namespace) -> pathlib.Path:
    if arguments.repository_root is not None:
        return arguments.repository_root
    return pathlib.Path(os.environ.get("CREST_VERSION_REPOSITORY_ROOT") or SCRIPT_ROOT)


def main() -> int:
    arguments = parse_arguments()
    try:
        if arguments.command == "check":
            VersionMetadata(metadata_root(arguments)).check(arguments.static)
            return 0
        if arguments.command == "set":
            return VersionMetadata(metadata_root(arguments)).open_release_line(arguments.release)

        placement = place(arguments.repository_root or pathlib.Path.cwd(), arguments.at, arguments.main)
        if arguments.on_main and not placement.on_main:
            raise VersionError(f"{arguments.at} is not on main's first-parent history")
        print(placement.next if arguments.command == "next" else placement.version)
        return 0
    except VersionError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except ReportedFailure as failure:
        return failure.status


if __name__ == "__main__":
    raise SystemExit(main())
