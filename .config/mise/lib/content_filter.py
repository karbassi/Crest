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
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
    ".config/mise/lib/content_filter_recipe.py",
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
