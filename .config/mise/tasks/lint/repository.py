#!/usr/bin/env python
#MISE description="Check the project, module and bundle identities (`identity`), or that no Xcode or Swift build output is left in the checkout (`cache-hygiene [ROOT]`)"
#USAGE arg "<check>" help="The check to run" {
#USAGE   choices "identity" "cache-hygiene"
#USAGE }
#USAGE arg "[root]" help="For cache-hygiene, the directory to check (default this checkout)"
"""Check the repository's identities and that no build output was left in it.

    mise run lint:repository identity              the names Crest's persistence rests on
    mise run lint:repository cache-hygiene [ROOT]  no Xcode or Swift build artifacts under ROOT

`identity` reads project.yml: the project and module names and both apps'
bundle identifiers name the stores, defaults and Keychain items an installed
Crest already holds, so they never change. `cache-hygiene` checks this
checkout unless given another ROOT. Both run on any operating system.
"""

from __future__ import annotations

import argparse
import fnmatch
import os
import pathlib
import re
import sys
from typing import List, Optional


# This file is .config/mise/tasks/lint/repository.py.
REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[4]


class CheckFailed(Exception):
    """A check failed; the message says why."""


# MARK: - Identity


class ProjectIdentity:
    """The identities project.yml declares."""

    # Each target's setting, and the value it keeps in every configuration.
    REQUIRED_SETTINGS = (
        ("Crest", "CREST_MAC_BUNDLE_IDENTIFIER", "com.pauldavis.crest"),
        ("Crest", "PRODUCT_BUNDLE_IDENTIFIER", "$(CREST_MAC_BUNDLE_IDENTIFIER)"),
        ("Crest", "PRODUCT_MODULE_NAME", "Crest"),
        ("CrestMobile", "CREST_MOBILE_BUNDLE_IDENTIFIER", "com.pauldavis.crest"),
        ("CrestMobile", "PRODUCT_BUNDLE_IDENTIFIER", "$(CREST_MOBILE_BUNDLE_IDENTIFIER)"),
        ("CrestMobile", "PRODUCT_MODULE_NAME", "CrestMobile"),
    )

    def __init__(self, project: str) -> None:
        self.project = project
        self.lines = project.splitlines()

    def target_settings(self, target: str, key: str) -> List[str]:
        """Every value `target` gives `key`, without quotes: its base setting and any configuration's override.

        Only the target's own block under `targets:` counts, since other
        targets declare the same settings.
        """
        values = []
        in_targets = inside = False
        for line in self.lines:
            if line[:1] not in ("", " "):
                in_targets, inside = line == "targets:", False
                continue
            if in_targets and re.match(r"  [^ ]", line):
                inside = line == f"  {target}:"
                continue
            fields = line.split()
            if inside and fields and fields[0] == f"{key}:":
                values.append(fields[1].replace('"', "") if len(fields) > 1 else "")
        return values

    def check(self) -> None:
        if re.search(r"^name: Crest$", self.project, re.MULTILINE) is None:
            raise CheckFailed("project.yml no longer declares the Crest project name.")
        for target, key, expected in self.REQUIRED_SETTINGS:
            values = self.target_settings(target, key)
            if not values:
                raise CheckFailed(f"project.yml no longer gives the {target} target {key} {expected}.")
            if any(value != expected for value in values):
                raise CheckFailed(
                    f"project.yml no longer gives the {target} target {key} {expected} in every configuration."
                )


def check_identity() -> None:
    ProjectIdentity((REPOSITORY_ROOT / "project.yml").read_text(encoding="utf-8")).check()
    print("Crest identity validation passed.")


# MARK: - Cache hygiene


GENERATED_DIRECTORIES = ("DerivedData", "build", ".build", ".swiftpm")
GENERATED_PATTERNS = ("*.xcresult", "*.xctestproducts", "*.xcarchive", "*.ipa", "*.dSYM", "*.dSYM.zip")


def generated_paths(root: str) -> List[str]:
    """The build output under `root`, outside its .git."""
    paths = [os.path.join(root, name) for name in GENERATED_DIRECTORIES if os.path.exists(os.path.join(root, name))]
    for directory, directories, files in os.walk(root):
        if directory == root and ".git" in directories:
            directories.remove(".git")
        directories.sort()
        for name in sorted(directories + files):
            if any(fnmatch.fnmatchcase(name, pattern) for pattern in GENERATED_PATTERNS):
                paths.append(os.path.join(directory, name))
    return paths


def check_cache_hygiene(root: Optional[str]) -> None:
    root = root or str(REPOSITORY_ROOT)
    if not os.path.isdir(root):
        raise CheckFailed(f"Cache-hygiene root does not exist: {root}")
    paths = generated_paths(root)
    if paths:
        listing = "".join(f"\n  {path}" for path in paths)
        raise CheckFailed(f"Repository-owned Xcode/Swift build artifacts must be removed before handoff:{listing}")
    print("Build-cache hygiene validation passed.")


# MARK: - Command line


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    checks = parser.add_subparsers(dest="check", required=True)
    checks.add_parser("identity", help="check the project, module and bundle identities")
    hygiene = checks.add_parser("cache-hygiene", help="check for Xcode and Swift build artifacts")
    hygiene.add_argument("root", nargs="?", help="the directory to check; defaults to this checkout")
    arguments = parser.parse_args()
    try:
        if arguments.check == "identity":
            check_identity()
        else:
            check_cache_hygiene(arguments.root)
        return 0
    except CheckFailed as failure:
        print(failure, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
