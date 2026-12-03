"""Identify the prebuilt Chromium engine a Crest source tree needs.

The engine — Chromium with Crest's host patch and overlay compiled in — takes
hours to build and cannot be built on a hosted runner, so releases download a
prebuilt engine published once per engine revision and host. Its key hashes
every input that is compiled into the engine: the pinned source lock, the host
patch and its reviewed input hashes, the overlay sources, the engine contract
headers copied into the tree, the scripts that prepare, configure and build it,
and the host's own inputs, such as the Mac's host header or the Windows host
profile and the layers it names. Anything else — the Swift UI framework, the desktop interface, the
native core, packaging — is built per release.
"""
import json
from pathlib import Path
import subprocess

# The build steps combine patches this way, so the code lives in chromium_host.py, which the key hashes.
from chromium_host import (  # noqa: F401
    LAYERS, MAC, host_inputs, host_layers, host_patch, layer_patch, layer_roots, patch_sections)
from input_key import input_key, location, repository_root

# Every helper app an engine may contain, by what follows "Chromium Helper" in
# its name, and whether V8 in it maps executable memory and so needs the JIT
# entitlement (chrome/installer/mac/signing/parts.py). A helper kind missing here
# stops packaging and publishing: a new kind needs a decision about its
# entitlements, and getting that wrong crashes every page in a signed build while
# passing everything that runs unsigned.
ENGINE_HELPER_NAME = "Chromium Helper"
ENGINE_HELPER_KINDS = {
    "": False,
    " (Renderer)": True,
    " (GPU)": True,
    " (Alerts)": False,
    " (Aperitif)": False,
    " (Aperitif Renderer)": True,
    " (Aperitif GPU)": True,
    " (Aperitif Alerts)": False,
}

ENGINE = "CrestEngines/Chromium"
REPO = repository_root(__file__)
# The steps that prepare, install the host into, configure and build an
# engine's source, each a task whose file is an engine input.
STEPS = {step: f".config/mise/tasks/engine/{step}.py" for step in ("prepare", "apply", "configure", "build")}

# Every engine's inputs, by name: the source, Crest's shared patches and overlay, the
# contracts the binding compiles against, and the scripts that prepare,
# configure and build it. Each host adds the inputs only its engine compiles,
# its own files and the layers its profile names, so changing one host's
# leaves every other host's published engine valid.
COMMON_INPUTS = (
    "CrestEngines/Chromium/source.lock.json",
    "CrestEngines/Chromium/host-inputs.json",
    "CrestEngines/Chromium/Patches",
    "CrestEngines/Chromium/Overlay",
    "CrestContracts/include/crest_core.h",
    "CrestContracts/include/crest_app.h",
    "CrestContracts/include/crest_engine.h",
    "CrestContracts/include/crest_engine_contract.h",
    "CrestCore/native/ContentFilter/include/crest_content_filter.h",
    *STEPS.values(),
    ".config/mise/lib/chromium_host.py",
)
HOST_INPUTS = {
    MAC: ("CrestEngines/Chromium/Apple/CrestChromiumHost.h",),
    "win-x64": ("CrestEngines/Chromium/Hosts/win-x64.json",),
}
# Where an input lives now when it has moved since it became an input, by its
# name. The key hashes each input under its name, so a move adds an entry here
# and every host's key, and the engine published under it, stays as it was.
MOVED_INPUTS = {}


def inputs(host: str = MAC, repo: Path = REPO) -> tuple:
    """Everything compiled into `host`'s engine. The Mac keeps the order it
    had before hosts, its host header among the common inputs."""
    if host not in HOST_INPUTS:
        raise SystemExit(f"No engine inputs for host {host}")
    if host == MAC:
        return (*COMMON_INPUTS[:4], *HOST_INPUTS[MAC], *COMMON_INPUTS[4:])
    return (*COMMON_INPUTS, *HOST_INPUTS[host], *(f"{LAYERS}/{name}" for name in host_layers(host, repo)))


def input_paths(host: str = MAC, repo: Path = REPO) -> tuple:
    """Where each of `host`'s inputs lives now, relative to the checkout."""
    return tuple(location(name, MOVED_INPUTS) for name in inputs(host, repo))


# Where the Mac engine's inputs live, which callers that predate hosts read:
# a later checkout extracts them from a release's tree to key its engine.
INPUTS = input_paths(MAC)


def unknown_engine_helpers(helpers) -> list:
    """The names among `helpers`, paths to helper apps, that are no known kind."""
    return sorted(path.name for path in helpers if path.stem.startswith(ENGINE_HELPER_NAME)
                  and path.stem.removeprefix(ENGINE_HELPER_NAME) not in ENGINE_HELPER_KINDS)


def engine_key(repo: Path, host: str = MAC) -> str:
    return input_key(repo, inputs(host, repo), MOVED_INPUTS, "engine")


def reversed_patch(text: str) -> str:
    """`text` with its sections in reverse order, for `patch -R`."""
    return "".join(section for _, section in reversed(patch_sections(text)))


def release_tag(key: str, host: str = MAC) -> str:
    """The Mac engine keeps the tag it had before hosts."""
    return f"chromium-engine-{key[:16]}" if host == MAC else f"chromium-engine-{host}-{key[:16]}"


def candidate_tag(key: str) -> str:
    """The draft release a built but unpublished engine waits in. Release
    packaging asks only for `release_tag`, so it never reads one."""
    return f"chromium-engine-candidate-{key[:16]}"


def asset_name(key: str, host: str = MAC) -> str:
    """The Mac's universal engine, or another host's own."""
    return f"Crest-Chromium-Engine-{key[:16]}-universal.zip" if host == MAC else f"Crest-Chromium-Engine-{key[:16]}-{host}.zip"


def release_ready(release, key, host=MAC):
    """Require a complete published engine matching the full input key."""
    if release is None or release.get("draft"):
        return False
    asset = asset_name(key, host)
    names = {item["name"] for item in release.get("assets", [])
             if item.get("state") == "uploaded" and item.get("size", 0) > 0}
    if key not in (release.get("body") or "") or not {asset, f"{asset}.sha256"} <= names:
        raise ValueError("Published engine is incomplete or has a different full input key; refusing to replace it")
    return True


def published_release(repository, key, host=MAC):
    result = subprocess.run(["gh", "api", f"repos/{repository}/releases/tags/{release_tag(key, host)}"],
                            capture_output=True, text=True)
    if result.returncode:
        if "(HTTP 404)" in result.stderr:
            return None
        raise RuntimeError(f"Cannot inspect the engine release: {result.stderr.strip()}")
    return json.loads(result.stdout)
