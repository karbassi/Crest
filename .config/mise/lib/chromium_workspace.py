"""Run an engine build step on the prepared source in the Chromium workspace.

The prepare, apply, configure and build tasks take the source directory and
host explicitly, since the engine key hashes them. Run without `--source`,
each hands its arguments here, which fills those in from the workspace,
`--workspace`, else $CREST_CHROMIUM_WORKSPACE, else ~/Dev/CrestChromium, the
same layout the builders use, and runs the step again with them:

- the Mac's source is the one `engine:fork` manages, under
  `sources/<preparation key>/src`, and preparing it or installing the host
  (`apply --apply`) goes through that workspace, so it keeps its records;
- another host's is `<engine key>/src`, as the Windows engine workflow lays
  it out, so a change to that host's engine inputs prepares a fresh source.

This file is not an engine input, so changing these defaults needs no new
engine. Every argument it does not recognise goes to the step unchanged.
"""
import argparse
import os
from pathlib import Path
import subprocess
import sys

import chromium_engine
import chromium_host


def default_workspace() -> Path:
    return Path(os.environ.get("CREST_CHROMIUM_WORKSPACE") or Path.home() / "Dev/CrestChromium").expanduser()


def mac_workspace(workspace: Path):
    from chromium_fork import Workspace
    return Workspace(workspace)


def default_source(workspace: Path, host: str) -> Path:
    if host == chromium_engine.MAC:
        return mac_workspace(workspace).source
    return workspace / chromium_engine.engine_key(chromium_engine.REPO, host)[:16] / "src"


def options(arguments):
    """The workspace and host `arguments` name, and the arguments left for the step."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--workspace", type=Path, default=None)
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS))
    args, rest = parser.parse_known_args(arguments)
    host = args.host or chromium_host.detected()
    workspace = (args.workspace or default_workspace()).expanduser().resolve()
    return workspace, host, rest


def given(arguments, flag: str) -> bool:
    return any(argument == flag or argument.startswith(f"{flag}=") for argument in arguments)


def run(step: str, arguments) -> int:
    """Runs `step` on the workspace's source for the host, as the module docstring says."""
    workspace, host, rest = options(arguments)
    source = default_source(workspace, host)
    if host == chromium_engine.MAC and (step == "prepare" or (step == "apply" and rest == ["--apply"])):
        tree = mac_workspace(workspace)
        try:
            if step == "prepare":
                tree.prepare()
                print(f"Prepared {tree.source}")
            else:
                tree.apply_host()
                print(f"Installed the host in {tree.source}")
        except ValueError as error:
            raise SystemExit(str(error))
        return 0
    command = [sys.executable, str(chromium_engine.REPO / chromium_engine.STEPS[step]), "--source", str(source)]
    if step == "prepare":
        if source.exists() and not given(rest, "--verify-only"):
            print(f"{source} is already prepared; verifying it", file=sys.stderr)
            rest = [*rest, "--verify-only"]
        elif not given(rest, "--downloads"):
            command += ["--downloads", str(workspace / "downloads")]
    if step == "configure" and not given(rest, "--configuration"):
        command += ["--configuration", "development"]
    if step != "build":
        command += ["--host", host]
    return subprocess.run(command + rest).returncode
