#!/usr/bin/env python3
"""Behavioral coverage for release-note publication and export."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest


REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[3]


def load_script_module(name: str, filename: str):
    path = REPOSITORY_ROOT / filename
    specification = importlib.util.spec_from_file_location(name, path)
    if specification is None or specification.loader is None:
        raise RuntimeError(f"Unable to load {path}")
    module = importlib.util.module_from_spec(specification)
    # Dataclasses look their module up while it loads.
    sys.modules[name] = module
    specification.loader.exec_module(module)
    return module


class ReleaseNotePublicationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog_module = load_script_module("release_note_catalog", ".config/mise/lib/release_note_catalog.py")
        cls.publication = load_script_module("release_note_publication", ".config/mise/lib/release_note_publication.py",
        )

    def catalog(self):
        return self.catalog_module.assemble(
            [
                (
                    "0.1/0.1.1.json",
                    json.dumps(
                        {
                            "entries": [
                                {"id": "stable-boundary", "category": "internal", "message": "Stable boundary"},
                                {"id": "development-boundary", "category": "internal", "message": "Development boundary"},
                                {"id": "nightly-boundary", "category": "internal", "message": "Nightly boundary"},
                            ]
                        }
                    ),
                ),
                (
                    "0.1/0.1.2.json",
                    json.dumps({"entries": [{"id": "new-change", "category": "new", "message": "Open a second page"}]}),
                ),
            ]
        )

    def state_contents(self, **channels: str) -> str:
        return json.dumps(
            {
                "schemaVersion": 1,
                "channels": {
                    "stable": "stable-boundary",
                    "development": "development-boundary",
                    "nightly": "nightly-boundary",
                }
                | channels,
            }
        )

    def test_each_channel_advances_without_consuming_the_other_channels(self) -> None:
        catalog = self.catalog()
        state = self.publication.effective_publication_state(catalog, self.state_contents())

        advanced = self.publication.advance_channel(catalog, state, "nightly")

        self.assertEqual(advanced.channels["nightly"], "new-change")
        self.assertEqual(advanced.channels["development"], "development-boundary")
        self.assertEqual(advanced.channels["stable"], "stable-boundary")

    def test_state_rejects_a_cursor_that_is_not_in_the_catalog(self) -> None:
        with self.assertRaisesRegex(ValueError, "missing-entry"):
            self.publication.parse_publication_state(
                self.state_contents(development="missing-entry"),
                "state",
                self.catalog(),
            )

    def test_windows_history_uses_published_installers_and_filters_notes(self) -> None:
        exporter = load_script_module("export_release_history", ".config/mise/tasks/release/history.py")
        with tempfile.TemporaryDirectory() as temporary:
            repository = pathlib.Path(temporary)

            def git(*arguments: str) -> None:
                subprocess.run(["git", *arguments], cwd=repository, check=True, capture_output=True)

            git("init", "-b", "main")
            git("config", "user.name", "Test")
            git("config", "user.email", "test@example.invalid")
            notes = repository / "Documentation/ReleaseNotes/0.1"
            notes.mkdir(parents=True)
            (notes / "0.1.1.json").write_text(json.dumps({"entries": [
                {"id": "shared-change", "category": "new", "message": "Shared change"},
                {"id": "windows-change", "category": "fixed", "message": "Windows change", "platforms": ["windows"]},
                {"id": "mac-change", "category": "new", "message": "Mac change", "platforms": ["mac"]},
                {"id": "internal-change", "category": "internal", "message": "Internal change"},
            ]}))
            git("add", ".")
            git("commit", "-m", "Add release notes")
            git("tag", "development-0.1.3-2024-01-03-3")
            self.assertEqual([], exporter.release_history(repository)["platforms"]["windows"]["channels"]["development"])

            git("switch", "-c", "updates")
            feed = repository / "appcast-development-windows.xml"
            # Each publication replaces the newest-only feed. A rerun of a
            # version keeps a single page dated to the first publication.
            for patch, date in [(1, "Mon, 01"), (2, "Tue, 02"), (2, "Wed, 03")]:
                feed.write_text(f"""<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
                  <channel><item>
                    <pubDate>{date} Jan 2024 12:00:00 GMT</pubDate>
                    <sparkle:shortVersionString>0.1.{patch}</sparkle:shortVersionString>
                    <sparkle:channel>development</sparkle:channel>
                    <enclosure sparkle:os="windows" sparkle:edSignature="fixture" />
                  </item></channel>
                </rss>""")
                git("add", feed.name)
                git("commit", "-m", f"Publish {patch} on {date}")
            git("update-ref", "refs/remotes/origin/updates", "HEAD")
            git("switch", "main")

            history = exporter.release_history(repository)["platforms"]
            windows = history["windows"]
            self.assertEqual(
                [("0.1.2", "2024-01-02", []), ("0.1.1", "2024-01-01", ["0.1.1"])],
                [(release["version"], release["date"], release["covers"]) for release in windows["channels"]["development"]],
            )
            self.assertEqual(["shared-change", "windows-change"], [note["id"] for note in windows["notes"]["0.1.1"]])
            self.assertEqual(["0.1.3"], [release["version"] for release in history["mac"]["channels"]["development"]])


if __name__ == "__main__":
    unittest.main()
