#!/usr/bin/env python
#MISE description="Print the version git gives HEAD; `next` for the next commit on main, `--at REF`, `check [--static]`, or `set --release X.Y.Z` (maintainers)"
#MISE raw_args=true

from __future__ import annotations

import argparse
import pathlib
import plistlib
import re
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "lib"))
import crest_version  # noqa: E402
from crest_version import VERSION, VERSION_FILE_PATH, Version, VersionError, place  # noqa: E402

RELEASE_NOTES_CHECK = pathlib.Path(__file__).resolve().parents[1] / "notes/_default.py"


class ReportedFailure(Exception):
    """A step failed and already reported why; exit with its status."""

    def __init__(self, status: int) -> None:
        super().__init__(status)
        self.status = status


class VersionMetadata:
    """The files that carry a checkout's anchor version, and the rules they keep.

    Config/Version.xcconfig holds only the release line's anchor version, which
    builds start from, and the Info.plists take it from the build settings.
    Published builds pass the version computed from git instead.
    """

    PLIST_PATHS = (
        "CrestMac/Configuration/Crest-Info.plist",
        "CrestMobile/Configuration/CrestMobile-Info.plist",
    )
    TARGETS = ("Crest", "CrestMobile")
    CONFIGURATIONS = ("Debug", "Release")
    COMMENT_OR_BLANK = re.compile(r"\s*(//.*|#.*)?")
    MARKETING_SETTING = re.compile(r"\s*MARKETING_VERSION\s*=")
    MARKETING_VALUE = re.compile(r"(\s*MARKETING_VERSION\s*=\s*)(\S+)\s*")
    BUILD_SETTING = re.compile(r"\s*CURRENT_PROJECT_VERSION\s*=")
    BUILD_FALLBACK = re.compile(r'\s+CURRENT_PROJECT_VERSION:\s+"1"\s*')

    def __init__(self, repository_root: pathlib.Path) -> None:
        self.repository_root = repository_root
        self.version_file = repository_root / VERSION_FILE_PATH
        self.project_file = repository_root / "project.yml"
        self.project_bundle = repository_root / "Crest.xcodeproj"

    def anchor_text(self) -> str:
        """The MARKETING_VERSION value as written, or empty when no line spells one."""
        for line in self.version_file.read_text(encoding="utf-8").splitlines():
            match = self.MARKETING_VALUE.fullmatch(line)
            if match is not None:
                return match.group(2)
        return ""

    def check(self, static: bool, quiet: bool = False) -> Version:
        """Validate the metadata, or raise VersionError naming the first rule it breaks."""
        if not self.version_file.is_file():
            raise VersionError("Config/Version.xcconfig is missing.")
        if not self.project_file.is_file():
            raise VersionError("project.yml is missing.")

        lines = self.version_file.read_text(encoding="utf-8").splitlines()
        if sum(1 for line in lines if not self.COMMENT_OR_BLANK.fullmatch(line)) != 1:
            raise VersionError("Config/Version.xcconfig must contain only MARKETING_VERSION.")
        if sum(1 for line in lines if self.MARKETING_SETTING.match(line)) != 1:
            raise VersionError("Config/Version.xcconfig must define MARKETING_VERSION exactly once.")
        if any(self.BUILD_SETTING.match(line) for line in lines):
            raise VersionError(
                "The release workflows own distributed build numbers; "
                "keep CURRENT_PROJECT_VERSION out of Config/Version.xcconfig."
            )
        anchor_text = self.anchor_text()
        if VERSION.fullmatch(anchor_text) is None:
            raise VersionError("MARKETING_VERSION must use strict X.Y.Z SemVer without leading zeroes or suffixes.")
        anchor = Version.parse(anchor_text)

        catalog = subprocess.run(
            [sys.executable, str(RELEASE_NOTES_CHECK), "--repository-root", str(self.repository_root)],
            check=False,
            stdout=subprocess.DEVNULL if quiet else None,
        )
        if catalog.returncode != 0:
            raise ReportedFailure(catalog.returncode)

        for relative_path in self.PLIST_PATHS:
            self.check_plist(relative_path)
        project_lines = self.project_file.read_text(encoding="utf-8").splitlines()
        for configuration in self.CONFIGURATIONS:
            if self.configured_file(project_lines, configuration) != VERSION_FILE_PATH:
                raise VersionError(f"{configuration} must inherit Config/Version.xcconfig in project.yml.")
        if not any(self.BUILD_FALLBACK.fullmatch(line) for line in project_lines):
            raise VersionError("project.yml must keep CURRENT_PROJECT_VERSION at the local fallback value 1.")

        if not static and sys.platform != "darwin":
            print(
                f"note: resolving the Xcode build settings needs macOS; checked statically on {sys.platform}.",
                file=sys.stderr,
            )
            static = True
        if not static:
            self.check_build_settings(anchor)

        if not quiet:
            suffix = " (static)" if static else ""
            print(f"Validated Crest's anchor version {anchor} and its metadata{suffix}.")
        return anchor

    def check_plist(self, relative_path: str) -> None:
        plist = self.repository_root / relative_path
        if not plist.is_file():
            raise VersionError(f"{relative_path} is missing.")
        try:
            with plist.open("rb") as handle:
                values = plistlib.load(handle)
        except (plistlib.InvalidFileException, ValueError) as error:
            raise VersionError(f"{relative_path} is not a readable property list: {error}") from error
        if values.get("CFBundleShortVersionString") != "$(MARKETING_VERSION)":
            raise VersionError(f"{relative_path} must substitute $(MARKETING_VERSION).")
        if values.get("CFBundleVersion") != "$(CURRENT_PROJECT_VERSION)":
            raise VersionError(f"{relative_path} must substitute $(CURRENT_PROJECT_VERSION).")

    @staticmethod
    def configured_file(project_lines: list[str], configuration: str) -> str | None:
        """The file project.yml's top-level `configFiles:` gives `configuration`."""
        inside = False
        for line in project_lines:
            if line == "configFiles:":
                inside = True
                continue
            if inside and not line.startswith("  "):
                inside = False
            if inside:
                fields = line.split()
                if fields and fields[0].rstrip(":") == configuration:
                    return fields[1] if len(fields) > 1 else ""
        return None

    def check_build_settings(self, anchor: Version) -> None:
        """Resolve each target's settings with Xcode, which must see the anchor and the local build number."""
        if not self.project_bundle.is_dir():
            raise VersionError("Crest.xcodeproj is missing; run XcodeGen first.")
        for target in self.TARGETS:
            for configuration in self.CONFIGURATIONS:
                command = [
                    "xcodebuild",
                    "-project", str(self.project_bundle),
                    "-target", target,
                    "-configuration", configuration,
                    "-showBuildSettings",
                ]
                try:
                    result = subprocess.run(
                        command, check=False, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
                    )
                    output, status = result.stdout, result.returncode
                except OSError as error:
                    output, status = str(error), 1
                if status != 0:
                    print(output, file=sys.stderr)
                    raise VersionError(f"Unable to resolve {target} {configuration} build settings.")

                marketing = self.build_setting(output, "MARKETING_VERSION")
                build = self.build_setting(output, "CURRENT_PROJECT_VERSION")
                if marketing != str(anchor):
                    raise VersionError(
                        f"{target} {configuration} resolves MARKETING_VERSION as "
                        f"'{marketing or 'unset'}', expected {anchor}."
                    )
                if build != "1":
                    raise VersionError(
                        f"{target} {configuration} resolves CURRENT_PROJECT_VERSION as "
                        f"'{build or 'unset'}', expected local fallback 1."
                    )

    @staticmethod
    def build_setting(output: str, name: str) -> str:
        for line in output.splitlines():
            fields = line.split(" = ")
            if re.fullmatch(rf"\s*{name}", fields[0]):
                return fields[1] if len(fields) > 1 else ""
        return ""

    def open_release_line(self, requested_text: str | None) -> int:
        """Make `requested_text` the anchor of a new release line; every later commit on main counts past it."""
        self.check(static=True, quiet=True)
        current = Version.parse(self.anchor_text())

        if requested_text is None or VERSION.fullmatch(requested_text) is None:
            raise VersionError("usage: mise run version set --release X.Y.Z")
        requested = Version.parse(requested_text)
        if requested <= current:
            print(f"error: {requested} must be greater than the anchor version {current}.", file=sys.stderr)
            return 1
        if requested.line == current.line:
            print(
                f"error: {requested} is on the current release line; versions on a line come from git.",
                file=sys.stderr,
            )
            return 1

        original = self.version_file.read_bytes()
        updated = "\n".join(
            self.MARKETING_VALUE.sub(lambda match: f"{match.group(1)}{requested}", line, count=1)
            if self.MARKETING_VALUE.fullmatch(line)
            else line
            for line in original.decode("utf-8").split("\n")
        )
        self.version_file.write_bytes(updated.encode("utf-8"))
        try:
            self.check(static=False)
        except (VersionError, ReportedFailure) as error:
            self.version_file.write_bytes(original)
            if isinstance(error, VersionError):
                print(f"error: {error}", file=sys.stderr)
            print(f"error: version validation failed; restored {current}.", file=sys.stderr)
            return 1
        except BaseException:
            self.version_file.write_bytes(original)
            raise

        print(f"Opened the Crest {requested.line} release line at {requested}.")
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=crest_version.__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", nargs="?", choices=("next", "check", "set"))
    parser.add_argument("--repository-root", type=pathlib.Path, default=pathlib.Path.cwd(), help="the checkout")
    parser.add_argument("--at", default="HEAD", metavar="REF")
    parser.add_argument("--main", metavar="REF", help="main's ref; defaults to origin/main, then main")
    parser.add_argument("--on-main", action="store_true", help="fail unless REF is on main's first-parent history")
    parser.add_argument("--static", action="store_true", help="check: skip resolving the Xcode build settings")
    parser.add_argument("--release", metavar="X.Y.Z", help="set: the anchor version of the new release line")
    arguments = parser.parse_args()
    try:
        if arguments.command == "check":
            VersionMetadata(arguments.repository_root).check(arguments.static)
            return 0
        if arguments.command == "set":
            return VersionMetadata(arguments.repository_root).open_release_line(arguments.release)

        placement = place(arguments.repository_root, arguments.at, arguments.main)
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
