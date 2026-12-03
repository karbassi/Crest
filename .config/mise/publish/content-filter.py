#!/usr/bin/env python3
"""Publish every family's content filter archive as the key's one release.

The `Content filter` workflow runs this in the merge queue and on main, after
each family's host ran `content_filter.py build` and the workflow attested the
archives. It publishes only when the sources hash to the lock's key and each
archive matches the `.sha256` manifest built beside it. Publishing is
idempotent: an archive already released under its key is never replaced, and
a release that names another key is refused. A draft an interrupted run left
is completed, its assets replaced by these.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parents[1] / "lib"), str(Path(__file__).resolve().parents[3] / "Scripts/control-plane")]
import content_filter  # noqa: E402
from repository import REPOSITORY  # noqa: E402


def run(*command, **kwargs):
    return subprocess.run(list(map(str, command)), check=True, text=True, **kwargs)


def verified_archives(folder: Path, key: str) -> list:
    """Every family's archive and manifest in `folder`, each archive checked against its manifest."""
    paths = []
    for family in sorted(content_filter.FAMILY_HOSTS):
        archive = folder / content_filter.asset_name(key, family)
        checksum = folder / content_filter.checksum_name(key, family)
        if not archive.is_file() or not checksum.is_file():
            raise SystemExit(f"No {archive.name} with its manifest in {folder}; build every family first")
        expected = content_filter.checksum_text(content_filter.sha256(archive), archive.name)
        if checksum.read_text(encoding="utf-8") != expected:
            raise SystemExit(f"{archive.name} does not match {checksum.name}")
        paths += [archive, checksum]
    return paths


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", type=Path,
                        default=content_filter.REPOSITORY / content_filter.CRATE / "target/artifact",
                        help="The folder holding every family's archive and manifest")
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", REPOSITORY))
    parser.add_argument("--dry-run", action="store_true", help="Verify without uploading")
    args = parser.parse_args()

    repo = content_filter.REPOSITORY
    key = content_filter.artifact_key(repo)
    if content_filter.read_lock(repo)["key"] != key:
        raise SystemExit(f"{content_filter.LOCK} names another key than the sources' {key[:16]}: "
                         "run content_filter.py lock and commit the lock")
    tag = content_filter.release_tag(key)
    paths = verified_archives(args.archives, key)

    existing = subprocess.run(["gh", "release", "view", tag, "--repo", args.repository, "--json", "assets,isDraft,body"],
                              capture_output=True, text=True)
    release = json.loads(existing.stdout) if existing.returncode == 0 else None
    if release and key not in release["body"]:
        raise SystemExit(f"{tag} names a different key; refusing to change it")
    held = {item["name"] for item in release["assets"]} if release else set()
    # A published release only ever gains what it lacks; a draft is replaced.
    missing = [path for path in paths if release is None or release["isDraft"] or path.name not in held]
    if release and not release["isDraft"] and not missing:
        print(f"{tag} is already published.")
        return
    print(f"Verified {', '.join(path.name for path in paths if path.suffix == '.zip')} for {tag}.")
    if args.dry_run:
        return

    commit = run("git", "-C", repo, "rev-parse", "HEAD", capture_output=True).stdout.strip()
    notes = ("Crest's content filter, Brave's adblock engine behind Crest's C interface, compiled for each platform "
             "family's runtimes for the native core to link; each family is one archive with its `.sha256` manifest "
             "and a build-provenance attestation from the Content filter workflow.\n\n"
             f"Content filter key `{key}`, computed by `.config/mise/lib/content_filter.py` over the crate and "
             f"its recipe at commit `{commit}`.")
    if release is None:
        run("gh", "release", "create", tag, "--repo", args.repository, "--target", commit, "--draft", "--prerelease",
            "--latest=false", "--title", f"Crest content filter {key[:16]}", "--notes", notes)
    run("gh", "release", "upload", tag, *missing, "--repo", args.repository, "--clobber")
    if release is None or release["isDraft"]:
        run("gh", "release", "edit", tag, "--repo", args.repository, "--draft=false", "--latest=false")
    print(f"Published {tag}.")


if __name__ == "__main__":
    main()
