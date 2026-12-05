import argparse
import os
from pathlib import Path
import subprocess
import sys

import chromium_engine
from chromium_fork import Workspace
import chromium_host


def default_source(workspace: Path, host: str) -> Path:
    if host == chromium_engine.MAC:
        return Workspace(workspace).source
    return workspace / chromium_engine.engine_key(chromium_engine.REPO, host)[:16] / "src"


def options(arguments):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--host", choices=sorted(chromium_engine.HOST_INPUTS))
    args, rest = parser.parse_known_args(arguments)
    host = args.host or chromium_host.detected()
    workspace = Path(args.workspace or os.environ.get("CREST_CHROMIUM_WORKSPACE")
                     or Path.home() / "Dev/CrestChromium").expanduser().resolve()
    return workspace, host, rest


def given(arguments, flag: str) -> bool:
    return any(argument == flag or argument.startswith(f"{flag}=") for argument in arguments)


def run(step: str, arguments) -> int:
    workspace, host, rest = options(arguments)
    source = default_source(workspace, host)
    if host == chromium_engine.MAC and (step == "prepare" or (step == "apply" and rest == ["--apply"])):
        tree = Workspace(workspace)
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
