#!/usr/bin/env python
#MISE description="CI: tag the iOS version live on the App Store as ios-v<version>"
#MISE hide=true
#MISE raw_args=true
"""Tag the iPhone and iPad version live on the App Store as `ios-v<version>`.

The **Tag App Store release** workflow runs this on a schedule. It asks the
App Store Connect API which iOS version of com.pauldavis.crest is ready for
distribution, finds the commit on main that carries that version (every commit
on main has its own, `.config/mise/lib/crest_version.py`), and pushes an annotated
`ios-v<version>` tag at it, which the product site lists under App Store. A
tag already at that commit is left as it is; one at another commit stops it.

    tag-app-store.py [--dry-run] [--main REF]

It reads the API key from APP_STORE_CONNECT_API_KEY_ID,
APP_STORE_CONNECT_API_ISSUER_ID and APP_STORE_CONNECT_API_PRIVATE_KEY_BASE64,
and prints `tagged=true|false` to $GITHUB_OUTPUT.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from typing import Optional

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(pathlib.Path(__file__).resolve().parents[2] / "lib"), str(pathlib.Path(__file__).resolve().parents[4] / "Scripts/control-plane")]
from crest_version import Version, VersionError, VersionHistory, main_ref  # noqa: E402

REPOSITORY_ROOT = pathlib.Path(__file__).resolve().parents[4]
BUNDLE_IDENTIFIER = "com.pauldavis.crest"
API = "https://api.appstoreconnect.apple.com/v1"
# The states of a version people can download: appVersionState, and the older
# appStoreState App Store Connect still reports beside it.
LIVE_STATES = frozenset({"READY_FOR_DISTRIBUTION", "READY_FOR_SALE"})
TAG_PREFIX = "ios-v"


class TagError(Exception):
    pass


# MARK: - App Store Connect


def raw_signature(der: bytes) -> bytes:
    """The 64-byte r||s signature a JWT carries, from OpenSSL's DER encoding."""
    def integer(offset: int) -> tuple[bytes, int]:
        if der[offset] != 0x02:
            raise TagError("OpenSSL returned a malformed signature")
        length = der[offset + 1]
        value = der[offset + 2 : offset + 2 + length]
        return value.lstrip(b"\0").rjust(32, b"\0"), offset + 2 + length

    if der[0] != 0x30:
        raise TagError("OpenSSL returned a malformed signature")
    offset = 3 if der[1] & 0x80 else 2
    r, offset = integer(offset)
    s, _ = integer(offset)
    if len(r) != 32 or len(s) != 32:
        raise TagError("OpenSSL returned a malformed signature")
    return r + s


def encoded(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def token(key_id: str, issuer: str, private_key: bytes, now: Optional[int] = None) -> str:
    """An ES256 token for the App Store Connect API, valid for ten minutes."""
    now = int(time.time()) if now is None else now
    header = encoded(json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}).encode())
    claims = encoded(json.dumps({"iss": issuer, "iat": now, "exp": now + 600, "aud": "appstoreconnect-v1"}).encode())
    signing_input = f"{header}.{claims}".encode()
    with tempfile.TemporaryDirectory(prefix="crest-app-store-key-") as temporary:
        key_path = pathlib.Path(temporary) / "key.p8"
        key_path.write_bytes(private_key)
        key_path.chmod(0o600)
        der = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key_path)],
                             input=signing_input, capture_output=True, check=True).stdout
    return f"{header}.{claims}.{encoded(raw_signature(der))}"


def get(path: str, bearer: str, query: dict[str, str]) -> dict:
    url = f"{API}/{path}?{urllib.parse.urlencode(query)}"
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {bearer}"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def live_version(versions: dict) -> Optional[str]:
    """The version string of the iOS version ready for distribution in an
    appStoreVersions response, or None while none is."""
    for version in versions.get("data", []):
        attributes = version.get("attributes", {})
        state = attributes.get("appVersionState") or attributes.get("appStoreState")
        if attributes.get("platform") == "IOS" and state in LIVE_STATES:
            return attributes["versionString"]
    return None


def fetch_live_version() -> Optional[str]:
    try:
        key_id = os.environ["APP_STORE_CONNECT_API_KEY_ID"]
        issuer = os.environ["APP_STORE_CONNECT_API_ISSUER_ID"]
        private_key = base64.b64decode(os.environ["APP_STORE_CONNECT_API_PRIVATE_KEY_BASE64"])
    except KeyError as missing:
        raise TagError(f"Set {missing.args[0]} to read App Store Connect") from None
    bearer = token(key_id, issuer, private_key)
    apps = get("apps", bearer, {"filter[bundleId]": BUNDLE_IDENTIFIER, "fields[apps]": "bundleId"})["data"]
    app = next((app for app in apps if app["attributes"]["bundleId"] == BUNDLE_IDENTIFIER), None)
    if app is None:
        raise TagError(f"App Store Connect has no app {BUNDLE_IDENTIFIER}")
    versions = get(f"apps/{app['id']}/appStoreVersions", bearer, {
        "filter[platform]": "IOS", "limit": "50",
        "fields[appStoreVersions]": "platform,versionString,appVersionState,appStoreState",
    })
    return live_version(versions)


# MARK: - Tagging


def git(*arguments: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", "-C", str(REPOSITORY_ROOT), *arguments], capture_output=True, text=True, check=check)


def version_commit(repository_root: pathlib.Path, version: str, main: Optional[str] = None) -> str:
    """The commit on main's first-parent history that carries `version`."""
    tip = main_ref(repository_root, main)
    if tip is None:
        raise TagError("No main ref to find the version on; fetch origin/main")
    wanted = Version.parse(version)
    commit = next((commit for commit in VersionHistory.read(repository_root, tip).commits
                   if commit.version == wanted), None)
    if commit is None:
        raise TagError(f"No commit on main carries {version}")
    return commit.sha


def tag_release(version: str, commit: str, dry_run: bool) -> bool:
    """Tags `commit` as the App Store's `version`. Answers whether it pushed a new tag."""
    tag = f"{TAG_PREFIX}{version}"
    existing = git("rev-parse", "-q", "--verify", f"refs/tags/{tag}^{{commit}}", check=False).stdout.strip()
    if existing == commit:
        print(f"{tag} already names {commit[:12]}.")
        return False
    if existing:
        raise TagError(f"{tag} names {existing[:12]}, but {version} is {commit[:12]} on main")
    print(f"Tagging {commit[:12]} as {tag}{' (dry run)' if dry_run else ''}.")
    if dry_run:
        return False
    git("tag", "-a", tag, commit, "-m", f"Crest {version} for iPhone and iPad on the App Store")
    git("push", "origin", f"refs/tags/{tag}")
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dry-run", action="store_true", help="Find the version and commit without tagging")
    parser.add_argument("--main", metavar="REF", help="main's ref; defaults to origin/main, then main")
    arguments = parser.parse_args()
    tagged = False
    try:
        version = fetch_live_version()
        if version is None:
            print("No iOS version is ready for distribution.")
        else:
            tagged = tag_release(version, version_commit(REPOSITORY_ROOT, version, arguments.main), arguments.dry_run)
    except (TagError, VersionError, subprocess.CalledProcessError, OSError) as error:
        detail = getattr(error, "stderr", None) or error
        print(f"error: {detail}", file=sys.stderr)
        return 1
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as stream:
            stream.write(f"tagged={str(tagged).lower()}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
