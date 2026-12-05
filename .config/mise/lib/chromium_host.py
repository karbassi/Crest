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
HEADERS = (
    "CrestContracts/include/crest_core.h",
    "CrestContracts/include/crest_app.h",
    "CrestContracts/include/crest_engine.h",
    "CrestContracts/include/crest_engine_contract.h",
    "CrestCore/native/ContentFilter/include/crest_content_filter.h",
)
MAC_HEADER = "CrestEngines/Chromium/Apple/CrestChromiumHost.h"

# ADR 0002: a source archive is not a Git tree, so DEPS takes gclient's non-Git variables
MAC_DEPS_VARIABLES = {"host_os": "mac", "host_cpu": "arm64", "checkout_mac": True, "checkout_arm64": True,
                      "non_git_source": True}


def detected() -> str:
    system, machine = platform.system(), platform.machine().lower()
    if system == "Darwin" and machine == "arm64":
        return MAC
    if system == "Windows" and machine in ("amd64", "x86_64"):
        return WINDOWS
    raise SystemExit(f"Crest's Chromium has no host profile for {system} {machine}")


def profile(host: str, lock: dict, repo: Path = REPO) -> dict:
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
    return [] if host == MAC else list(profile(host, None, repo).get("layers", []))


def layer_roots(host: str = MAC, repo: Path = REPO) -> list:
    return [repo / "CrestEngines/Chromium", *(repo / LAYERS / name for name in host_layers(host, repo))]


def patch_sections(text: str) -> list:
    starts = list(re.finditer(r"^--- a/(\S+)\n\+\+\+ b/(\S+)\n", text, re.MULTILINE))
    sections = []
    for index, start in enumerate(starts):
        if start[1] != start[2]:
            raise ValueError(f"A host patch section renames {start[1]}")
        end = starts[index + 1].start() if index + 1 < len(starts) else len(text)
        sections.append((start[1], text[start.start():end]))
    return sections


def layer_patch(root: Path) -> str:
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
    return "".join(layer_patch(root) for root in layer_roots(host, repo))


def headers(host: str) -> tuple:
    return (*HEADERS, MAC_HEADER) if host == MAC else HEADERS


def sha256(path) -> str:
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(url: str, destination: Path, digest: str | None = None) -> Path:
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
    # ADR 0002: Windows lists no process's arguments without elevation, so any Ninja counts
    if os.name == "nt":
        processes = subprocess.check_output(["tasklist", "/FI", "IMAGENAME eq ninja.exe", "/FO", "CSV", "/NH"], text=True)
        return "ninja.exe" in processes.lower()
    processes = subprocess.check_output(["ps", "-axo", "comm=,args="], text=True)
    return any("ninja" in line.split()[0] and "CrestBaseline" in line for line in processes.splitlines() if line.split())


def executable(name: str, host: str) -> str:
    return f"{name}.exe" if host == WINDOWS else name


def gn(source: Path, host: str) -> Path:
    return source / "out/CrestBaseline" / executable("gn", host)


def patch_tool() -> str:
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
    return [f"--script-executable={sys.executable}"] if host == WINDOWS else []
