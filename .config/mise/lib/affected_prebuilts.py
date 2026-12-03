#!/usr/bin/env python3
"""Say which prebuilt artifacts a change needs a maintainer to publish.

Each host's Chromium engine and the content filter are published once per key.
This compares every key where the branch left its base (the merge base of
`--base` and HEAD) with the checkout's, so a pull request can name the
engines and content filter families its merge needs. A key that did not change
is already published with the base. The base's keys come from the base's own
scripts, since a later checkout may key its inputs another way.
"""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

import chromium_engine

REPO = chromium_engine.REPO
# An earlier base keeps the engine scripts where they were then.
SCRIPTS = (".config/mise/lib", "Scripts/control-plane")


def git(*args, check=True, repo=REPO) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=check)


def merge_base(base: str) -> str:
    result = git("merge-base", base, "HEAD", check=False)
    if result.returncode:
        raise SystemExit(f"Cannot find where HEAD left {base}: {result.stderr.decode().strip()}")
    return result.stdout.decode().strip()


def extract(commit: str, paths, into: Path, repo=REPO):
    """The tracked files under `paths` at `commit`, written into `into`; a path the commit lacks is skipped."""
    present = [path for path in paths
               if git("cat-file", "-e", f"{commit}:{path}", check=False, repo=repo).returncode == 0]
    if present:
        archive = git("archive", "--format=tar", commit, "--", *present, repo=repo).stdout
        with tarfile.open(fileobj=io.BytesIO(archive)) as files:
            files.extractall(into, filter="data")


def run_script(root: Path, code: str, *args):
    """The output of `code` run against the scripts in `root`, in an interpreter of its own, or None when it fails."""
    result = subprocess.run([sys.executable, "-I", "-c", code, str(root), *args], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


# Each snippet runs in the extracted tree, with its script folders first on the path.
PREAMBLE = f"""
import json, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path[:0] = [str(root / folder) for folder in {SCRIPTS!r}]
"""
ENGINE_INPUTS = PREAMBLE + """
import chromium_engine as engine
host = sys.argv[2]
# The earliest scripts predate hosts and key only the Mac's engine.
hosts = getattr(engine, "HOST_INPUTS", None) or {getattr(engine, "MAC", "mac-arm64"): ()}
if host not in hosts:
    raise SystemExit(1)
if hasattr(engine, "input_paths"):
    paths = engine.input_paths(host, root)
else:
    paths = engine.inputs(host, root) if hasattr(engine, "inputs") else engine.INPUTS
print(json.dumps(list(paths)))
"""
ENGINE_KEY = PREAMBLE + """
import chromium_engine as engine
host = sys.argv[2]
print(engine.engine_key(root, host) if hasattr(engine, "HOST_INPUTS") else engine.engine_key(root))
"""
FILTER_INPUTS = PREAMBLE + """
import content_filter
print(json.dumps([*content_filter.INPUTS, content_filter.LOCK]))
"""
FILTER_KEY = PREAMBLE + """
import content_filter
print(content_filter.artifact_key(root))
"""


def commit_keys(commit: str, inputs_code: str, key_code: str, argument: str = "", repo=REPO):
    """What `key_code` prints for the tree at `commit`, keyed by that tree's own scripts, or None."""
    with tempfile.TemporaryDirectory(prefix="crest-prebuilt-base-") as temporary:
        root = Path(temporary)
        extract(commit, [*SCRIPTS, chromium_engine.ENGINE], root, repo)
        listed = run_script(root, inputs_code, argument)
        if listed is None:
            return None
        extract(commit, json.loads(listed), root, repo)
        return run_script(root, key_code, argument)

