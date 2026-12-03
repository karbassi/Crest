#!/usr/bin/env python3
#MISE description="Validate the release notes: the working tree, a pull request against `--pull-request BASE`, or print the write-up `--added-write-up REF` adds"
#MISE raw_args=true
"""Validate Crest's release notes under Documentation/ReleaseNotes.
release_note_catalog.py in .config/mise/lib says what they hold.

    mise run notes                         check the notes in the working tree
    mise run notes --pull-request BASE     check what HEAD changes since its merge base with BASE
    mise run notes --added-write-up REF    print the write-up REF adds to its first parent, if any
"""

import argparse
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "lib"))
from crest_version import VersionError  # noqa: E402
from release_note_catalog import (  # noqa: E402
    CATALOG_DIRECTORY,
    CatalogValidationError,
    added_write_up,
    validate_pull_request,
    validate_working_tree,
)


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
