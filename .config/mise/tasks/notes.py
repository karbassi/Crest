#!/usr/bin/env python3
#MISE description="Validate the release notes: the working tree, a pull request against `--pull-request BASE`, or print the write-up `--added-write-up REF` adds"
#MISE raw_args=true
"""Validate Crest's release notes under Documentation/ReleaseNotes, and the
rule that a pull request changing the apps adds them. release_note_catalog.py
in .config/mise/lib says what they hold.

    mise run notes                         check the notes in the working tree
    mise run notes --pull-request BASE     check what HEAD changes since its merge base with BASE
    mise run notes --added-write-up REF    print the write-up REF adds to its first parent, if any
"""

from __future__ import annotations

import argparse
import pathlib
import sys
from typing import Optional

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "lib"))
from crest_version import VERSION_FILE_PATH, Version, VersionError  # noqa: E402
from release_note_catalog import (  # noqa: E402
    CATALOG_DIRECTORY,
    FRAGMENT_DIRECTORY,
    WRITE_UP_DIRECTORY,
    CatalogValidationError,
    NotesFile,
    documents_at,
    documents_in,
    file_at,
    git,
    notes_files,
)


# What a pull request may change without a release note: documentation,
# Markdown anywhere, the repository's own tooling, and the version file, which
# has its own rule. Everything else reaches the apps.
NOTE_FREE_FOLDERS = ("Documentation/", "HelpCenter/", ".github/", ".agents/", ".claude/", ".config/mise/")
# The scripts that build, package and publish the core and the engine, and
# the modules they share, shape what ships. The mise tasks that only run them
# are tooling.
NOTED_FOLDERS = (
    ".config/mise/publish/",
    ".config/mise/tasks/build/apple-core.py", ".config/mise/tasks/package/apple-core.py",
    ".config/mise/tasks/package/mac-core.py", ".config/mise/tasks/catalog/ublock-resources.py",
    ".config/mise/tasks/package/chromium-host.py", ".config/mise/tasks/engine/fork.py",
    ".config/mise/tasks/engine/install-runner.py", ".config/mise/tasks/engine/resolve-upstream.py",
    ".config/mise/tasks/filter/fetch.py", ".config/mise/lib/affected_prebuilts.py",
    ".config/mise/lib/chromium_engine.py", ".config/mise/lib/chromium_fork.py", ".config/mise/lib/content_filter.py",
    ".config/mise/lib/chromium_workspace.py", ".config/mise/lib/mac_core.py", ".config/mise/lib/repository.py",
    ".config/mise/lib/xcode-task.sh", ".config/mise/lib/input_key.py", ".config/mise/lib/content_filter_recipe.py",
    ".config/mise/tasks/engine/prepare.py", ".config/mise/tasks/engine/apply.py",
    ".config/mise/tasks/engine/configure.py", ".config/mise/tasks/engine/build.py", ".config/mise/tasks/filter.py", ".config/mise/tasks/engine/status.py",
)
NOTE_FREE_FILES = (VERSION_FILE_PATH, "LICENSE", "NOTICE")


def validate_working_tree(repository_root: pathlib.Path) -> list[NotesFile]:
    """The notes in the working tree, checked without git."""
    files = notes_files(documents_in(repository_root / CATALOG_DIRECTORY))
    version_file = repository_root / VERSION_FILE_PATH
    if version_file.is_file():
        anchor = Version.from_version_file(version_file.read_text(), VERSION_FILE_PATH)
        for file in files:
            if file.entries and file.named_version is not None and file.named_version > anchor:
                raise CatalogValidationError(
                    f"{CATALOG_DIRECTORY}/{file.path} adds entries to a version past {anchor}; "
                    f"new entries go in {CATALOG_DIRECTORY}/{FRAGMENT_DIRECTORY}/<slug>.json"
                )
    return files


def needs_note(path: str) -> bool:
    """Whether a change to `path` reaches the apps, so its pull request needs a release note."""
    if path in NOTE_FREE_FILES or path.endswith(".md"):
        return False
    if path.startswith(NOTED_FOLDERS):
        return True
    if path.startswith(NOTE_FREE_FOLDERS):
        return False
    return "/" in path or not path.startswith(".")


def validate_pull_request(repository_root: pathlib.Path, base: str, head: str = "HEAD") -> tuple[str, ...]:
    """The entries a pull request adds, after checking it follows the fragment rules.

    The pull request is what `head` changes since its merge base with `base`.
    """
    merge_base = git(repository_root, "merge-base", base, head)
    if merge_base.returncode != 0:
        raise CatalogValidationError(f"{head} shares no history with {base}")
    merge_base_sha = merge_base.stdout.strip()
    diff = git(repository_root, "diff", "--no-renames", "--name-only", merge_base_sha, head)
    if diff.returncode != 0:
        raise CatalogValidationError(f"cannot compare {head} with {base}: {diff.stderr.strip()}")
    changed = diff.stdout.splitlines()

    if VERSION_FILE_PATH in changed:
        before = file_at(repository_root, f"{merge_base_sha}:{VERSION_FILE_PATH}")
        after = file_at(repository_root, f"{head}:{VERSION_FILE_PATH}")
        if before is None or after is None:
            raise CatalogValidationError(f"pull requests keep {VERSION_FILE_PATH}")
        try:
            previous = Version.from_version_file(before, f"{base}:{VERSION_FILE_PATH}")
            proposed = Version.from_version_file(after, f"{head}:{VERSION_FILE_PATH}")
        except VersionError as error:
            raise CatalogValidationError(str(error)) from error
        if (proposed.major, proposed.minor) <= (previous.major, previous.minor):
            raise CatalogValidationError(
                f"{VERSION_FILE_PATH} changes only to open a new release line "
                f"(mise run version set --release); versions come from git, so leave it at {previous}"
            )

    before_files = {file.path: file for file in notes_files(documents_at(repository_root, merge_base_sha))}
    after_files = {file.path: file for file in notes_files(documents_at(repository_root, head))}

    changed_entries: dict[str, None] = {}
    for path, file in before_files.items():
        later_entries = after_files[path].entries if path in after_files else ()
        later = {entry.identifier: entry for entry in later_entries}
        changed_entries.update(
            (entry.identifier, None)
            for entry in file.entries
            if entry.identifier not in later or later[entry.identifier].content != entry.content
        )
        # Release order is as written, and the channels' cursors depend on it.
        existing = {entry.identifier for entry in file.entries}
        kept = [entry.identifier for entry in file.entries if entry.identifier in later]
        reordered = [entry.identifier for entry in later_entries if entry.identifier in existing]
        changed_entries.update((now, None) for now, then in zip(reordered, kept) if now != then)
    if changed_entries:
        raise CatalogValidationError(
            f"release-note entries on main never change, move or go away: {', '.join(changed_entries)}"
        )

    new_files = [path for path in after_files if path not in before_files]
    new_version_files = [
        path for path in new_files
        if not after_files[path].is_fragment and after_files[path].write_up is not None and not after_files[path].entries
    ]
    if new_version_files:
        raise CatalogValidationError(
            f"version files are history; a Stable write-up goes in {CATALOG_DIRECTORY}/{WRITE_UP_DIRECTORY}/<slug>.json "
            f"and takes the version of the commit that merges it: {', '.join(new_version_files)}"
        )
    new_write_ups = [path for path in new_files if after_files[path].is_stable_write_up]
    if len(new_write_ups) > 1:
        raise CatalogValidationError(
            f"a pull request publishes one Stable release, so it adds one write-up: {', '.join(new_write_ups)}"
        )

    added: list[str] = []
    misplaced: list[str] = []
    for path, file in after_files.items():
        earlier = {entry.identifier for entry in before_files[path].entries} if path in before_files else set()
        new = [entry.identifier for entry in file.entries if entry.identifier not in earlier]
        if file.is_fragment and path not in before_files:
            added.extend(new)
        else:
            misplaced.extend(new)
    if misplaced:
        raise CatalogValidationError(
            f"new entries go in a new fragment, {CATALOG_DIRECTORY}/{FRAGMENT_DIRECTORY}/<slug>.json, "
            f"not in a version file or an existing fragment: {', '.join(misplaced)}"
        )
    noted = [path for path in changed if needs_note(path)]
    if noted and not added:
        raise CatalogValidationError(
            f"this pull request changes the apps ({noted[0]}"
            + (f" and {len(noted) - 1} more" if len(noted) > 1 else "")
            + f"); add a fragment, {CATALOG_DIRECTORY}/{FRAGMENT_DIRECTORY}/<slug>.json, with its entries"
        )
    return tuple(added)


def added_write_up(repository_root: pathlib.Path, ref: str) -> Optional[str]:
    """The Stable write-up `ref` adds to its first parent, relative to the
    catalog directory; None when it adds none. It reads only `ref` and its
    parent, so a checkout two commits deep answers it.

    The release workflow publishes a merge commit that adds one as Stable.
    """
    parent = git(repository_root, "rev-parse", "--verify", "--quiet", f"{ref}^1")
    if parent.returncode != 0:
        return None
    diff = git(
        repository_root,
        "diff",
        "--no-renames",
        "--diff-filter=A",
        "--name-only",
        parent.stdout.strip(),
        ref,
        "--",
        f"{CATALOG_DIRECTORY}/{WRITE_UP_DIRECTORY}/",
    )
    if diff.returncode != 0:
        raise CatalogValidationError(f"cannot compare {ref} with its first parent: {diff.stderr.strip()}")
    prefix = f"{CATALOG_DIRECTORY}/"
    added = [path[len(prefix) :] for path in diff.stdout.splitlines()]
    if not added:
        return None
    if len(added) > 1:
        raise CatalogValidationError(f"{ref} adds more than one Stable write-up: {', '.join(added)}")
    return added[0]


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repository-root", type=pathlib.Path, default=pathlib.Path.cwd())
    parser.add_argument("--pull-request", metavar="BASE", help="check what HEAD changes since its merge base with BASE")
    parser.add_argument("--head", default="HEAD", help="the pull request's commit (default HEAD)")
    parser.add_argument(
        "--added-write-up", metavar="REF", help="print the Stable write-up REF adds to its first parent, if any"
    )
    return parser.parse_args()


def main() -> int:
    arguments = parse_arguments()
    try:
        if arguments.added_write_up:
            path = added_write_up(arguments.repository_root, arguments.added_write_up)
            if path is not None:
                print(f"{CATALOG_DIRECTORY}/{path}")
            return 0
        if arguments.pull_request:
            added = validate_pull_request(arguments.repository_root, arguments.pull_request, arguments.head)
            if added:
                print(f"Validated the pull request's release notes: {', '.join(added)}")
            else:
                print("Validated the pull request: it changes neither the apps nor their release notes.")
            return 0

        files = validate_working_tree(arguments.repository_root)
        fragments = [file for file in files if file.is_fragment]
        entries = sum(len(file.entries) for file in files)
        print(
            f"Validated {entries} release-note entries "
            f"in {len(files) - len(fragments)} version files and {len(fragments)} fragments."
        )
        return 0
    except (CatalogValidationError, VersionError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
