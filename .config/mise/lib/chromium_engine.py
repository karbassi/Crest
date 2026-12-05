import json
from pathlib import Path
import subprocess

# ADR 0002: lives here because the engine key hashes how patches combine
from chromium_host import (  # noqa: F401
    HEADERS, LAYERS, MAC, MAC_HEADER, REPO, WINDOWS, host_layers, host_patch, layer_roots, patch_sections)
from input_key import input_key

# ADR 0004: a wrong JIT entitlement crashes only signed builds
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
STEPS = {step: f".config/mise/tasks/engine/{step}.py" for step in ("prepare", "apply", "configure", "build")}

COMMON_INPUTS = (
    "CrestEngines/Chromium/source.lock.json",
    "CrestEngines/Chromium/host-inputs.json",
    "CrestEngines/Chromium/Patches",
    "CrestEngines/Chromium/Overlay",
    *HEADERS,
    *STEPS.values(),
    ".config/mise/lib/chromium_host.py",
)
HOST_INPUTS = {
    MAC: (MAC_HEADER,),
    WINDOWS: ("CrestEngines/Chromium/Hosts/win-x64.json",),
}


def inputs(host: str = MAC, repo: Path = REPO) -> tuple:
    if host not in HOST_INPUTS:
        raise SystemExit(f"No engine inputs for host {host}")
    return (*COMMON_INPUTS, *HOST_INPUTS[host], *(f"{LAYERS}/{name}" for name in host_layers(host, repo)))


def unknown_engine_helpers(helpers) -> list:
    return sorted(path.name for path in helpers if path.stem.startswith(ENGINE_HELPER_NAME)
                  and path.stem.removeprefix(ENGINE_HELPER_NAME) not in ENGINE_HELPER_KINDS)


def engine_key(repo: Path, host: str = MAC) -> str:
    return input_key(repo, inputs(host, repo), "engine")


def reversed_patch(text: str) -> str:
    return "".join(section for _, section in reversed(patch_sections(text)))


def release_tag(key: str, host: str = MAC) -> str:
    # ADR 0002: Mac tag omits the host name, as it did before hosts existed
    return f"chromium-engine-{key[:16]}" if host == MAC else f"chromium-engine-{host}-{key[:16]}"


def asset_name(key: str, host: str = MAC) -> str:
    return f"Crest-Chromium-Engine-{key[:16]}-universal.zip" if host == MAC else f"Crest-Chromium-Engine-{key[:16]}-{host}.zip"


def release_ready(release, key, host=MAC):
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
