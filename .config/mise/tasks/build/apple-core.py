#!/usr/bin/env python3
#MISE description="Xcode: build the native core for the target being built"
#MISE hide=true
#MISE raw_args=true
"""Build the native core for an Xcode target, reusing that build's derived data.

With `--contracts-only` it writes only the generated contract sources, for a
target that compiles them without linking the core. It runs under the system
Python 3.9 that Xcode's build phases find."""

import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys

# The shared modules live in .config/mise/lib; the engine and content filter
# scripts their keys hash stay in Scripts/control-plane.
sys.path[:0] = [str(Path(__file__).resolve().parents[2] / "lib"), str(Path(__file__).resolve().parents[4] / "Scripts/control-plane")]
import content_filter  # noqa: E402
import mac_core  # noqa: E402


REPOSITORY = Path(__file__).resolve().parents[4]
# The contract sources the generator writes, none of them tracked.
GENERATED_CONTRACTS = (
    "CrestCore/src/CrestCore.Native/Generated/ContractCodec.g.cs",
    "CrestShared/Infrastructure/Core/Generated/CoreContracts.generated.swift",
    "CrestShared/Infrastructure/Core/Generated/CoreCodec.generated.swift",
    "CrestContracts/include/crest_contracts.h",
    "CrestDesktop/ui/packages/contracts/src/contracts.generated.ts",
)
# The string catalog the generator reads besides the contract records.
CATALOG = "CrestShared/Resources/Localizable.xcstrings"


def required_dotnet():
    dotnet = mac_core.dotnet_path()
    if not dotnet:
        raise RuntimeError("No .NET SDK matches global.json: run `mise trust` and `mise install` in the repository")
    return dotnet


def dotnet_environment():
    """The environment the core's dotnet runs under."""
    # MSBuild imports environment names case-insensitively as project properties.
    # Xcode's TARGETNAME otherwise renames every referenced assembly to Crest.
    inherited = {"PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "DEVELOPER_DIR",
                 "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"}
    # The content filter's own settings, and where Rust lives, reach its fetch.
    inherited |= {"CREST_CONTENT_FILTER_FROM_SOURCE", "CREST_CONTENT_FILTER_REPOSITORY", "CARGO_HOME", "RUSTUP_HOME"}
    environment = {k: v for k, v in os.environ.items()
                   if k in inherited or k.startswith(("DOTNET_", "NUGET_", "LC_"))}
    # MSBuild runs the content filter fetch with the Python running this.
    environment["CrestPython"] = sys.executable
    # The fetch builds the filter from source with rustup and cargo when its
    # sources differ from the lock; Xcode's PATH lacks mise's.
    tools = [mac_core.mise_tool_path(tool) for tool in ("rustup", "cargo")]
    folders = list(dict.fromkeys(str(Path(tool).parent) for tool in tools if tool))
    environment["PATH"] = os.pathsep.join(folders + [environment.get("PATH", "")])
    return environment


def source_files(core: Path):
    return [p for folder in ("src", "tools") for p in (core / folder).rglob("*") if p.is_file()
            and not {"bin", "obj"}.intersection(p.relative_to(core).parts)]


def generate_contracts():
    """Writes the contract sources for a target that compiles them without
    building the core, when the records, the generator or the catalog changed
    since they were last written here, or one of them is missing."""
    core = REPOSITORY / "CrestCore"
    inputs = [p for p in source_files(core)
              if p.relative_to(REPOSITORY).as_posix() not in GENERATED_CONTRACTS
              and p.relative_to(core).parts[:2] != ("src", "CrestCore.Native")]
    inputs += [REPOSITORY / CATALOG, REPOSITORY / "global.json", *core.glob("Directory.*")]
    digest = hashlib.sha256()
    for path in sorted(inputs):
        digest.update(str(path.relative_to(REPOSITORY)).encode())
        digest.update(path.read_bytes())
    fingerprint = digest.hexdigest()
    output = Path(os.environ["BUILT_PRODUCTS_DIR"]) / "CrestCore"
    output.mkdir(parents=True, exist_ok=True)
    with (output / ".contracts.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stamp = output / ".contracts-hash"
        present = all((REPOSITORY / path).is_file() for path in GENERATED_CONTRACTS)
        if present and stamp.exists() and stamp.read_text() == fingerprint:
            print("Contract sources are current")
            return
        subprocess.run([required_dotnet(), "run", "--project", "tools/CrestCore.Generator", "--nologo", "--",
                        "--root", str(REPOSITORY)], cwd=core, env=dotnet_environment(), check=True)
        stamp.write_text(fingerprint)


def main():
    if sys.argv[1:] == ["--contracts-only"]:
        generate_contracts()
        return
    repo = REPOSITORY
    platform = os.environ["PLATFORM_NAME"]
    architectures = tuple(os.environ.get("ARCHS", "arm64").split())
    # The Mac builds each architecture its build asks for; iOS builds arm64.
    runtimes = {"iphoneos": "ios-arm64", "iphonesimulator": "iossimulator-arm64"}
    if platform == "macosx":
        if not architectures or not set(architectures) <= set(mac_core.RUNTIMES):
            raise RuntimeError(f"The Crest core builds the Mac for {', '.join(mac_core.RUNTIMES)}, "
                               f"not {' '.join(architectures)}")
    elif platform not in runtimes or architectures != ("arm64",):
        raise RuntimeError("The Crest core builds arm64 iOS and arm64 iOS Simulator apps")
    default = Path(os.environ["BUILT_PRODUCTS_DIR"]) / "CrestCore"
    key = "CREST_CORE_LIBRARY_DIR" if platform == "macosx" else "CREST_CORE_FRAMEWORK_DIR"
    output = Path(os.environ[key]).resolve()
    product = output / (mac_core.LIBRARY if platform == "macosx" else "CrestCoreABI.framework/CrestCoreABI")
    if output != default.resolve():
        if not product.is_file():
            raise RuntimeError(f"Explicit {key} has no core library: {product}")
        if platform == "macosx" and not set(architectures) <= mac_core.architectures_of(product):
            raise RuntimeError(f"Explicit {key} lacks {' '.join(architectures)}: {product}")
        print(f"Using explicitly supplied core: {product}")
        return
    dotnet = required_dotnet()
    core = repo / "CrestCore"
    environment = dotnet_environment()
    environment["SDKROOT"] = subprocess.check_output(
        ["xcrun", "--sdk", platform, "--show-sdk-path"], text=True).strip()
    version = subprocess.check_output([dotnet, "--version"], cwd=core, env=environment, text=True).strip()
    sdk = subprocess.check_output(["xcrun", "--sdk", platform, "--show-sdk-version"], text=True).strip()
    # The generated contract sources are the build's own output, so they are
    # not inputs; the records and the catalog they come from are.
    inputs = [p for p in source_files(core) if p.relative_to(repo).as_posix() not in GENERATED_CONTRACTS]
    inputs += [repo / CATALOG]
    inputs += list(core.glob("Directory.*")) + [repo / "global.json", Path(__file__).resolve(),
                                               repo / ".config/mise/tasks/package/apple-core.py",
                                               repo / ".config/mise/lib/mac_core.py"]
    # The content filter library the core links: the one its lock names, or
    # its sources compiled while they differ from the lock.
    for name in content_filter.INPUTS + (content_filter.LOCK, ".config/mise/tasks/filter/fetch.py",
                                         ".config/mise/lib/content_filter.py",
                                         "Scripts/control-plane/input_key.py"):
        path = repo / name
        inputs += [p for p in path.rglob("*") if p.is_file()] if path.is_dir() else [path]
    digest = hashlib.sha256(f"{version}:{platform}:{sdk}:{os.environ.get('DEVELOPER_DIR', '')}:"
                            f"{os.environ.get('CREST_CONTENT_FILTER_FROM_SOURCE', '')}".encode())
    for path in sorted(inputs):
        digest.update(str(path.relative_to(repo)).encode())
        digest.update(path.read_bytes())
    # A Debug app's core runs the core's cross-checks, which Release builds leave out.
    cross_checks = os.environ.get("CONFIGURATION") == "Debug"
    digest.update(f"cross-checks:{cross_checks}".encode())
    digest.update(f"architectures:{' '.join(architectures)}".encode())
    fingerprint = digest.hexdigest()
    output.mkdir(parents=True, exist_ok=True)
    # App and framework targets can request the same core in a parallel build.
    with (output / ".build.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stamp = output / ".source-hash"
        if product.is_file() and stamp.exists() and stamp.read_text() == fingerprint:
            built = " ".join(architectures) if platform == "macosx" else runtimes[platform]
            print(f"Crest core is current ({built}, SDK {version})")
            return
        if platform == "macosx":
            mac_core.publish(dotnet, output, architectures, environment, cross_checks)
        else:
            publish = output / "publish"
            subprocess.run([dotnet, "publish", "src/CrestCore.Native", "-c", "Release", "-r", runtimes[platform],
                            "--artifacts-path", str(output / "intermediates"), "-o", str(publish), "--nologo",
                            f"-p:CrestCrossChecks={'true' if cross_checks else 'false'}",
                            "-p:PublishAotUsingRuntimePack=true"],
                           cwd=core, env=environment, check=True)
            framework = output / "CrestCoreABI.framework"
            if framework.exists():
                shutil.rmtree(framework)
            subprocess.run([sys.executable, str(repo / ".config/mise/tasks/package/apple-core.py"),
                            "--library", str(publish / "CrestCore.Native.dylib"), "--output", str(framework),
                            "--platform", platform], check=True)
        stamp.write_text(fingerprint)


if __name__ == "__main__":
    if sys.platform != "darwin":
        raise SystemExit("build:apple-core needs macOS and Xcode.")
    try:
        main()
    except (RuntimeError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"error: Crest core build failed: {error}")
