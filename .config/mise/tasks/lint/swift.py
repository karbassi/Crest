#!/usr/bin/env python3
#MISE description="swift-format lint of the changed Swift files (Xcode's, or one on PATH); pass `--base REF`, `--all` or paths"
#MISE raw_args=true
"""Lint Swift sources with swift-format and the repository's .swift-format.

With no arguments, lints the Swift files changed in the worktree and index, and
untracked ones. Generated sources follow their generator, not the formatter, so
files under a `Generated/` directory are skipped. The formatter is the active
Xcode toolchain's, then one on PATH.
"""

from __future__ import annotations

import argparse
import pathlib
import shutil
import subprocess


ROOT = pathlib.Path(__file__).resolve().parents[4]


def git_paths(*arguments: str) -> list[str]:
    output = subprocess.run(["git", *arguments], cwd=ROOT, check=True, stdout=subprocess.PIPE).stdout.decode()
    return [path for path in output.split("\0") if path]


def changed(base: str | None) -> list[str]:
    changes = ["diff", "--name-only", "-z", "--diff-filter=ACMR"]
    paths = git_paths(*changes, f"{base}...HEAD", "--", "*.swift") if base else []
    return [
        *paths,
        *git_paths(*changes, "--", "*.swift"),
        *git_paths(*changes, "--cached", "--", "*.swift"),
        *git_paths("ls-files", "--others", "--exclude-standard", "-z", "--", "*.swift"),
    ]


def formatter() -> str | None:
    if shutil.which("xcrun"):
        found = subprocess.run(["xcrun", "--find", "swift-format"], capture_output=True, text=True)
        if found.returncode == 0:
            return found.stdout.strip()
    return shutil.which("swift-format")


def main() -> int:
    parser = argparse.ArgumentParser(prog="mise run lint:swift", description=__doc__)
    parser.add_argument("--base", metavar="REF", help="also lint the files committed since the merge base with REF")
    parser.add_argument("--all", action="store_true", help="lint every tracked Swift file")
    parser.add_argument("paths", nargs="*", help="lint only these files")
    arguments = parser.parse_args()
    if arguments.all and (arguments.base or arguments.paths):
        parser.error("--all takes no --base or paths")
    if not (ROOT / ".swift-format").is_file():
        parser.error(".swift-format is missing")
    if arguments.base and subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"{arguments.base}^{{commit}}"], cwd=ROOT, stdout=subprocess.DEVNULL
    ).returncode:
        parser.error(f"unknown base ref '{arguments.base}'")

    if arguments.paths:
        candidates = arguments.paths
    elif arguments.all:
        candidates = git_paths("ls-files", "-z", "--", "*.swift")
    else:
        candidates = changed(arguments.base)
    # Existing Swift files outside generated sources, each once, in order.
    paths = list(dict.fromkeys(
        path for path in candidates
        if path.endswith(".swift") and "/Generated/" not in path and (ROOT / path).is_file()
    ))
    described = "Swift file(s)" if arguments.all else "changed Swift file(s)"
    if not paths:
        print(f"No {described} to lint.")
        return 0

    swift_format = formatter()
    if not swift_format:
        parser.exit(69, "error: swift-format is unavailable in the active Xcode toolchain.\n")
    lint = subprocess.run([swift_format, "lint", "--strict", "--configuration", str(ROOT / ".swift-format"), *paths], cwd=ROOT)
    if lint.returncode == 0:
        print(f"Validated swift-format for {len(paths)} {described}.")
    return lint.returncode


if __name__ == "__main__":
    raise SystemExit(main())
