#!/usr/bin/env python3
"""The machine Crest's Chromium is prepared and built on.

A host is the operating system and CPU the engine's toolchains run on, which
for now is also the engine it builds: `mac-arm64` builds the Mac engine and
`win-x64` the Windows one. The Mac host's preparation lives in the source lock
itself, which predates hosts; every other host has a profile in
`CrestEngines/Chromium/Hosts`, naming the toolchains DEPS pins for it, the
dependencies a Linux-exported source archive lacks for it, and its build
arguments. It also combines a host's patches in the order `engine:apply` installs them.
"""
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess

from input_key import repository_root  # noqa: E402

REPO = repository_root(__file__)
ENGINE = REPO / "CrestEngines/Chromium"
HOSTS = ENGINE / "Hosts"
LAYERS = "CrestEngines/Chromium/Layers"
MAC = "mac-arm64"
WINDOWS = "win-x64"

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


def is_windows(host: str) -> bool:
    return host.startswith("win-")


def profile(host: str, lock: dict) -> dict:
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
    path = HOSTS / f"{host}.json"
    if not path.is_file():
        raise SystemExit(f"No host profile at {path.relative_to(REPO)}")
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
    if host == MAC:
        return []
    path = repo / "CrestEngines/Chromium/Hosts" / f"{host}.json"
    if not path.is_file():
        raise SystemExit(f"No host profile at {path.relative_to(repo)}")
    return list(json.loads(path.read_text(encoding="utf-8")).get("layers", []))


def layer_roots(host: str = MAC, repo: Path = REPO) -> list:
    """The shared engine directory, then each of `host`'s layers, in the order they apply."""
    return [repo / "CrestEngines/Chromium", *(repo / LAYERS / name for name in host_layers(host, repo))]


SECTION = re.compile(r"^--- a/(\S+)\n\+\+\+ b/(\S+)\n", re.MULTILINE)


def patch_sections(text: str) -> list:
    """Each file a unified diff changes, as (path, that file's diff), in order."""
    starts = list(SECTION.finditer(text))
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


def host_inputs(repo: Path, host: str = MAC) -> dict:
    """The reviewed hashes of every file `host`'s patches change: as the
    pinned source holds it, and as the last of its layers leaves it.

    Each layer records a file as the layers before it left it, so a layer
    whose starting point is not where the one before ends means one of them
    was reviewed against other bytes.
    """
    merged = {}
    for root in layer_roots(host, repo):
        recorded = root / "host-inputs.json"
        layer = json.loads(recorded.read_text(encoding="utf-8"))
        changed = {path for path, _ in patch_sections(layer_patch(root))}
        if set(layer) != changed:
            raise ValueError(f"{recorded.relative_to(repo)} does not cover exactly the files its layer's patches change")
        for name, states in layer.items():
            if name not in merged:
                merged[name] = dict(states)
            elif merged[name]["after"] != states["before"]:
                raise ValueError(f"{root.name} starts {name} from other bytes than the layers before it leave")
            else:
                merged[name] = {"before": merged[name]["before"], "after": states["after"]}
    return merged


def executable(name: str, host: str) -> str:
    """A program's file name on `host`."""
    return f"{name}.exe" if is_windows(host) else name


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
    if is_windows(host):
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
    import sys
    return [f"--script-executable={sys.executable}"] if is_windows(host) else []
