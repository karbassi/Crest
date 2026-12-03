#!/usr/bin/env python3
#MISE description="CI: guard an App Store archive before and after xcodebuild"
#MISE hide=true
#MISE raw_args=true
"""Guard Crest's App Store archives.

The **App Store archive** workflow runs both checks around `xcodebuild`:

    app-store-archive.py xcode
        refuse an Xcode older than project.yml's pin, or a beta or prerelease
        build App Store Connect does not accept for submission
    app-store-archive.py archive --archive PATH --build N
        refuse an archive whose app is not com.pauldavis.crest at the version
        git gives this commit (.config/mise/lib/crest_version.py) and build N

Each failure prints one `error:` line and exits 64.
"""

from __future__ import annotations

import argparse
import pathlib
import plistlib
import re
import subprocess
import sys
from typing import Optional


REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[4]
BUNDLE_IDENTIFIER = "com.pauldavis.crest"
# Prerelease builds end in a letter. Apple accepts these release candidates
# for App Store and TestFlight submissions all the same:
# https://developer.apple.com/help/app-store-connect/release-notes/
SUBMISSION_PRERELEASE_BUILDS = frozenset({"27A266a"})


class GuardError(Exception):
    pass


def required_xcode_major(repository_root: pathlib.Path) -> int:
    """The major version of project.yml's Xcode pin, the oldest that builds Crest."""
    project = repository_root / "project.yml"
    if not project.is_file():
        raise GuardError("project.yml is missing.")
    match = re.search(r'^  xcodeVersion: "([0-9]+)(?:\.[0-9]+)*"$', project.read_text(encoding="utf-8"), re.M)
    if match is None:
        raise GuardError("project.yml names no Xcode version.")
    return int(match[1])


def check_xcode(repository_root: pathlib.Path) -> str:
    required_major = required_xcode_major(repository_root)
    lines = subprocess.run(
        ["xcodebuild", "-version"], capture_output=True, text=True, check=True,
    ).stdout.splitlines()
    version_match = re.fullmatch(r"Xcode ([0-9]+)(?:\.[0-9]+)*", lines[0].strip()) if lines else None
    build_match = re.fullmatch(r"Build version (\S+)", lines[1].strip()) if len(lines) > 1 else None
    if version_match is None or build_match is None:
        raise GuardError(f"Unable to read the Xcode version from {lines!r}.")
    version = lines[0].split()[1]
    build = build_match[1]
    if int(version_match[1]) < required_major:
        raise GuardError(f"Crest requires Xcode {required_major} or newer; this runner selected {version}.")
    if build[-1].isalpha() and build not in SUBMISSION_PRERELEASE_BUILDS:
        raise GuardError(
            f"App Store archives require a release Xcode or an explicitly supported submission build; "
            f"build {build} is an unverified beta or prerelease."
        )
    return f"Validated submission-supported Xcode {version} ({build})."


def commit_version(repository_root: pathlib.Path) -> str:
    result = subprocess.run(
        [sys.executable, str(REPOSITORY_ROOT / ".config/mise/lib/crest_version.py"),
         "--repository-root", str(repository_root)],
        capture_output=True, text=True, check=False,
    )
    if result.returncode != 0:
        raise GuardError(f"Unable to compute Crest's version for this commit: {result.stderr.strip()}")
    return result.stdout.strip()


def read_plist(path: pathlib.Path, description: str) -> dict:
    if not path.is_file():
        raise GuardError(f"The {description} is missing at '{path}'.")
    with path.open("rb") as stream:
        return plistlib.load(stream)


def check_archive(archive: pathlib.Path, build: str, repository_root: pathlib.Path) -> str:
    if re.fullmatch(r"[1-9][0-9]*", build) is None:
        raise GuardError(f"The build number must be a positive integer; received '{build}'.")
    if not archive.is_dir():
        raise GuardError(f"The archive does not exist at '{archive}'.")
    application_path: Optional[str] = (
        read_plist(archive / "Info.plist", "archive Info.plist").get("ApplicationProperties", {}).get("ApplicationPath")
    )
    if not isinstance(application_path, str) or re.fullmatch(r"Applications/[^/]+\.app", application_path) is None:
        raise GuardError(f"The archive has an invalid application path '{application_path or 'unset'}'.")
    application = archive / "Products" / application_path
    # A Mac app keeps its Info.plist in Contents; an iOS app at its root.
    info_path = application / "Contents" / "Info.plist"
    if not info_path.is_file():
        info_path = application / "Info.plist"
    info = read_plist(info_path, "archived app Info.plist")

    expected_version = commit_version(repository_root)
    identifier = info.get("CFBundleIdentifier")
    version = info.get("CFBundleShortVersionString")
    archived_build = info.get("CFBundleVersion")
    if identifier != BUNDLE_IDENTIFIER:
        raise GuardError(f"The archived app bundle identifier is '{identifier}', expected {BUNDLE_IDENTIFIER}.")
    if version != expected_version:
        raise GuardError(f"The archived app is version {version}, but this commit's version is {expected_version}.")
    if archived_build != build:
        raise GuardError(f"The archived app build is {archived_build}, but this workflow assigned {build}.")
    return f"Validated archived {identifier} version {version} ({archived_build})."


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repository-root", type=pathlib.Path, default=REPOSITORY_ROOT)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("xcode")
    archive = commands.add_parser("archive")
    archive.add_argument("--archive", type=pathlib.Path, required=True)
    archive.add_argument("--build", required=True)
    arguments = parser.parse_args()

    try:
        if arguments.command == "xcode":
            print(check_xcode(arguments.repository_root))
        else:
            print(check_archive(arguments.archive, arguments.build, arguments.repository_root))
    except GuardError as error:
        print(f"error: {error}", file=sys.stderr)
        return 64
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
