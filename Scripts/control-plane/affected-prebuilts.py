#!/usr/bin/env python3
"""Say which prebuilt artifacts a change needs a maintainer to publish.

Each host's Chromium engine and the content filter are published once per key.
This compares every key where the branch left its base (the merge base of
`--base` and HEAD) with the checkout's, so a pull request can name the
engines and content filter families its merge needs. A key that did not change
is already published with the base. The base's keys come from the base's own
scripts, since a later checkout may key its inputs another way.
"""
import argparse
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chromium_engine  # noqa: E402
import content_filter  # noqa: E402

REPO = chromium_engine.REPO
SCRIPTS = "Scripts/control-plane"


def git(*args, check=True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, check=check)


def merge_base(base: str) -> str:
    result = git("merge-base", base, "HEAD", check=False)
    if result.returncode:
        raise SystemExit(f"Cannot find where HEAD left {base}: {result.stderr.decode().strip()}")
    return result.stdout.decode().strip()


def extract(commit: str, paths, into: Path):
    """The tracked files under `paths` at `commit`, written into `into`; a path the commit lacks is skipped."""
    present = [path for path in paths if git("cat-file", "-e", f"{commit}:{path}", check=False).returncode == 0]
    if present:
        archive = git("archive", "--format=tar", commit, "--", *present).stdout
        with tarfile.open(fileobj=io.BytesIO(archive)) as files:
            files.extractall(into, filter="data")


def run_script(root: Path, code: str, *args):
    """The output of `code` run against the scripts in `root`, in an interpreter of its own, or None when it fails."""
    result = subprocess.run([sys.executable, "-I", "-c", code, str(root), *args], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


ENGINE_INPUTS = """
import json, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, str(root / "Scripts/control-plane"))
import chromium_engine as engine
host = sys.argv[2]
hosts = getattr(engine, "HOST_INPUTS", {engine.MAC: ()} if hasattr(engine, "MAC") else {})
if host not in hosts:
    raise SystemExit(1)
if hasattr(engine, "input_paths"):
    paths = engine.input_paths(host, root)
else:
    paths = engine.inputs(host, root) if hasattr(engine, "inputs") else engine.INPUTS
print(json.dumps(list(paths)))
"""
ENGINE_KEY = """
import sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, str(root / "Scripts/control-plane"))
import chromium_engine as engine
host = sys.argv[2]
print(engine.engine_key(root, host) if hasattr(engine, "HOST_INPUTS") else engine.engine_key(root))
"""
FILTER_INPUTS = """
import json, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, str(root / "Scripts/control-plane"))
import content_filter
print(json.dumps([*content_filter.INPUTS, content_filter.LOCK]))
"""
FILTER_KEY = """
import json, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, str(root / "Scripts/control-plane"))
import content_filter
print(json.dumps({"key": content_filter.artifact_key(root), "families": sorted(content_filter.read_lock(root)["archives"])}))
"""


def commit_keys(commit: str, inputs_code: str, key_code: str, argument: str = ""):
    """What `key_code` prints for the tree at `commit`, keyed by that tree's own scripts, or None."""
    with tempfile.TemporaryDirectory(prefix="crest-prebuilt-base-") as temporary:
        root = Path(temporary)
        extract(commit, [SCRIPTS, chromium_engine.ENGINE], root)
        listed = run_script(root, inputs_code, argument)
        if listed is None:
            return None
        extract(commit, json.loads(listed), root)
        return run_script(root, key_code, argument)


def engine(base: str, hosts):
    commit = merge_base(base)
    print(f"Engine keys, {base} (merge base {commit[:12]}) and this checkout:")
    needed = []
    for host in hosts:
        before = commit_keys(commit, ENGINE_INPUTS, ENGINE_KEY, host)
        after = chromium_engine.engine_key(REPO, host)
        if before == after:
            print(f"  {host:<10} {after[:16]}  unchanged, published with the base")
            continue
        tag = chromium_engine.release_tag(after, host)
        needed.append(tag)
        print(f"  {host:<10} {after[:16]}  changed from {before[:16] if before else 'no engine'}: needs {tag}")
    if needed:
        print("A maintainer publishes each before the merge (CrestEngines/Chromium/README.md, Releasing).")
    else:
        print("No engine needs publishing.")


def content(base: str):
    commit = merge_base(base)
    before = commit_keys(commit, FILTER_INPUTS, FILTER_KEY)
    before = json.loads(before) if before else {"key": None, "families": []}
    key = content_filter.artifact_key()
    lock = content_filter.read_lock()
    families = sorted(set(before["families"]) | set(lock["archives"]))
    print(f"Content filter key, {base} (merge base {commit[:12]}) and this checkout:")
    if before["key"] == key:
        print(f"  {key[:16]}  unchanged, published with the base")
        return
    print(f"  {key[:16]}  changed from {before['key'][:16] if before['key'] else 'no content filter'}: "
          f"needs {content_filter.release_tag(key)}")
    for family in families:
        built = lock["key"] == key and family in lock["archives"]
        print(f"  {family:<8} {'locked' if built else 'not locked'}: "
              f"{content_filter.asset_name(key, family)}, built on {content_filter.FAMILY_HOSTS[family]}")
    if lock["key"] != key:
        print(f"{content_filter.LOCK} names {lock['key'][:16]}: run `mise run filter:build` on each family's host "
              "and commit the lock, then a maintainer publishes it before the merge.")
    else:
        print("A maintainer publishes it before the merge (CrestCore/native/ContentFilter/README.md).")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="artifact", required=True)
    engines = commands.add_parser("engine", help="Each host's Chromium engine")
    engines.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS),
                         help="One host (default: every host)")
    commands.add_parser("filter", help="The content filter")
    for command in commands.choices.values():
        command.add_argument("--base", default="origin/main", help="The branch the change merges into (default: origin/main)")
    args = parser.parse_args()
    if args.artifact == "engine":
        engine(args.base, [args.host] if args.host else sorted(chromium_engine.HOST_INPUTS))
    else:
        content(args.base)


if __name__ == "__main__":
    main()
