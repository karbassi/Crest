"""Publish the native core for the Mac: a NativeAOT library for each
architecture, combined into one library that holds them all.

The Xcode build's core phase (build/apple-core.py) publishes the
architectures its build asks for. A release, the local install and the review
targets publish the universal library with `package:mac-core`.
"""
import os
from pathlib import Path
import shutil
import subprocess
import sys

REPOSITORY = Path(__file__).resolve().parents[3]
# Each Mac architecture Crest ships, with the .NET runtime that builds it.
RUNTIMES = {"arm64": "osx-arm64", "x86_64": "osx-x64"}
LIBRARY = "CrestCore.Native.dylib"


def dotnet_path():
    """The .NET SDK the core builds with, or None without one: mise's pinned
    SDK first, since Xcode runs build phases without the shell's PATH, and a
    checkout mise doesn't trust yet says so, since its SDK is otherwise
    skipped. Only a dotnet that has the SDK global.json pins counts: in the
    repository `dotnet --version` fails when it has none that the pin's
    roll-forward accepts."""
    candidates = [os.environ.get("CREST_DOTNET"), mise_tool_path("dotnet", warn=True), shutil.which("dotnet"),
                  str(Path.home() / ".dotnet/dotnet"), "/usr/local/share/dotnet/dotnet"]
    return next((p for p in candidates if p and Path(p).is_file()
                 and subprocess.run([p, "--version"], cwd=REPOSITORY, capture_output=True).returncode == 0), None)


def mise_tool_path(tool, warn=False):
    """`tool` as the repository's mise configuration pins it, or None."""
    mise = next((p for p in (shutil.which("mise"), str(Path.home() / ".local/bin/mise"),
                             "/opt/homebrew/bin/mise") if p and Path(p).is_file()), None)
    if not mise:
        return None
    result = subprocess.run([mise, "which", tool], cwd=REPOSITORY, capture_output=True, text=True)
    if warn and result.returncode != 0 and "trust" in result.stderr:
        print(f"warning: mise does not trust {REPOSITORY}; run `mise trust` there to build with its pinned SDK",
              file=sys.stderr)
    return result.stdout.strip() if result.returncode == 0 else None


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
