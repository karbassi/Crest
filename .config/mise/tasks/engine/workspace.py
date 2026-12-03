#!/usr/bin/env python
#MISE description="Work on the engine in the Chromium workspace: `source`, `prepare`, `apply [--apply]`, `configure` or `build [--jobs N]`"
#MISE raw_args=true
# Every worktree shares the one Chromium workspace. Publishing an engine stays
# a maintainer's explicit script run, from .config/mise/publish, where mise
# looks for no tasks.
#MISE lock="crest-chromium-workspace"
"""Run an engine build step on the prepared source in the Chromium workspace.

The prepare, apply, configure and build scripts each take the source
directory and host explicitly, since the engine key hashes them. This fills
those in from the workspace, `--workspace`, else $CREST_CHROMIUM_WORKSPACE,
else ~/Dev/CrestChromium, the same layout the builders use:

- the Mac's source is the one `engine/fork.py` manages, under
  `sources/<preparation key>/src`, and preparing it or installing the host
  (`apply --apply`) goes through that workspace, so it keeps its records;
- another host's is `<engine key>/src`, as the Windows engine workflow lays
  it out, so a change to that host's engine inputs prepares a fresh source.

Every argument this does not recognise goes to the step's script unchanged.
"""
import argparse
import os
from pathlib import Path
import subprocess
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parents[2] / "lib"), str(Path(__file__).resolve().parents[4] / "Scripts/control-plane")]
import chromium_engine  # noqa: E402
import chromium_host  # noqa: E402

SCRIPTS = Path(__file__).resolve().parents[4] / "Scripts/control-plane"
STEPS = {
    "prepare": "prepare-chromium.py",
    "apply": "apply-chromium-host.py",
    "configure": "configure-chromium.py",
    "build": "build-chromium-baseline.py",
}


def default_workspace() -> Path:
    return Path(os.environ.get("CREST_CHROMIUM_WORKSPACE") or Path.home() / "Dev/CrestChromium").expanduser()


def mac_workspace(workspace: Path):
    from chromium_fork import Workspace
    return Workspace(workspace)


def default_source(workspace: Path, host: str) -> Path:
    if host == chromium_engine.MAC:
        return mac_workspace(workspace).source
    return workspace / chromium_engine.engine_key(chromium_engine.REPO, host)[:16] / "src"


def given(arguments, flag: str) -> bool:
    return any(argument == flag or argument.startswith(f"{flag}=") for argument in arguments)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("step", choices=["source", *STEPS], help="`source` prints the source directory")
    parser.add_argument("--workspace", type=Path, default=None,
                        help="The Chromium workspace (default: $CREST_CHROMIUM_WORKSPACE, else ~/Dev/CrestChromium)")
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS), help="The engine's host (default: this machine's)")
    parser.add_argument("--source", type=Path, help="The Chromium source (default: the workspace's for the host)")
    args, rest = parser.parse_known_args()
    host = args.host or chromium_host.detected()
    workspace = (args.workspace or default_workspace()).expanduser().resolve()
    source = (args.source or default_source(workspace, host)).expanduser()
    if args.step == "source":
        print(source)
        return
    managed = host == chromium_engine.MAC and args.source is None
    if managed and (args.step == "prepare" or (args.step == "apply" and rest == ["--apply"])):
        tree = mac_workspace(workspace)
        try:
            if args.step == "prepare":
                tree.prepare()
                print(f"Prepared {tree.source}")
            else:
                tree.apply_host()
                print(f"Installed the host in {tree.source}")
        except ValueError as error:
            raise SystemExit(str(error))
        return
    command = [sys.executable, str(SCRIPTS / STEPS[args.step]), "--source", str(source)]
    if args.step == "prepare":
        if source.exists() and not given(rest, "--verify-only"):
            print(f"{source} is already prepared; verifying it", file=sys.stderr)
            rest = [*rest, "--verify-only"]
        elif not given(rest, "--downloads"):
            command += ["--downloads", str(workspace / "downloads")]
    if args.step == "configure" and not given(rest, "--configuration"):
        command += ["--configuration", "development"]
    if args.step != "build":
        command += ["--host", host]
    raise SystemExit(subprocess.run(command + rest).returncode)


if __name__ == "__main__":
    main()
