"""Publish the native core for the Mac: a NativeAOT library for each
architecture, combined into one library that holds them all.

The Xcode build's core phase (build/apple-core.py) publishes the
architectures its build asks for. A release, the local install and the review
targets publish the universal library with `package:mac-core`.
"""
from pathlib import Path
import shutil
import subprocess
import sys

REPOSITORY = Path(__file__).resolve().parents[3]
# Each Mac architecture Crest ships, with the .NET runtime that builds it.
RUNTIMES = {"arm64": "osx-arm64", "x86_64": "osx-x64"}
LIBRARY = "CrestCore.Native.dylib"


def publish(dotnet, output: Path, architectures, environment=None, cross_checks=False) -> Path:
    """Publishes the core for each of `architectures` under `output`, and
    answers the library there that holds every one of them."""
    slices = []
    for architecture in architectures:
        runtime = RUNTIMES[architecture]
        published = output / f"publish-{runtime}"
        subprocess.run([dotnet, "publish", "src/CrestCore.Native", "-c", "Release", "-r", runtime,
                        "--artifacts-path", str(output / "intermediates"), "-o", str(published), "--nologo",
                        f"-p:CrestCrossChecks={'true' if cross_checks else 'false'}", f"-p:CrestPython={sys.executable}"],
                       cwd=REPOSITORY / "CrestCore", env=environment, check=True)
        slices.append(published / LIBRARY)
    library = output / LIBRARY
    pending = library.with_suffix(".pending")
    if len(slices) == 1:
        shutil.copy2(slices[0], pending)
    else:
        subprocess.run(["lipo", "-create", *map(str, slices), "-output", str(pending)], check=True)
    pending.replace(library)
    return library
