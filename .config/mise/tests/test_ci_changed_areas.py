"""Protect which app builds a change runs, so a change never skips the build it can break."""
import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "tasks/ci/changed-areas.py"
spec = importlib.util.spec_from_file_location("ci_changed_areas", SCRIPT)
areas = importlib.util.module_from_spec(spec)
sys.modules["ci_changed_areas"] = areas
spec.loader.exec_module(areas)


def builds(*paths: str) -> dict[str, bool]:
    """The builds the change of `paths` runs, as the script prints them."""
    output = io.StringIO()
    with mock.patch.object(areas, "changed_paths", return_value=list(paths)), \
            contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()):
        areas.main()
    return {key: value == "true" for key, value in (line.split("=") for line in output.getvalue().split())}


class ChangedAreasTests(unittest.TestCase):
    def test_desktop_shell_change_builds_only_the_desktop(self):
        self.assertEqual(builds("CrestDesktop/ui/app/src/menus.ts", ".config/mise/tasks/package/windows.py"),
                         {"mac": False, "ios": False, "desktop": True})

    def test_apple_change_skips_the_desktop(self):
        self.assertEqual(builds("CrestMac/App/BrowserMacApplication.swift"), {"mac": True, "ios": False, "desktop": False})
        self.assertEqual(builds("CrestShared/Infrastructure/Core/CrestCore.swift"),
                         {"mac": True, "ios": True, "desktop": False})

    def test_core_change_builds_every_app(self):
        self.assertEqual(builds("CrestCore/src/CrestCore/Application/App/CrestApp.cs"),
                         {"mac": True, "ios": True, "desktop": True})

    def test_documentation_builds_nothing(self):
        self.assertEqual(builds("README.md", "Documentation/ARCHITECTURE.md"), {"mac": False, "ios": False, "desktop": False})

    def test_release_notes_alone_build_every_app(self):
        self.assertEqual(builds("Documentation/ReleaseNotes/changes/example.json"),
                         {"mac": True, "ios": True, "desktop": True})

    def test_unknown_change_builds_every_app(self):
        output = io.StringIO()
        with mock.patch.object(areas, "changed_paths", return_value=None), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()):
            areas.main()
        self.assertEqual(output.getvalue().split(), ["mac=true", "ios=true", "desktop=true"])


def feed(*items: tuple[int, str]) -> str:
    """A Windows feed offering each (build, installer name) item."""
    entries = "".join(
        f"<item><sparkle:version>{build}</sparkle:version>"
        f"<enclosure url='https://github.com/crest-browser/Crest/releases/download/t/{name}' /></item>"
        for build, name in items)
    return ("<rss xmlns:sparkle='http://www.andymatuschak.org/xml-namespaces/sparkle' version='2.0'>"
            f"<channel>{entries}</channel></rss>")


class WindowsReleaseTests(unittest.TestCase):
    """A Windows release publishes only when what Windows ships changed."""

    def test_windows_code_reaches_windows(self):
        for path in ("CrestDesktop/ui/app/src/menus.ts", "CrestCore/src/CrestCore/Application/App/CrestApp.cs",
                     "CrestEngines/Chromium/Layers/Windows/Overlay/chrome/app/theme/crest/BRANDING",
                     "CrestEngines/Chromium/Overlay/chrome/browser/ui/crest/crest_engine_page.cc",
                     ".github/workflows/windows-release.yml", ".config/mise/tasks/package/windows.py"):
            self.assertTrue(areas.reaches_windows([path]), path)

    def test_apple_documentation_and_version_changes_skip_windows(self):
        self.assertFalse(areas.reaches_windows([
            "CrestMac/App/BrowserMacApplication.swift", "CrestShared/Infrastructure/Core/CrestCore.swift",
            "CrestEngines/Chromium/Apple/CrestChromiumHost.h", "Crest.xcodeproj/project.pbxproj",
            ".github/workflows/release-publish.yml", "Documentation/ARCHITECTURE.md",
            "Documentation/ReleaseNotes/changes/example.json", "Config/Version.xcconfig", "README.md",
        ]))

    def test_the_feed_names_its_newest_builds_commit(self):
        self.assertEqual(areas.published_windows_commit(feed(
            (1778, "Installer-Crest-0.11.92-development-2026-11-27-1a2b3c4-windows-x64.exe"),
            (1781, "Installer-Crest-0.11.93-development-2026-11-28-5d6e7f8-windows-x64.exe"),
        )), "5d6e7f8")
        self.assertIsNone(areas.published_windows_commit(feed()))
        self.assertIsNone(areas.published_windows_commit("not a feed"))

    def test_a_missing_or_unreadable_feed_publishes(self):
        self.assertTrue(areas.windows_release("does-not-exist.xml"))
        with mock.patch("builtins.open", mock.mock_open(read_data=feed((1781, "Crest-Setup.exe")))):
            self.assertTrue(areas.windows_release("feed.xml"))

    def test_publishes_only_when_windows_code_changed_since_the_published_build(self):
        published = feed((1781, "Installer-Crest-0.11.93-development-2026-11-28-5d6e7f8-windows-x64.exe"))
        for changed, publishes in ((["CrestMac/App/BrowserMacApplication.swift"], False),
                                   (["CrestDesktop/ui/app/src/menus.ts"], True), (None, True)):
            with mock.patch("builtins.open", mock.mock_open(read_data=published)), \
                    mock.patch.object(areas, "git", return_value=changed) as git:
                self.assertEqual(areas.windows_release("feed.xml"), publishes)
                git.assert_called_once_with("diff", "--name-only", "5d6e7f8", "HEAD")


if __name__ == "__main__":
    unittest.main()
