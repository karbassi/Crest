#!/usr/bin/env python3
"""Contracts for the guards around the App Store archive workflow."""

from __future__ import annotations

import os
import pathlib
import plistlib
import subprocess
import sys
import tempfile
import unittest

REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[3]
GUARD = REPOSITORY_ROOT / ".config/mise/tasks/release/app-store-archive.py"


class AppStoreArchiveTests(unittest.TestCase):
    def test_xcode_guard_accepts_submission_xcode_and_rejects_older_or_prerelease_builds(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            fake_bin = pathlib.Path(temporary_directory)
            fake_xcodebuild = fake_bin / "xcodebuild"
            for xcode_version, build_version, expected_error in (
                ("26.6", "17F113", "requires Xcode 27 or newer"),
                ("27.0", "27A266a", None),
                ("27.1", "27B42", None),
                ("27.0", "27A5228h", "beta or prerelease"),
                ("27.0", "27A266b", "beta or prerelease"),
            ):
                with self.subTest(build_version=build_version):
                    fake_xcodebuild.write_text(
                        "#!/bin/sh\nprintf 'Xcode %s\\nBuild version %s\\n'\n" % (xcode_version, build_version)
                    )
                    fake_xcodebuild.chmod(0o755)
                    result = subprocess.run(
                        [sys.executable, str(GUARD), "xcode"],
                        env=os.environ | {"PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}"},
                        capture_output=True, text=True, check=False,
                    )
                    if expected_error:
                        self.assertEqual(result.returncode, 64)
                        self.assertIn(expected_error, result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)

    def test_archive_guard_rejects_version_and_build_drift(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = pathlib.Path(temporary_directory)
            # A checkout one commit past its 0.5.25 anchor, which makes it 0.5.26.
            repository = root / "repository"
            (repository / "Config").mkdir(parents=True)
            (repository / "Config" / "Version.xcconfig").write_text("MARKETING_VERSION = 0.5.25\n")
            for arguments in (
                ["init", "--initial-branch=main"],
                ["config", "user.name", "Crest Tests"],
                ["config", "user.email", "crest-tests@example.invalid"],
                ["add", "Config"],
                ["commit", "-m", "Anchor"],
                ["commit", "--allow-empty", "-m", "Fix"],
            ):
                subprocess.run(["git", *arguments], cwd=repository, check=True, capture_output=True)

            # The iPhone app keeps Info.plist at its root, the Mac app in Contents.
            for platform, info_folder in (("ios", ""), ("macos", "Contents")):
                archive = root / f"{platform}.xcarchive"
                app = archive / "Products" / "Applications" / "Crest.app"
                (app / info_folder).mkdir(parents=True, exist_ok=True)
                with (archive / "Info.plist").open("wb") as stream:
                    plistlib.dump({"ApplicationProperties": {"ApplicationPath": "Applications/Crest.app"}}, stream)
                for identifier, version, build, expected_error in (
                    ("com.pauldavis.crest", "0.5.26", "1052", None),
                    ("com.pauldavis.crest", "0.5.25", "1052", "but this commit's version is 0.5.26"),
                    ("com.pauldavis.crest", "0.5.26", "1", "but this workflow assigned 1052"),
                    ("com.pauldavis.crest.mobile-native-core", "0.5.26", "1052", "expected com.pauldavis.crest"),
                ):
                    with self.subTest(platform=platform, identifier=identifier, version=version, build=build):
                        with (app / info_folder / "Info.plist").open("wb") as stream:
                            plistlib.dump({
                                "CFBundleIdentifier": identifier,
                                "CFBundleShortVersionString": version,
                                "CFBundleVersion": build,
                            }, stream)
                        result = subprocess.run(
                            [sys.executable, str(GUARD), "--repository-root", str(repository),
                             "archive", "--archive", str(archive), "--build", "1052"],
                            capture_output=True, text=True, check=False,
                        )
                        if expected_error:
                            self.assertEqual(result.returncode, 64)
                            self.assertIn(expected_error, result.stderr)
                        else:
                            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
