"""Require a complete published engine matching the full input key."""
import json
from pathlib import Path
import subprocess

import sys
# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[3] / "Scripts/control-plane")]
import chromium_engine
from repository import REPOSITORY  # noqa: F401 (chromium_fork reads it here)


def release_ready(release, key, host=chromium_engine.MAC):
    if release is None or release.get("draft"):
        return False
    asset = chromium_engine.asset_name(key, host)
    names = {item["name"] for item in release.get("assets", [])
             if item.get("state") == "uploaded" and item.get("size", 0) > 0}
    if key not in (release.get("body") or "") or not {asset, f"{asset}.sha256"} <= names:
        raise ValueError("Published engine is incomplete or has a different full input key; refusing to replace it")
    return True


def published_release(repository, key, host=chromium_engine.MAC):
    result = subprocess.run(["gh", "api", f"repos/{repository}/releases/tags/{chromium_engine.release_tag(key, host)}"],
                            capture_output=True, text=True)
    if result.returncode:
        if "(HTTP 404)" in result.stderr:
            return None
        raise RuntimeError(f"Cannot inspect the engine release: {result.stderr.strip()}")
    return json.loads(result.stdout)
