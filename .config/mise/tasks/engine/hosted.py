#!/usr/bin/env python3
#MISE description="Maintainers: one stage of the Mac engine's build on GitHub's hosted macOS runners"
#MISE hide=true
#MISE raw_args=true
"""One stage of the Mac engine's build on GitHub's hosted macOS runners.

A hosted job may run for six hours and the engine takes longer, so
`.github/workflows/chromium-engine-hosted.yml` builds it in a chain of jobs:
one prepares and configures the source, each architecture's jobs compile
until their time is nearly up and hand the output to the next, and the last
job merges and checks the universal engine. Every job uses the same
workspace path, $CREST_CHROMIUM_WORKSPACE, because the build files name it.

  runner --xcode X        keep only Xcode X, free the disk, install the Metal toolchain
  fetch --xcode X         prepare the source, install the host, configure every architecture
  build --cpu C --until T compile C's output until the epoch second T
  pack WHAT DIRECTORY     pack the source, or one architecture's output, into DIRECTORY
  unpack DIRECTORY        unpack what `pack` made
  merge [--releases R]    merge the universal engine and smoke-test it against R's newest stable engine
  source                  print the prepared source directory

Ninja stops cleanly on SIGTERM and removes what it was writing, so a stopped
build carries on where it stopped once its output is unpacked with its
timestamps. Those must stay the same in every job: the archives keep them,
and the SDK the build compiles against is copied into the workspace once and
travels with the source, since each runner image installs Xcode afresh.
"""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
import chromium_engine  # noqa: E402
from repository import REPOSITORY  # noqa: E402
from chromium_fork import (REPO, Workspace, previous_engine, read_json, require_crest_launch,  # noqa: E402
                           smoke_engine, universal_engine)

PART_SIZE = "1024m"
CHECKSUMS = "SHA256SUMS"
# The build stops this long before its deadline at the latest, when there is
# too little time left to compile anything worth packing.
MINIMUM_BUILD_SECONDS = 600
# Folders the workspace keeps that no later job reads.
UNPACKED = ("downloads", "scratch", "engines")


def run(*command, **kwargs):
    return subprocess.run([str(part) for part in command], check=True, text=True, **kwargs)


def workspace():
    root = os.environ.get("CREST_CHROMIUM_WORKSPACE")
    if not root:
        raise SystemExit("Set CREST_CHROMIUM_WORKSPACE to the workspace every job of the build uses")
    return Workspace(Path(root))


def output(name, value):
    print(f"{name}={value}")
    if path := os.environ.get("GITHUB_OUTPUT"):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(f"{name}={value}\n")


def disk(label):
    usage = shutil.disk_usage(Path.home())
    print(f"{label}: {usage.free // 1024**3} GiB free of {usage.total // 1024**3} GiB", flush=True)


def ninja():
    found = shutil.which("ninja")
    if not found:
        raise SystemExit("Put ninja on PATH")
    return Path(found)


def engine_sdk(xcode, lock):
    """The SDK in `xcode` whose version the lock pins."""
    version = lock["performanceInputs"]["macSDKVersion"]
    folder = xcode / "Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs"
    for sdk in sorted(folder.glob("MacOSX*.sdk")):
        settings = sdk / "SDKSettings.json"
        if not sdk.is_symlink() and settings.is_file() and read_json(settings)["Version"] == version:
            return sdk
    raise SystemExit(f"{xcode} has no macOS {version} SDK")


def prepare_runner(args):
    """Keeps one Xcode, deletes what Chromium never uses, and installs the
    Metal toolchain ANGLE compiles its shaders with."""
    xcode = args.xcode.resolve()
    if not xcode.is_dir():
        raise SystemExit(f"This image has no {args.xcode}")
    disk("Before")
    subprocess.run(["sudo", "mdutil", "-a", "-i", "off"], capture_output=True)
    for app in Path("/Applications").glob("Xcode*.app"):
        if app.resolve() != xcode:
            run("sudo", "rm", "-rf", app)
    run("sudo", "xcode-select", "--switch", xcode)
    subprocess.run(["xcrun", "simctl", "delete", "all"], capture_output=True)
    subprocess.run(["sudo", "xcrun", "simctl", "runtime", "delete", "all"], capture_output=True)
    home = Path.home()
    run("sudo", "rm", "-rf", os.environ.get("ANDROID_HOME") or home / "Library/Android", home / ".dotnet",
        "/usr/local/share/dotnet", home / ".ghcup")
    # The tool cache keeps Go, which the build runs, and Python.
    cache = Path(os.environ.get("RUNNER_TOOL_CACHE") or home / "hostedtoolcache")
    for tool in cache.glob("*"):
        if tool.name not in ("go", "Python"):
            run("sudo", "rm", "-rf", tool)
    go = sorted(cache.glob("go/*/arm64/bin"), key=lambda path: [int(part) for part in path.parts[-3].split(".")
                                                                  if part.isdigit()])
    if not go and not shutil.which("go"):
        raise SystemExit("This image has no Go")
    if go and (path := os.environ.get("GITHUB_PATH")):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(f"{go[-1]}\n")
    if subprocess.run(["xcrun", "metal", "--version"], capture_output=True).returncode:
        for attempt in range(3):
            if subprocess.run(["xcodebuild", "-downloadComponent", "MetalToolchain"]).returncode == 0:
                break
            if attempt == 2:
                raise SystemExit("Could not download the Metal toolchain")
            time.sleep(30)
    if args.rosetta:
        # The smoke test launches each architecture, x64 through Rosetta.
        run("sudo", "softwareupdate", "--install-rosetta", "--agree-to-license")
    disk("After")


def fetch(args):
    tree = workspace()
    tree.root.mkdir(parents=True, exist_ok=True)
    sdk = tree.root / "sdk" / engine_sdk(args.xcode.resolve(), tree.lock).name
    if not sdk.exists():
        sdk.parent.mkdir(parents=True, exist_ok=True)
        run("ditto", engine_sdk(args.xcode.resolve(), tree.lock), sdk)
    tree.prepare()
    disk("Prepared")
    tree.apply_host()
    tree.configure(sdk, ninja())
    for cpu, architecture in tree.lock["architectures"].items():
        print(f"{cpu}: {(tree.source / architecture['output'] / 'args.gn').read_text()}")
    disk("Configured")


def build(args):
    """Compiles one architecture until `--until`; answers `status` finished,
    or running when the next job carries on."""
    tree = workspace()
    destination = tree.lock["architectures"][args.cpu]["output"]
    budget = args.until - time.time()
    if budget < MINIMUM_BUILD_SECONDS:
        print("Too little time is left; the next job compiles.")
        output("status", "running")
        return
    disk(f"Compiling {args.cpu} for {int(budget // 60)} minutes")
    command = [sys.executable, REPO / chromium_engine.STEPS["build"], "--source", tree.source,
               "--ninja", ninja(), "--jobs", args.jobs or os.cpu_count(), "--min-free-gib", args.min_free_gib,
               "--output", destination]
    process = subprocess.Popen([str(part) for part in command])
    try:
        code = process.wait(timeout=budget)
    except subprocess.TimeoutExpired:
        # The build wrapper stops its Ninja, which removes the outputs it was writing.
        process.send_signal(signal.SIGTERM)
        try:
            process.wait(timeout=600)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        disk("Stopped")
        output("status", "running")
        return
    disk("Done")
    if code:
        raise SystemExit(f"The {args.cpu} build failed with exit code {code}")
    plan = run(ninja(), "-C", tree.source / destination, "-n", "chrome", capture_output=True).stdout
    if "no work to do" not in plan:
        raise SystemExit(f"Ninja finished, yet {destination} still has work to do")
    output("status", "finished")


def pack(args):
    """Packs `args.what` into 1 GiB parts in `args.directory`, with their
    checksums: `source`, the workspace without any architecture's output, or
    one architecture's output."""
    tree = workspace()
    directory = args.directory.resolve()
    if directory.exists():
        shutil.rmtree(directory)
    directory.mkdir(parents=True)
    relative = tree.source.relative_to(tree.root)
    if args.what == "source":
        members = sorted(path.name for path in tree.root.iterdir() if path.name not in UNPACKED)
        excludes = [f"--exclude={relative}/{architecture['output']}"
                    for architecture in tree.lock["architectures"].values()]
    elif args.what in tree.lock["architectures"]:
        members, excludes = [f"{relative}/{tree.lock['architectures'][args.what]['output']}"], []
    else:
        raise SystemExit(f"Pack `source` or one of {', '.join(tree.lock['architectures'])}")
    # pax keeps each timestamp to the nanosecond, which Ninja compares.
    tar = subprocess.Popen(["tar", "-C", tree.root, "--format=pax", "-cf", "-", *excludes, *members],
                           stdout=subprocess.PIPE)
    zstd = subprocess.Popen(["zstd", "-q", "-T0", "-3"], stdin=tar.stdout, stdout=subprocess.PIPE)
    tar.stdout.close()
    split = subprocess.Popen(["split", "-b", PART_SIZE, "-", str(directory / "part-")], stdin=zstd.stdout)
    zstd.stdout.close()
    if split.wait() or zstd.wait() or tar.wait():
        raise SystemExit(f"Packing {args.what} failed")
    sums = [f"{digest(part)}  {part.name}" for part in sorted(directory.glob("part-*"))]
    (directory / CHECKSUMS).write_text("\n".join(sums) + "\n", encoding="utf-8")
    size = sum(part.stat().st_size for part in directory.glob("part-*"))
    print(f"Packed {args.what} into {len(sums)} parts, {size // 1024**2} MiB")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def unpack(args):
    """Unpacks what `pack` made into the workspace, deleting each part once
    it is read, so the archive and the tree never need the disk together."""
    tree = workspace()
    tree.root.mkdir(parents=True, exist_ok=True)
    directory = args.directory.resolve()
    expected = dict(reversed(line.split("  ", 1)) for line in
                    (directory / CHECKSUMS).read_text(encoding="utf-8").splitlines() if line)
    parts = sorted(directory.glob("part-*"))
    if sorted(part.name for part in parts) != sorted(expected):
        raise SystemExit(f"{directory} does not hold the parts its checksums name")
    for part in parts:
        if digest(part) != expected[part.name]:
            raise SystemExit(f"{part.name} does not match its checksum")
    zstd = subprocess.Popen(["zstd", "-q", "-d"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    tar = subprocess.Popen(["tar", "-C", tree.root, "-xpf", "-"], stdin=zstd.stdout)
    zstd.stdout.close()
    for part in parts:
        with part.open("rb") as stream:
            shutil.copyfileobj(stream, zstd.stdin, 1 << 24)
        part.unlink()
    zstd.stdin.close()
    if zstd.wait() or tar.wait():
        raise SystemExit(f"Unpacking {directory} failed")
    disk(f"Unpacked {directory.name}")


def merge(args):
    tree = workspace()
    browser = universal_engine(tree.source, tree.lock)
    require_crest_launch(browser)
    smoke_engine(browser, tree.root, tree.lock, previous_engine(tree.root, tree.repo, args.releases))
    print(f"Merged and checked {browser}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("runner")
    runner.add_argument("--xcode", type=Path, required=True)
    runner.add_argument("--rosetta", action="store_true", help="Install Rosetta for the smoke test")
    commands.add_parser("fetch").add_argument("--xcode", type=Path, required=True)
    compiling = commands.add_parser("build")
    compiling.add_argument("--cpu", required=True)
    compiling.add_argument("--until", type=int, required=True, help="Epoch second the build stops at")
    compiling.add_argument("--jobs", type=int, default=0, help="Compile jobs (default: one per CPU)")
    compiling.add_argument("--min-free-gib", type=int, default=15)
    packing = commands.add_parser("pack")
    packing.add_argument("what", help="`source`, or an architecture whose output to pack")
    packing.add_argument("directory", type=Path)
    commands.add_parser("unpack").add_argument("directory", type=Path)
    commands.add_parser("merge").add_argument(
        "--releases", default=REPOSITORY,
        help="The repository whose newest stable release made the profiles the engine must open (default: Crest's)")
    commands.add_parser("source")
    args = parser.parse_args()
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("The engine builds on Apple silicon Macs")
    if args.command == "source":
        print(workspace().source)
        return
    try:
        {"runner": prepare_runner, "fetch": fetch, "build": build, "pack": pack, "unpack": unpack,
         "merge": merge}[args.command](args)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
