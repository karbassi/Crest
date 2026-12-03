"""Identify, build and package the prebuilt content filter the core links.

The content filter is Brave's adblock engine behind Crest's C interface,
compiled from CrestCore/native/ContentFilter. Contributors and release builds
download it prebuilt, so none of them needs Rust. The key hashes everything
compiled into it: the crate and its lock file, the pinned toolchain and the
build recipe, `content_filter_recipe.py`. This file, the key, the lock and the
command line, is not hashed, so editing it needs no new archive.

The lock names only the key, which `lock` rewrites. The `Content filter`
workflow builds every family's archive on hosted runners and publishes them as
the key's one release, each with a `.sha256` manifest and a build-provenance
attestation, so no maintainer builds or uploads it by hand. Builds that
download an archive check it against both.

Each platform family (Apple, Windows, Linux) has an archive of its own under
the same key, built on that family's own host: a Mac cannot link MSVC
libraries and Windows cannot build Apple ones. `build` builds the family of
the machine it runs on.

It runs under the Python 3.9 that Xcode's build phases find.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[3] / "Scripts/control-plane")]
import repository  # noqa: E402
from content_filter_recipe import (  # noqa: E402,F401
    CRATE, DEPLOYMENT_TARGETS, FAMILY_HOSTS, HEADER, MEMBER_DATE, REPOSITORY, TARGETS, cargo, cargo_environment,
    compile_library, host_family, library_name, member, package, runtimes, sha256, target_directory, toolchain)
from input_key import input_key, location  # noqa: E402

LOCK = f"{CRATE}/artifact.lock.json"
# Everything compiled into the content filter, by name.
INPUT_NAMES = (
    f"{CRATE}/Cargo.toml",
    f"{CRATE}/Cargo.lock",
    f"{CRATE}/rust-toolchain.toml",
    f"{CRATE}/src",
    f"{CRATE}/include",
    "Scripts/control-plane/content_filter_recipe.py",
)
# Where an input lives now when it has moved since it became an input, by its
# name. The key hashes each input under its name, so a move adds an entry here
# and the key, and the archive published under it, stays as it was.
MOVED_INPUTS = {}
# Where each input lives now, which the core's Xcode build watches.
INPUTS = tuple(location(name, MOVED_INPUTS) for name in INPUT_NAMES)


def artifact_key(repo: Path = REPOSITORY) -> str:
    return input_key(repo, INPUT_NAMES, MOVED_INPUTS, "content filter")


def release_tag(key: str) -> str:
    return f"content-filter-{key[:16]}"


def asset_name(key: str, family: str) -> str:
    return f"Crest-Content-Filter-{key[:16]}-{family}.zip"


def read_lock(repo: Path = REPOSITORY) -> dict:
    """The lock: the key the committed sources hash to. A lock from before the
    workflow published the filter also listed each archive's digests, which
    nothing reads now."""
    return {"key": json.loads((repo / LOCK).read_text())["key"]}


def checksum_name(key: str, family: str) -> str:
    """The `.sha256` manifest published beside the family's archive."""
    return f"{asset_name(key, family)}.sha256"


def checksum_text(digest: str, archive: str) -> str:
    return f"{digest}  {archive}\n"


def build(repo: Path, output: Path, family: str) -> dict:
    """Builds every library of `family` into its archive in `output`, beside
    the archive's `.sha256` manifest. Answers what the archive holds."""
    key = artifact_key(repo)
    entry = package(repo, output / asset_name(key, family), family)
    # Path.write_text takes no newline before Python 3.10.
    with (output / checksum_name(key, family)).open("w", encoding="utf-8", newline="\n") as stream:
        stream.write(checksum_text(entry["sha256"], entry["archive"]))
    return entry


def write_lock(key: str, repo: Path = REPOSITORY):
    with (repo / LOCK).open("w", encoding="utf-8", newline="\n") as stream:
        stream.write(json.dumps({"key": key}, indent=2) + "\n")


NOTICES = "ThirdParty/ContentFilter-LICENSES.txt"
LICENSE_FILES = ("LICENSE", "LICENCE", "COPYING", "UNLICENSE")


def crates(repo: Path = REPOSITORY) -> list:
    """Every crate Cargo.lock resolves, other than Crest's own, as (name, version)."""
    text = (repo / CRATE / "Cargo.lock").read_text()
    found = re.findall(r'^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"', text, re.MULTILINE)
    return sorted((name, version) for name, version in found if name != "crest-content-filter")


def notices(repo: Path = REPOSITORY) -> str:
    """The license texts of every crate the content filter is built from,
    each distinct text once with the crates it covers. A crate that ships no
    license file is covered by its declared license's standard text."""
    metadata = json.loads(subprocess.run([cargo(repo), "metadata", "--format-version", "1", "--locked"],
                                         cwd=repo / CRATE, env=cargo_environment(repo), check=True,
                                         capture_output=True, text=True).stdout)
    packages = {(package["name"], package["version"]): package for package in metadata["packages"]}
    texts, standard = {}, {}
    for name, version in crates(repo):
        package = packages[(name, version)]
        folder = Path(package["manifest_path"]).parent
        files = sorted(path for path in folder.iterdir() if path.name.upper().startswith(LICENSE_FILES))
        for path in files:
            text = path.read_text(errors="replace").strip()
            texts.setdefault(text, []).append(f"{name} {version} ({package['license']})")
            if path.name.upper() in ("LICENSE-APACHE", "LICENSE-MIT"):
                standard.setdefault(path.name.upper(), text)
        if not files:
            texts.setdefault(("missing", name, version, package["license"], ", ".join(package["authors"])), [])
    sections = []
    for text, covered in texts.items():
        if isinstance(text, tuple):
            _, name, version, license_name, authors = text
            body = standard["LICENSE-APACHE" if "Apache" in license_name else "LICENSE-MIT"]
            # The borrowed text's copyright lines name another crate's authors.
            lines = [line for line in body.splitlines() if not line.startswith("Copyright ")]
            if "Apache" not in license_name:
                lines.insert(lines.index("") + 1 if "" in lines else 0, f"Copyright (c) {authors}")
            body = "\n".join(lines)
            sections.append(f"{name} {version} ({license_name}) ships no license file; its authors, "
                            f"{authors}, publish it under {license_name}:\n\n{body}")
        else:
            sections.append("Applies to " + ", ".join(covered) + ":\n\n" + text)
    heading = ("Crest's content filter (CrestCore/native/ContentFilter) is built from Brave's adblock engine and "
               "the Rust crates below, each under the license that follows its name.")
    return heading + "\n\n" + ("\n\n" + "=" * 78 + "\n\n").join(sections) + "\n"


def published(repository: str, key: str) -> bool:
    """Whether every family's archive and manifest is released under `key`."""
    result = subprocess.run(["gh", "api", f"repos/{repository}/releases/tags/{release_tag(key)}"],
                            capture_output=True, text=True)
    if result.returncode:
        if "(HTTP 404)" in result.stderr:
            return False
        raise SystemExit(f"Cannot inspect the content filter release: {result.stderr.strip()}")
    release = json.loads(result.stdout)
    names = {item["name"] for item in release.get("assets", []) if item.get("state") == "uploaded"}
    expected = {name for family in FAMILY_HOSTS for name in (asset_name(key, family), checksum_name(key, family))}
    return not release.get("draft") and key in (release.get("body") or "") and expected <= names


def main():
    parser = argparse.ArgumentParser(description=__doc__)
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
    published_command = commands.add_parser("published", help="Say whether the locked key is released")
    published_command.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", repository.REPOSITORY))
    published_command.add_argument("--require", action="store_true", help="Fail when it is not")
    published_command.add_argument("--state", action="store_true",
                                   help="Print only `published` or `missing`, for a workflow to read")
    args = parser.parse_args()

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
                             "`python .config/mise/lib/content_filter.py lock` and commit the lock")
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
