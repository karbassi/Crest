#!/usr/bin/env python3
# ADR 0005: the content filter's key hashes this file, so any edit to it needs a new archive
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tomllib
import zipfile

from input_key import repository_root

REPOSITORY = repository_root(__file__)
CRATE = "CrestCore/native/ContentFilter"
HEADER = "include/crest_content_filter.h"
TARGETS = {
    "osx-arm64": ("aarch64-apple-darwin", "MACOSX_DEPLOYMENT_TARGET", "apple"),
    "osx-x64": ("x86_64-apple-darwin", "MACOSX_DEPLOYMENT_TARGET", "apple"),
    "ios-arm64": ("aarch64-apple-ios", "IPHONEOS_DEPLOYMENT_TARGET", "apple"),
    "iossimulator-arm64": ("aarch64-apple-ios-sim", "IPHONEOS_DEPLOYMENT_TARGET", "apple"),
    "win-x64": ("x86_64-pc-windows-msvc", None, "windows"),
    "win-arm64": ("aarch64-pc-windows-msvc", None, "windows"),
    "linux-x64": ("x86_64-unknown-linux-gnu", None, "linux"),
}
FAMILY_HOSTS = {"apple": "Darwin", "windows": "Windows", "linux": "Linux"}
# ADR 0005: must match the minimum OS versions in project.yml
DEPLOYMENT_TARGETS = {
    "MACOSX_DEPLOYMENT_TARGET": "15.0",
    "IPHONEOS_DEPLOYMENT_TARGET": "26.1",
}
MEMBER_DATE = (1980, 1, 1, 0, 0, 0)


def host_family() -> str:
    for family, system in FAMILY_HOSTS.items():
        if platform.system() == system:
            return family
    raise SystemExit(f"No content filter family builds on {platform.system()}")


def runtimes(family: str) -> list:
    return [runtime for runtime, (_, _, owner) in TARGETS.items() if owner == family]


def library_name(runtime: str) -> str:
    return "crest_content_filter.lib" if TARGETS[runtime][2] == "windows" else "libcrest_content_filter.a"


def member(runtime: str) -> str:
    return f"{runtime}/{library_name(runtime)}"


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def toolchain(repo: Path = REPOSITORY) -> str:
    with (repo / CRATE / "rust-toolchain.toml").open("rb") as stream:
        return tomllib.load(stream)["toolchain"]["channel"]


def target_directory(repo: Path = REPOSITORY) -> Path:
    minimums = "-".join(f"{variable.split('_')[0].lower()}{version}"
                        for variable, version in sorted(DEPLOYMENT_TARGETS.items()))
    return repo / CRATE / "target" / minimums


def cargo_environment(repo: Path = REPOSITORY) -> dict:
    environment = dict(os.environ)
    cargo_home = Path(environment.get("CARGO_HOME", Path.home() / ".cargo"))
    environment["PATH"] = f"{cargo_home / 'bin'}{os.pathsep}{environment.get('PATH', '')}"
    environment["RUSTFLAGS"] = (f"--remap-path-prefix={cargo_home}=/cargo "
                                f"--remap-path-prefix={(repo / CRATE).resolve()}=/crest-content-filter")
    environment.update(DEPLOYMENT_TARGETS)
    environment["CARGO_TARGET_DIR"] = str(target_directory(repo))
    return environment


def cargo(repo: Path = REPOSITORY):
    return shutil.which("cargo", path=cargo_environment(repo)["PATH"])


def compile_library(target, repo: Path = REPOSITORY) -> Path:
    executable = cargo(repo)
    if executable is None:
        raise SystemExit("Building the content filter from source needs Rust: install rustup "
                         "(https://rustup.rs); the crate pins its toolchain")
    environment = cargo_environment(repo)
    crate = repo / CRATE
    # ADR 0005: newer rustup no longer installs a pinned toolchain on first use
    channel = toolchain(repo)
    subprocess.run(["rustup", "toolchain", "install", channel, "--profile", "minimal"],
                   cwd=crate, env=environment, check=True, stdout=subprocess.DEVNULL)
    if target:
        subprocess.run(["rustup", "target", "add", "--toolchain", channel, target],
                       cwd=crate, env=environment, check=True, stdout=subprocess.DEVNULL)
    command = [executable, "build", "--release", "--locked"] + (["--target", target] if target else [])
    subprocess.run(command, cwd=crate, env=environment, check=True)
    return target_directory(repo) / (target or "") / "release"


def package(repo: Path, archive: Path, family: str) -> dict:
    """Builds every library of `family` and packages them with the header as
    `archive`. Answers the archive's name and digest and each member's digest."""
    files = {HEADER: repo / CRATE / HEADER}
    for runtime in runtimes(family):
        files[member(runtime)] = compile_library(TARGETS[runtime][0], repo) / library_name(runtime)
    archive.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, MEMBER_DATE)
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            bundle.writestr(info, files[name].read_bytes())
    return {
        "archive": archive.name,
        "sha256": sha256(archive),
        "files": {name: sha256(path) for name, path in sorted(files.items())},
    }
