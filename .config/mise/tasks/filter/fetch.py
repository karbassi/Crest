#!/usr/bin/env python
#MISE description="Put the content filter library the core links for one runtime in place (MSBuild runs it)"
#MISE hide=true
#MISE raw_args=true
"""Put the content filter library the core links for one runtime in place.

The core's builds run this, so a checkout without Rust builds the core:

- For a published runtime it prints the static library Native AOT links. The
  prebuilt archive of the runtime's family for the lock's key is downloaded
  once, checked against the `.sha256` manifest published beside it and the
  build-provenance attestation the `Content filter` workflow made for it, and
  kept in the cache.
- For `host` it prints the dynamic library the core's tests load without
  Native AOT. On a Mac that library is linked from the verified macOS static
  library; elsewhere, such as CI's Linux runner or Windows, it is compiled from
  source.

When the crate's sources no longer match the lock, the key has no release yet,
or CREST_CONTENT_FILTER_FROM_SOURCE is 1, the library is compiled from source
instead, which needs Rust.

The attestation is checked with `gh attestation verify` whenever an
authenticated GitHub CLI is installed. Release builds set
CREST_CONTENT_FILTER_ATTESTATION=require, so one that cannot check it stops;
elsewhere, such as a contributor's Xcode build without `gh`, the manifest
alone is checked and a note says so.
"""
import argparse
import contextlib
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parents[2] / "lib"), str(Path(__file__).resolve().parents[4] / "Scripts/control-plane")]
import content_filter  # noqa: E402
from repository import REPOSITORY  # noqa: E402

DOWNLOADS = "https://github.com/{repository}/releases/download/{tag}/{asset}"
DOWNLOAD_ATTEMPTS = 5
# The workflow whose attestation an archive must carry, in its repository.
SIGNER_WORKFLOW = ".github/workflows/content-filter.yml"
# What the cache records for a family once its archive is verified.
VERIFIED = "verified.json"


class Unpublished(Exception):
    """The key's archive cannot be downloaded, as before the Content filter workflow publishes it."""


def verified(path: Path, digest: str) -> bool:
    return path.is_file() and content_filter.sha256(path) == digest


def download(url: str) -> bytes:
    """The file at `url`. A transfer the connection cuts short carries on from
    where it stopped, a few times at most."""
    data = b""
    failure = None
    for attempt in range(DOWNLOAD_ATTEMPTS):
        if attempt:
            print(f"Retrying the download after {failure}", file=sys.stderr)
            time.sleep(2 ** attempt)
        request = urllib.request.Request(url, headers={"Range": f"bytes={len(data)}-"} if data else {})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                # A server that ignores the range sends the whole file again.
                if response.status != 206:
                    data = b""
                data += response.read()
            return data
        except urllib.error.HTTPError as error:
            if error.code == 404:
                raise Unpublished(f"Cannot download {url}: {error}") from error
            failure = error
        except http.client.IncompleteRead as error:
            data += error.partial
            failure = error
        except (OSError, http.client.HTTPException) as error:
            failure = error
    raise Unpublished(f"Cannot download {url}: {failure}")


@contextlib.contextmanager
def exclusive(path: Path):
    """Holds `path` locked, since parallel builds of the app and its
    frameworks ask at the same time."""
    with path.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt
            stream.seek(0)
            while True:
                try:
                    msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
                    break
                except OSError:
                    continue
            try:
                yield
            finally:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX)
            yield


def attestation_required() -> bool:
    return os.environ.get("CREST_CONTENT_FILTER_ATTESTATION") == "require"


def check_attestation(archive: Path, repository: str):
    """Checks that the Content filter workflow of `repository` built `archive`."""
    gh = shutil.which("gh")
    signed_in = gh is not None and subprocess.run([gh, "auth", "status"], capture_output=True).returncode == 0
    if not signed_in:
        if attestation_required():
            raise SystemExit(f"Cannot check the attestation of {archive.name}: an authenticated GitHub CLI is needed")
        print(f"No authenticated GitHub CLI to check the attestation of {archive.name}; "
              "checked its published manifest only", file=sys.stderr)
        return
    result = subprocess.run([gh, "attestation", "verify", str(archive), "--repo", repository,
                             "--signer-workflow", f"{repository}/{SIGNER_WORKFLOW}"], capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(f"{archive.name} has no attestation from {repository}'s Content filter workflow:\n"
                         f"{(result.stderr or result.stdout).strip()}")


def unpack(key: str, family: str, folder: Path, repository: str):
    """Downloads the family's archive for `key`, checks it against its manifest
    and attestation, and keeps every member with the digests it had."""
    tag = content_filter.release_tag(key)
    asset = content_filter.asset_name(key, family)
    print(f"Downloading the content filter {asset}", file=sys.stderr)
    manifest = download(DOWNLOADS.format(repository=repository, tag=tag,
                                         asset=content_filter.checksum_name(key, family))).decode("utf-8")
    data = download(DOWNLOADS.format(repository=repository, tag=tag, asset=asset))
    digest = hashlib.sha256(data).hexdigest()
    if manifest != content_filter.checksum_text(digest, asset):
        raise SystemExit(f"{asset} does not match its published manifest")
    folder.mkdir(parents=True, exist_ok=True)
    archive = folder / asset
    archive.write_bytes(data)
    try:
        check_attestation(archive, repository)
    finally:
        archive.unlink()
    files = {}
    with zipfile.ZipFile(io.BytesIO(data)) as bundle:
        for name in bundle.namelist():
            contents = bundle.read(name)
            target = folder / name
            target.parent.mkdir(parents=True, exist_ok=True)
            pending = target.with_suffix(target.suffix + ".pending")
            pending.write_bytes(contents)
            pending.replace(target)
            files[name] = hashlib.sha256(contents).hexdigest()
    (folder / VERIFIED).write_text(json.dumps({"archive": digest, "files": files}, indent=2, sort_keys=True))


def published_library(runtime: str, cache: Path, repository: str) -> Path:
    key = content_filter.read_lock()["key"]
    family = content_filter.TARGETS[runtime][2]
    folder = cache / key[:16] / family
    library = folder / content_filter.member(runtime)
    record = folder / VERIFIED
    files = json.loads(record.read_text())["files"] if record.is_file() else {}
    if not files or not all(verified(folder / name, digest) for name, digest in files.items()):
        unpack(key, family, folder, repository)
    return library


def source_library(runtime: str) -> Path:
    target = content_filter.TARGETS[runtime][0] if runtime != "host" else None
    release = content_filter.compile_library(target)
    if runtime != "host":
        return release / content_filter.library_name(runtime)
    # Rust names a Windows DLL without the lib prefix.
    name = {"Darwin": "libcrest_content_filter.dylib", "Windows": "crest_content_filter.dll"}.get(
        platform.system(), "libcrest_content_filter.so")
    return release / name


def mac_test_library(static_library: Path, folder: Path) -> Path:
    """A dynamic library holding every export of the verified static one."""
    library = folder / "host/libcrest_content_filter.dylib"
    stamp = library.with_suffix(".source")
    if library.is_file() and stamp.is_file() and stamp.read_text() == content_filter.sha256(static_library):
        return library
    library.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["xcrun", "clang", "-dynamiclib", "-arch", "arm64",
                    f"-mmacosx-version-min={content_filter.DEPLOYMENT_TARGETS['MACOSX_DEPLOYMENT_TARGET']}",
                    f"-Wl,-force_load,{static_library}", "-install_name", "@rpath/libcrest_content_filter.dylib",
                    "-o", library], check=True)
    stamp.write_text(content_filter.sha256(static_library))
    return library


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runtime", required=True, choices=[*content_filter.TARGETS, "host"])
    parser.add_argument("--cache", type=Path, default=content_filter.REPOSITORY / "CrestCore/artifacts/content-filter",
                        help="Where downloaded archives are kept (default: CrestCore/artifacts/content-filter)")
    parser.add_argument("--repository", default=os.environ.get("CREST_CONTENT_FILTER_REPOSITORY", REPOSITORY),
                        help="The GitHub repository whose releases hold the archive "
                             f"(default: $CREST_CONTENT_FILTER_REPOSITORY, else {REPOSITORY})")
    parser.add_argument("--from-source", action="store_true",
                        default=os.environ.get("CREST_CONTENT_FILTER_FROM_SOURCE") == "1",
                        help="Compile the library from source, which needs Rust, instead of downloading it "
                             "(default: on when $CREST_CONTENT_FILTER_FROM_SOURCE is 1)")
    args = parser.parse_args()

    from_source = args.from_source
    if not from_source and content_filter.read_lock()["key"] != content_filter.artifact_key():
        if content_filter.cargo() is None:
            raise SystemExit(f"The content filter's sources differ from {content_filter.LOCK} and no Rust "
                             "toolchain is installed: install rustup, or run `content_filter.py lock` if the "
                             "lock is stale")
        print("The content filter's sources differ from the lock; compiling them", file=sys.stderr)
        from_source = True

    cache = args.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    with exclusive(cache / ".lock"):
        library = resolve(args.runtime, cache, args.repository, from_source)
    print(library)


def resolve(runtime: str, cache: Path, repository: str, from_source: bool) -> Path:
    try:
        return located(runtime, cache, repository, from_source)
    except Unpublished as error:
        if from_source or content_filter.cargo() is None:
            raise SystemExit(f"{error}\nThe content filter is not published yet; install rustup to compile it")
        print(f"{error}\nCompiling the content filter from source instead", file=sys.stderr)
        return located(runtime, cache, repository, True)


def located(runtime: str, cache: Path, repository: str, from_source: bool) -> Path:
    if from_source:
        library = source_library(runtime)
    elif runtime != "host":
        library = published_library(runtime, cache, repository)
    elif platform.system() == "Darwin" and platform.machine() == "arm64":
        static_library = published_library("osx-arm64", cache, repository)
        library = mac_test_library(static_library, static_library.parents[1])
    else:
        # No prebuilt library runs here; CI's Linux runner has Rust.
        library = source_library("host")
    if not library.is_file():
        raise SystemExit(f"No content filter library at {library}")
    return library


if __name__ == "__main__":
    main()
