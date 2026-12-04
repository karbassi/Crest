#!/usr/bin/env python3
#MISE description="macOS: publish the native core for the Mac as one universal library"
#MISE hide=true
#MISE raw_args=true
"""Publish the native core for the Mac: a NativeAOT library for each
architecture, combined into one library that holds them all. A release, the
local install and the review targets run this; the Xcode build's core phase
publishes only the architectures its build asks for."""
import argparse
from pathlib import Path
import platform
import shutil
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from mac_core import REPOSITORY, RUNTIMES, publish  # noqa: E402

DEFAULT_OUTPUT = REPOSITORY / "CrestCore/artifacts/mac-core"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Where the library goes")
    parser.add_argument("--architectures", nargs="+", default=list(RUNTIMES), choices=list(RUNTIMES))
    args = parser.parse_args()
    if platform.system() != "Darwin":
        sys.exit("package:mac-core needs macOS.")
    dotnet = shutil.which("dotnet")
    if dotnet is None:
        sys.exit("Install the SDK global.json pins: run `mise install`")
    library = publish(dotnet, args.output.resolve(), tuple(args.architectures))
    print(library)


if __name__ == "__main__":
    main()
