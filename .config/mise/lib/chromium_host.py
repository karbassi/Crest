"""The machine Crest's Chromium is prepared and built on.

A host is the operating system and CPU the engine's toolchains run on, which
for now is also the engine it builds: `mac-arm64` builds the Mac engine and
`win-x64` the Windows one. The Mac host's preparation lives in the source lock
itself, which predates hosts; every other host has a profile in
`CrestEngines/Chromium/Hosts`, naming the toolchains DEPS pins for it, the
dependencies a Linux-exported source archive lacks for it, and its build
arguments. It also combines a host's patches in the order `engine:apply` installs them.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request

from input_key import repository_root

REPO = repository_root(__file__)
LAYERS = "CrestEngines/Chromium/Layers"
MAC = "mac-arm64"
WINDOWS = "win-x64"
# What engine:apply copies into chrome/browser/ui/crest for every host: the
# engine contract the binding implements and the content filter's C interface.
HEADERS = (
    "CrestContracts/include/crest_core.h",
    "CrestContracts/include/crest_app.h",
    "CrestContracts/include/crest_engine.h",
    "CrestContracts/include/crest_engine_contract.h",
    "CrestCore/native/ContentFilter/include/crest_content_filter.h",
)
# The Mac's host header, which only the Mac's build compiles.
MAC_HEADER = "CrestEngines/Chromium/Apple/CrestChromiumHost.h"

# A tarball build: what gclient sets for a checkout that is not a Git tree.
MAC_DEPS_VARIABLES = {"host_os": "mac", "host_cpu": "arm64", "checkout_mac": True, "checkout_arm64": True,
                      "non_git_source": True}


def detected() -> str:
    """The host this machine is."""
    system, machine = platform.system(), platform.machine().lower()
    if system == "Darwin" and machine == "arm64":
        return MAC
    if system == "Windows" and machine in ("amd64", "x86_64"):
        return WINDOWS
    raise SystemExit(f"Crest's Chromium has no host profile for {system} {machine}")


def profile(host: str, lock: dict, repo: Path = REPO) -> dict:
    """What preparing and building on `host` needs, in one shape for every host."""
    if host == MAC:
        return {
            "depsVariables": MAC_DEPS_VARIABLES,
            "dependencies": lock["dependencies"],
            "gitDependencies": [],
            "cipd": lock["cipd"],
            "developmentBuildArguments": lock["developmentBuildArguments"],
            "performanceBuildArguments": lock["performanceBuildArguments"],
        }
    path = repo / "CrestEngines/Chromium/Hosts" / f"{host}.json"
    if not path.is_file():
        raise SystemExit(f"No host profile at {path.relative_to(repo)}")
    return json.loads(path.read_text(encoding="utf-8"))


def host_layers(host: str = MAC, repo: Path = REPO) -> list:
    """The layers `host` adds to the shared engine, in the order they apply.

    A layer, `Layers/<name>`, holds what only some hosts compile, as the
    shared engine directory does for every host: patches listed in its
    `Patches/series`, overlay sources under `Overlay`, and the reviewed
    hashes of the files its patches change in `host-inputs.json`, each
    taken as the layers before it left the file. The desktop shell's
    sources are a layer Windows and Linux share; Windows' branding is
    Windows' own. The Mac adds none.
    """
    return [] if host == MAC else list(profile(host, None, repo).get("layers", []))


def layer_roots(host: str = MAC, repo: Path = REPO) -> list:
    """The shared engine directory, then each of `host`'s layers, in the order they apply."""
    return [repo / "CrestEngines/Chromium", *(repo / LAYERS / name for name in host_layers(host, repo))]


def patch_sections(text: str) -> list:
    """Each file a unified diff changes, as (path, that file's diff), in order."""
    starts = list(re.finditer(r"^--- a/(\S+)\n\+\+\+ b/(\S+)\n", text, re.MULTILINE))
    sections = []
    for index, start in enumerate(starts):
        if start[1] != start[2]:
            raise ValueError(f"A host patch section renames {start[1]}")
        end = starts[index + 1].start() if index + 1 < len(starts) else len(text)
        sections.append((start[1], text[start.start():end]))
    return sections


def layer_patch(root: Path) -> str:
    """One layer's patches, those its `Patches/series` lists, as one diff in order."""
    patches = root / "Patches"
    combined = []
    for line in (patches / "series").read_text(encoding="utf-8").splitlines():
        name = line.split("#", 1)[0].strip()
        if not name:
            continue
        sections = patch_sections((patches / name).read_text(encoding="utf-8"))
        files = [path for path, _ in sections]
        if not sections or len(set(files)) != len(files):
            raise ValueError(f"{name} must change each of its files exactly once")
        combined += [section for _, section in sections]
    return "".join(combined)


def host_patch(repo: Path, host: str = MAC) -> str:
    """`host`'s patches, the shared series and then each of its layers', as one diff in the order they apply.

    A file may appear in more than one patch; a later section applies to the
    earlier ones' result, so reversing the host reverses the sections' order.
    """
    return "".join(layer_patch(root) for root in layer_roots(host, repo))


def headers(host: str) -> tuple:
    """The headers engine:apply copies into `host`'s source."""
    return (*HEADERS, MAC_HEADER) if host == MAC else HEADERS


def sha256(path) -> str:
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(url: str, destination: Path, digest: str | None = None) -> Path:
    """`url` downloaded to `destination` once, checked against its SHA-256 `digest` when given. Each
    download writes a temporary file of its own and installs it whole, so concurrent runs never share one."""
    if destination.is_file() and (digest is None or sha256(destination) == digest):
        return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=destination.parent, prefix=destination.name + ".", suffix=".partial")
    partial = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as output, urllib.request.urlopen(url, timeout=300) as response:
            shutil.copyfileobj(response, output)
        if digest is not None and sha256(partial) != digest:
            raise ValueError(f"Downloaded file does not match its pinned digest: {url}")
        partial.replace(destination)
    finally:
        partial.unlink(missing_ok=True)
    return destination


def building() -> bool:
    """Whether a Ninja build of a Chromium tree is running. Windows lists no
    process's arguments without elevation, so there any Ninja counts."""
    if os.name == "nt":
        processes = subprocess.check_output(["tasklist", "/FI", "IMAGENAME eq ninja.exe", "/FO", "CSV", "/NH"], text=True)
        return "ninja.exe" in processes.lower()
    processes = subprocess.check_output(["ps", "-axo", "comm=,args="], text=True)
    return any("ninja" in line.split()[0] and "CrestBaseline" in line for line in processes.splitlines() if line.split())


def executable(name: str, host: str) -> str:
    """A program's file name on `host`."""
    return f"{name}.exe" if host == WINDOWS else name


def gn(source: Path, host: str) -> Path:
    """The GN binary preparation puts beside the build output."""
    return source / "out/CrestBaseline" / executable("gn", host)


def patch_tool() -> str:
    """GNU patch. Windows has none of its own; Git for Windows carries it."""
    found = shutil.which("patch")
    if found:
        return found
    git = shutil.which("git")
    if git:
        for candidate in (Path(git).resolve().parents[1] / "usr/bin/patch.exe",
                          Path(git).resolve().parents[2] / "usr/bin/patch.exe"):
            if candidate.is_file():
                return str(candidate)
    raise SystemExit("GNU patch is required; on Windows install Git for Windows, which carries it")


def visual_studio() -> Path:
    """The newest Visual Studio with the C++ tools, which Chromium's Windows
    build locates its compiler libraries and SDK through."""
    installer = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Microsoft Visual Studio/Installer/vswhere.exe"
    if not installer.is_file():
        raise SystemExit("Visual Studio is not installed; Chromium's Windows build needs Visual Studio 2026 with C++")
    found = subprocess.run([str(installer), "-latest", "-prerelease", "-products", "*", "-requires",
                            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
                           capture_output=True, text=True, check=True).stdout.strip()
    if not found:
        raise SystemExit("No Visual Studio installation has the C++ tools Chromium needs")
    return Path(found)


def build_environment(host: str, source: Path) -> dict:
    """The environment GN and the build run in. On Windows, Chromium uses the
    installed Visual Studio rather than Google's internal toolchain package,
    and its build steps that run `python3` by name, which depot_tools would
    provide, find the build's own Python that DEPS pins."""
    environment = dict(os.environ)
    if host == WINDOWS:
        studio = visual_studio()
        environment["DEPOT_TOOLS_WIN_TOOLCHAIN"] = "0"
        environment["vs2026_install"] = str(studio)
        environment["PYTHONUTF8"] = "1"
        python = source / "third_party/cpython3/host/bin"
        environment["PATH"] = f"{python}{os.pathsep}{environment.get('PATH', '')}"
    return environment


def gn_arguments(host: str) -> list:
    """What every `gn gen` adds for `host`. Chromium's `.gn` runs scripts with
    `python3`, which depot_tools provides on Windows; a tarball build has no
    depot_tools, so GN takes the Python running these scripts."""
    return [f"--script-executable={sys.executable}"] if host == WINDOWS else []
