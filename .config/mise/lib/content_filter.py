import json
from pathlib import Path

from content_filter_recipe import (  # noqa: F401
    CRATE, DEPLOYMENT_TARGETS, FAMILY_HOSTS, REPOSITORY, TARGETS, cargo, cargo_environment,
    compile_library, host_family, library_name, member, package, sha256)
from input_key import input_key

LOCK = f"{CRATE}/artifact.lock.json"
INPUTS = (
    f"{CRATE}/Cargo.toml",
    f"{CRATE}/Cargo.lock",
    f"{CRATE}/rust-toolchain.toml",
    f"{CRATE}/src",
    f"{CRATE}/include",
    ".config/mise/lib/content_filter_recipe.py",
)


def artifact_key(repo: Path = REPOSITORY) -> str:
    return input_key(repo, INPUTS, "content filter")


def release_tag(key: str) -> str:
    return f"content-filter-{key[:16]}"


def asset_name(key: str, family: str) -> str:
    return f"Crest-Content-Filter-{key[:16]}-{family}.zip"


def read_lock(repo: Path = REPOSITORY) -> dict:
    return {"key": json.loads((repo / LOCK).read_text())["key"]}


def checksum_name(key: str, family: str) -> str:
    return f"{asset_name(key, family)}.sha256"


def checksum_text(digest: str, archive: str) -> str:
    return f"{digest}  {archive}\n"
