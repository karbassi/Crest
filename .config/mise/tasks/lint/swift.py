#!/usr/bin/env python3
#MISE description="swift-format lint of the changed Swift files (Xcode's, or one on PATH); pass `--base REF`, `--all` or paths"
#MISE raw_args=true
"""Lint Swift sources with swift-format and the repository's .swift-format.

    mise run lint:swift                   the Swift files changed in the worktree and index, and untracked ones
    mise run lint:swift --base REF        those, plus the ones committed since the merge base with REF
    mise run lint:swift --all             every tracked Swift file
    mise run lint:swift PATH ...          the given files

Generated sources follow their generator, not the formatter, so files under a
`Generated/` directory are skipped. The formatter is CREST_SWIFT_FORMAT when
set, then the active Xcode toolchain's, then one on PATH.
CREST_FORMAT_REPOSITORY_ROOT checks another checkout.
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import sys
from typing import List, Optional


SCRIPT_REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[4]
USAGE = "Usage: mise run lint:swift [--base GIT_REF | --all] [PATH ...]"


class CheckFailed(Exception):
    """The check cannot run; exits with `status` after printing the message."""

    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


# MARK: - Selection


class SwiftSelection:
    """The Swift files one run lints, in a checkout."""

    def __init__(self, root: pathlib.Path) -> None:
        self.root = root

    def git_paths(self, *arguments: str) -> List[str]:
        output = subprocess.run(
            ["git", *arguments], cwd=self.root, check=True, stdout=subprocess.PIPE
        ).stdout.decode()
        return [path for path in output.split("\0") if path]

    def changed(self, base: Optional[str]) -> List[str]:
        paths = []
        if base is not None:
            verified = subprocess.run(
                ["git", "rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"],
                cwd=self.root,
                stdout=subprocess.DEVNULL,
            )
            if verified.returncode != 0:
                raise CheckFailed(f"error: unknown base ref '{base}'.", 2)
            paths += self.git_paths("diff", "--name-only", "-z", "--diff-filter=ACMR", f"{base}...HEAD", "--", "*.swift")
        paths += self.git_paths("diff", "--name-only", "-z", "--diff-filter=ACMR", "--", "*.swift")
        paths += self.git_paths("diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR", "--", "*.swift")
        paths += self.git_paths("ls-files", "--others", "--exclude-standard", "-z", "--", "*.swift")
        return paths

    def tracked(self) -> List[str]:
        return self.git_paths("ls-files", "-z", "--", "*.swift")

    def lintable(self, candidates: List[str]) -> List[str]:
        """Existing Swift files outside generated sources, each once, in the order given."""
        seen = set()
        paths = []
        for path in candidates:
            if not path.endswith(".swift") or not (self.root / path).is_file():
                continue
            if "/Generated/" in path or path in seen:
                continue
            seen.add(path)
            paths.append(path)
        return paths


# MARK: - Formatter


def formatter() -> str:
    candidate = os.environ.get("CREST_SWIFT_FORMAT") or ""
    if not candidate and shutil.which("xcrun"):
        found = subprocess.run(
            ["xcrun", "--find", "swift-format"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True
        )
        candidate = found.stdout.strip() if found.returncode == 0 else ""
    if not candidate:
        candidate = shutil.which("swift-format") or ""
    if not candidate or not os.access(candidate, os.X_OK):
        raise CheckFailed("error: swift-format is unavailable in the active Xcode toolchain.", 69)
    return candidate


# MARK: - Command line


def usage() -> CheckFailed:
    return CheckFailed(USAGE, 64)


def parse_arguments(arguments: List[str]):
    base: Optional[str] = None
    every = False
    explicit: List[str] = []
    while arguments:
        argument = arguments.pop(0)
        if argument == "--base":
            if not arguments:
                raise usage()
            base = arguments.pop(0)
        elif argument == "--all":
            every = True
        elif argument == "--":
            explicit += arguments
            break
        elif argument.startswith("-"):
            raise usage()
        else:
            # mise drops a `--`, so a bare argument is a path.
            explicit.append(argument)
    if every and (base is not None or explicit):
        raise usage()
    return base, every, explicit


def run(arguments: List[str]) -> int:
    base, every, explicit = parse_arguments(arguments)
    root = pathlib.Path(os.environ.get("CREST_FORMAT_REPOSITORY_ROOT") or SCRIPT_REPOSITORY_ROOT)
    if not (root / ".git").exists():
        raise CheckFailed(f"error: {root} is not a Git worktree.", 2)
    if not (root / ".swift-format").is_file():
        raise CheckFailed("error: .swift-format is missing.", 2)

    selection = SwiftSelection(root)
    if explicit:
        candidates = explicit
    elif every:
        candidates = selection.tracked()
    else:
        candidates = selection.changed(base)
    paths = selection.lintable(candidates)
    described = "Swift file(s)" if every else "changed Swift file(s)"
    if not paths:
        print("No Swift files to lint." if every else "No changed Swift files to lint.")
        return 0

    lint = subprocess.run(
        [formatter(), "lint", "--strict", "--configuration", str(root / ".swift-format"), *paths], cwd=root
    )
    if lint.returncode != 0:
        return lint.returncode
    print(f"Validated swift-format for {len(paths)} {described}.")
    return 0


def main() -> int:
    if sys.argv[1:] in (["-h"], ["--help"]):
        print(__doc__)
        return 0
    try:
        return run(sys.argv[1:])
    except CheckFailed as failure:
        print(failure, file=sys.stderr)
        return failure.status


if __name__ == "__main__":
    raise SystemExit(main())
