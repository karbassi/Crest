#!/usr/bin/env python3
#MISE description="CI: print or advance a channel's release-note publication cursor"
#MISE hide=true
#MISE raw_args=true
"""Print a channel's release-note publication cursor, or advance it to the
newest entry and write the state. release_note_publication.py in
.config/mise/lib says what a cursor is."""

import argparse
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "lib"))
from crest_version import VersionError  # noqa: E402
from release_note_catalog import PUBLICATION_CHANNELS, CatalogValidationError, read_working_catalog  # noqa: E402
from release_note_publication import (  # noqa: E402
    advance_channel,
    effective_publication_state,
    read_optional,
    write_publication_state,
)


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("marker", "advance"))
    parser.add_argument("--repository-root", type=pathlib.Path, default=pathlib.Path.cwd())
    parser.add_argument("--state", type=pathlib.Path)
    parser.add_argument("--channel", choices=PUBLICATION_CHANNELS, required=True)
    parser.add_argument("--output", type=pathlib.Path)
    return parser.parse_args()


def main() -> int:
    arguments = parse_arguments()
    catalog = read_working_catalog(arguments.repository_root)
    state_contents, state_source = read_optional(arguments.state)
    state = effective_publication_state(catalog, state_contents, state_source)

    if arguments.command == "marker":
        if arguments.output is not None:
            raise CatalogValidationError("marker does not accept --output")
        print(state.channels[arguments.channel])
        return 0

    if arguments.output is None:
        raise CatalogValidationError("advance requires --output")
    advanced = advance_channel(catalog, state, arguments.channel)
    write_publication_state(arguments.output, advanced)
    print(advanced.channels[arguments.channel])
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (CatalogValidationError, VersionError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
