#!/usr/bin/env python
#MISE description="The content filter: `key`, `lock [--check]`, `build [--family F]`, `published`, `affected [--base REF]` or `notices`"
#MISE raw_args=true
"""The content filter's command line; content_filter.py in .config/mise/lib says
what the filter is, and how its key and archives work."""

import argparse
import os
from pathlib import Path
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parent.parent / "lib"), str(Path(__file__).resolve().parents[3] / "Scripts/control-plane")]
import affected_prebuilts  # noqa: E402
import repository  # noqa: E402
import content_filter  # noqa: E402
from content_filter import (  # noqa: E402
    CRATE, FAMILY_HOSTS, LOCK, NOTICES, REPOSITORY, artifact_key, asset_name, build, crates, host_family, notices,
    published, read_lock, release_tag, write_lock)


def main():
    parser = argparse.ArgumentParser(description=content_filter.__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for field in ("key", "tag", "asset"):
        commands.add_parser(field)
    lock_command = commands.add_parser("lock", help=f"Write the sources' key to {LOCK}")
    lock_command.add_argument("--check", action="store_true", help="Fail when the lock names another key")
    build_command = commands.add_parser("build", help="Build one family's archive and manifest from source")
    build_command.add_argument("--output", type=Path,
                               help="Where the archive goes (default: the crate's target/artifact)")
    build_command.add_argument("--family", choices=sorted(FAMILY_HOSTS),
                               help="The family to build (default: this machine's)")
    commands.add_parser("notices", help=f"Rewrite {NOTICES} from the crates Cargo.lock resolves")
    affected_command = commands.add_parser("affected", help="Say whether the branch needs a new filter published")
    affected_command.add_argument("--base", default="origin/main",
                                  help="The branch the change merges into (default: origin/main)")
    published_command = commands.add_parser("published", help="Say whether the locked key is released")
    published_command.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", repository.REPOSITORY))
    published_command.add_argument("--require", action="store_true", help="Fail when it is not")
    published_command.add_argument("--state", action="store_true",
                                   help="Print only `published` or `missing`, for a workflow to read")
    args = parser.parse_args()

    if args.command == "affected":
        affected_prebuilts.content(args.base)
        return
    if args.command == "notices":
        (REPOSITORY / NOTICES).write_text(notices())
        print(f"Wrote {NOTICES} for {len(crates())} crates.")
        return
    if args.command == "published":
        key = read_lock()["key"]
        ready = published(args.repository, key)
        if args.state:
            print("published" if ready else "missing")
        else:
            print(f"{release_tag(key)}: {'published' if ready else 'not published'}")
        if args.require and not ready:
            raise SystemExit("The Content filter workflow publishes it in the merge queue, or once the change "
                             "reaches main")
        return
    if args.command == "lock":
        key, locked = artifact_key(), read_lock()["key"]
        if not args.check:
            write_lock(key)
            print(f"{LOCK} names {key[:16]}.")
        elif locked != key:
            raise SystemExit(f"{LOCK} names key {locked[:16]}, but the sources hash to {key[:16]}: run "
                             "`mise run filter lock` and commit the lock")
        else:
            print(f"{LOCK} names the sources' key, {key[:16]}.")
        return

    if args.command in ("key", "tag", "asset"):
        key = artifact_key()
        print({"key": key, "tag": release_tag(key), "asset": asset_name(key, host_family())}[args.command])
        return
    family = args.family or host_family()
    output = args.output or REPOSITORY / CRATE / "target/artifact"
    entry = build(REPOSITORY, output, family)
    print(f"Built {entry['archive']} (sha256 {entry['sha256']}) in {output}.")


if __name__ == "__main__":
    main()
