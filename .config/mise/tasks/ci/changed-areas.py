#!/usr/bin/env python
#MISE description="CI: say which app builds a change can affect"
#MISE hide=true
#MISE raw_args=true
"""Say which app builds a change can affect, so CI skips the others.

Prints `mac=true|false`, `ios=true|false` and `desktop=true|false` lines for
`$GITHUB_OUTPUT`. A change that touches only documentation builds no app, and
one confined to one app's own folders leaves the others alone: the Apple apps
skip a change to the desktop shell for Windows and Linux, and the desktop
checks skip a change only the Apple apps read. The version, the release
notes and the generated project ride along with most app changes without
deciding which app they reach; a change of nothing else builds both. A release
source, a manual run, and a change whose files cannot be listed build both.

`--windows-release <feed>` instead prints `windows=true|false`: whether a
release of this commit publishes for Windows, which it does only when
something Windows ships changed since the build the published Windows feed
`<feed>` offers, or when that feed is missing or names no known commit.
"""

from __future__ import annotations

from dataclasses import dataclass
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ElementTree


@dataclass(frozen=True)
class Area:
    """Paths of the repository that only some builds read."""

    name: str
    folders: tuple[str, ...] = ()
    files: tuple[str, ...] = ()
    root_suffixes: tuple[str, ...] = ()
    excluded: tuple[str, ...] = ()

    def holds(self, path: str) -> bool:
        if path.startswith(self.excluded):
            return False
        if path in self.files or path.startswith(self.folders):
            return True
        return "/" not in path and path.endswith(self.root_suffixes)


# What no app build reads. Both apps bundle the release notes, so they are
# not documentation here.
DOCUMENTATION = Area(
    name="documentation",
    folders=("HelpCenter/", "Documentation/", ".github/ISSUE_TEMPLATE/"),
    root_suffixes=(".md", "LICENSE", "NOTICE"),
    excluded=("Documentation/ReleaseNotes/",),
)
# What both apps read but no change to it can break one app alone. CI
# regenerates the project from project.yml before it builds.
SHARED_METADATA = Area(
    name="shared metadata",
    folders=("Crest.xcodeproj/", "Documentation/ReleaseNotes/"),
    files=("Config/Version.xcconfig",),
)
MAC_ONLY = Area(
    name="macOS only",
    folders=("CrestMac/", "CrestEngines/", "CrestDockTilePlugin/", "CrestTests/", "CrestAgents/", "CrestAgentHelper/"))
IOS_ONLY = Area(name="iOS only", folders=("CrestMobile/", "CrestMobileTests/"))
DESKTOP_ONLY = Area(
    name="desktop only",
    folders=("CrestDesktop/", ".github/actions/package-windows/"),
    files=(
        ".config/mise/tasks/package/windows.py", ".config/mise/lib/windows_update_feed.py", ".config/mise/lib/smoke-windows.mjs",
        ".github/workflows/windows-alpha.yml", ".github/workflows/windows-engine.yml",
        ".github/workflows/windows-release.yml",
    ),
)
# What only the Apple apps read: their Swift, their project, and the engine
# sources, which the desktop checks don't build.
APPLE_ONLY = Area(
    name="Apple only",
    folders=(
        "CrestShared/", "CrestMac/", "CrestMobile/", "CrestMobileTests/", "CrestTests/", "CrestEngines/",
        "CrestNative/", "CrestShareExtension/", "CrestDockTilePlugin/", "CrestAgents/", "CrestAgentHelper/",
        "Crest.xcodeproj/", "Config/",
    ),
    files=("project.yml",),
)


# What a Windows release never reads: the Apple apps and their project, the
# Chromium engine's Apple host, and the workflows other than Windows' own,
# which DESKTOP_ONLY names. The rest of the engine, the core, the contracts
# and the scripts all reach the Windows app.
NOT_WINDOWS = Area(
    name="not Windows",
    folders=(
        "CrestShared/", "CrestMac/", "CrestMobile/", "CrestMobileTests/", "CrestTests/", "CrestNative/",
        "CrestShareExtension/", "CrestDockTilePlugin/", "CrestAgents/", "CrestAgentHelper/", "Crest.xcodeproj/",
        "Config/", "CrestEngines/Chromium/Apple/", ".github/",
    ),
    files=("project.yml",),
)


def reaches_windows(paths: list[str]) -> bool:
    """Whether a change of `paths` alters what a Windows release ships."""
    return any(not DOCUMENTATION.holds(path) and not SHARED_METADATA.holds(path)
               and (DESKTOP_ONLY.holds(path) or not NOT_WINDOWS.holds(path)) for path in paths)


def published_windows_commit(feed: str) -> str | None:
    """The commit the Windows feed's newest build came from, which its
    installer's name ends with (`…-<short commit>-windows-x64.exe`), or None
    when the feed names none."""
    sparkle ="{http://www.andymatuschak.org/xml-namespaces/sparkle}"
    try:
        items = ElementTree.fromstring(feed).iter("item")
    except ElementTree.ParseError:
        return None
    newest = None
    for item in items:
        enclosure = item.find("enclosure")
        build = item.findtext(f"{sparkle}version", "")
        if enclosure is None or not build.isdigit():
            continue
        match = re.search(r"-([0-9a-f]{7,40})-windows-x64\.exe$", enclosure.get("url", ""))
        if match and (newest is None or int(build) > newest[0]):
            newest = (int(build), match[1])
    return newest[1] if newest else None


def windows_release(feed_path: str) -> bool:
    """Whether this commit should publish for Windows: when the Windows feed
    has nothing yet, names no commit this checkout knows, or names one that
    a change Windows reads separates from this commit."""
    try:
        with open(feed_path, encoding="utf-8") as stream:
            commit = published_windows_commit(stream.read())
    except OSError:
        return True
    if commit is None:
        return True
    paths = git("diff", "--name-only", commit, "HEAD")
    return True if paths is None else reaches_windows(paths)


def git(*arguments: str) -> list[str] | None:
    """The lines git prints, or None when it fails."""
    result = subprocess.run(["git", *arguments], capture_output=True, text=True)
    return result.stdout.splitlines() if result.returncode == 0 else None


def changed_paths() -> list[str] | None:
    """The files the change touches, or None when every build should run."""
    if os.environ.get("SOURCE_SHA"):
        return None
    event = os.environ.get("EVENT_NAME", "")
    if event == "pull_request":
        # The checkout is GitHub's merge commit; its first parent is the base.
        return git("diff", "--name-only", "HEAD^1", "HEAD")
    if event == "push":
        # The checkout holds the commit before a one-commit push; an earlier
        # one is fetched.
        before = os.environ.get("BEFORE_SHA", "")
        if not before.strip("0"):
            return None
        if git("cat-file", "-e", f"{before}^{{commit}}") is None \
                and git("fetch", "--quiet", "--depth=1", "origin", before) is None:
            return None
        return git("diff", "--name-only", before, "HEAD")
    return None


def main() -> int:
    if sys.argv[1:2] == ["--windows-release"]:
        # The published Windows feed, or a path that doesn't exist when there is none.
        print(f"windows={str(windows_release(sys.argv[2] if len(sys.argv) > 2 else '')).lower()}")
        return 0
    paths = changed_paths()
    if paths is None:
        mac = ios = desktop = True
        print("Building every app: no file list for this run.", file=sys.stderr)
    else:
        built = [path for path in paths if not DOCUMENTATION.holds(path)]
        deciding = [path for path in built if not SHARED_METADATA.holds(path)]
        if built and not deciding:
            mac = ios = desktop = True
        else:
            mac = any(not IOS_ONLY.holds(path) and not DESKTOP_ONLY.holds(path) for path in deciding)
            ios = any(not MAC_ONLY.holds(path) and not DESKTOP_ONLY.holds(path) for path in deciding)
            desktop = any(not APPLE_ONLY.holds(path) for path in deciding)
        print(f"{len(paths)} changed files, {len(built)} outside documentation.", file=sys.stderr)
    print(f"mac={str(mac).lower()}")
    print(f"ios={str(ios).lower()}")
    print(f"desktop={str(desktop).lower()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
