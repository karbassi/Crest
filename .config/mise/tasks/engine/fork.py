#!/usr/bin/env python3
#MISE description="Maintainers: build, advance and check Crest's Chromium fork on the build Mac"
#MISE hide=true
#MISE raw_args=true
"""Manage Crest's Chromium fork without relying on an agent's temporary directory."""
from __future__ import annotations

import argparse
import contextlib
import difflib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
from chromium_fork import (ADVANCING, COMPILED, ENGINE, PREPARE_FREE_GIB, REPO, Workspace, building, download,
                           download_profile, exclusive_workspace, prune_downloads, prune_sources, read_json,
                           release_feed, release_notes, release_version, remember_host_times, remove_path, run,
                           select_update, sha256, stable_milestone, timed, upstream_releases, write_json)
import chromium_engine
import chromium_host

REPOSITORY = "crest-browser/Crest"

ARCHIVE = "https://commondatastorage.googleapis.com/chromium-browser-official/chromium-{version}-lite.tar.xz"
CIPD = "https://chrome-infra-packages.appspot.com/prpc/cipd.Repository/ResolveVersion"
# A DEPS below src is read as part of Chromium, not as its own standalone checkout.
DEPS_EMBEDDED = {"build_with_chromium": True, "dawn_standalone": False}
CIPD_PLATFORM = {"platform": "mac-arm64", "os": "mac", "arch": "arm64"}
# Upstream files an update reads to find what changed under Crest's overlay and packaging.
HELPER_LIST = "chrome/installer/mac/signing/parts.py"
HELPER_APP = re.compile(r"Helpers/\{0\.product\} Helper( \([^)]+\))?\.app")
ANNOTATIONS = "tools/traffic_annotation/summary/annotations.xml"
ANNOTATION = re.compile(r'<item id="([^"]+)"')
PURE_VIRTUAL = re.compile(r"\bvirtual\s[^;{}]*?=\s*0\s*;")
INCLUDE = re.compile(r'^\s*#\s*(?:include|import)\s+"([^"]+)"', re.MULTILINE)


class ArchiveNotPublished(ValueError):
    """Google publishes a release's source archive a few hours after the release."""


def within_directories(root, path):
    """Whether every directory between `root` and `path` is a real directory rather than a link."""
    current = root
    for part in path.relative_to(root).parts[:-1]:
        current = current / part
        if current.is_symlink() or not current.is_dir():
            return False
    return True


def make_directory(root, path):
    """Make `path` a directory, replacing any file or link at it or above it within `root`."""
    current = root
    for part in path.relative_to(root).parts:
        current = current / part
        if current.is_symlink() or (current.exists() and not current.is_dir()):
            current.unlink()
        current.mkdir(exist_ok=True)


def advance(pinned, target, previous_archive):
    """Move the built tree of `pinned` in place to `target`'s release, rewriting only the files that release changes.

    For a release on the same milestone whose toolchains and tools are
    unchanged, which `plan_update` decides. Files the new archive leaves as
    they were keep their timestamps, so Ninja recompiles only what the release
    changed. The tree takes the target's directory; Crest's host is reversed
    here and installed again by the next build.
    """
    if building():
        raise ValueError("Wait for the active Chromium build before advancing its source")
    installed = read_json(pinned.directory / "host.json")
    for name, hashes in installed["inputs"].items():
        if sha256(pinned.source / name) != hashes["after"]:
            raise ValueError(f"Locally modified host source: {name}")
    if target.directory.exists():
        raise ValueError(f"A source for {target.lock['chromium']['version']} already exists at {target.directory}")
    archive = pinned.downloads / Path(target.lock["chromium"]["sourceArchive"]).name
    if sha256(archive) != target.lock["chromium"]["sourceArchiveSha256"]:
        raise ValueError("The new source archive does not match the lock")
    write_json(pinned.directory / ADVANCING, {"from": pinned.lock["chromium"]["version"],
                                              "to": target.lock["chromium"]["version"]})
    # The next build installs the host again; the files it gives their old bytes keep their timestamps.
    remember_host_times(pinned.directory, pinned.source, installed["inputs"])
    subprocess.run(["patch", "--batch", "--fuzz=0", "-R", "-p1", "-s"], cwd=pinned.source, text=True, check=True,
                   input=chromium_engine.reversed_patch(installed["patch"]))
    # Preparation puts the Mac toolchains and pinned tools at these paths; the
    # archive's own copies there are for the Linux host that exported it.
    tools = tuple(path.removeprefix("src/") + "/" for path in [*target.lock["dependencies"], *target.lock["cipd"]])
    build_patched = {}
    for relative in target.lock["crestPatches"]:
        for path, _ in chromium_engine.patch_sections((pinned.repo / ENGINE / relative).read_text()):
            build_patched.setdefault(path, []).append(relative)
    changed, names, originals = [], set(), {}
    for name, member, stream in archive_members(archive):
        names.add(name)
        path = pinned.source / name
        if name.startswith(tools):
            continue
        # A release can turn a file into a directory or the reverse; whatever
        # is in the way of the member's own type goes first.
        if member.isdir():
            if not path.is_dir() or path.is_symlink():
                make_directory(pinned.source, path)
                changed.append(name)
            continue
        if not path.parent.is_dir():
            make_directory(pinned.source, path.parent)
        if member.issym():
            if path.is_symlink() and os.readlink(path) == member.linkname:
                continue
            remove_path(path)
            path.symlink_to(member.linkname)
            changed.append(name)
        elif member.isfile():
            data = stream.extractfile(member).read()
            # The mode preparation's "tar" extraction filter leaves a file.
            mode = stat.S_IMODE(member.mode) & 0o755
            if name in build_patched:
                originals[name] = data
                continue
            if not path.is_symlink() and path.is_file() and path.stat().st_size == len(data) and path.read_bytes() == data:
                # Same contents: a new mode is applied, and the timestamp is kept.
                if stat.S_IMODE(path.stat().st_mode) != mode:
                    path.chmod(mode)
                    changed.append(name)
                continue
            if path.is_symlink() or path.is_dir():
                remove_path(path)
            path.write_bytes(data)
            path.chmod(mode)
            changed.append(name)
    # Crest's build adjustments, applied to the new release's copies of the files they change.
    with tempfile.TemporaryDirectory(prefix="crest-advance-") as temporary:
        scratch = Path(temporary)
        for name, data in originals.items():
            (scratch / name).parent.mkdir(parents=True, exist_ok=True)
            (scratch / name).write_bytes(data)
        for relative in target.lock["crestPatches"]:
            run("patch", "--batch", "-p1", "--forward", "--fuzz=0", "-s", "--input", pinned.repo / ENGINE / relative,
                cwd=scratch)
        for name in originals:
            if (pinned.source / name).read_bytes() != (scratch / name).read_bytes():
                shutil.copyfile(scratch / name, pinned.source / name)
                changed.append(name)
    removed = []
    for name, member, _ in archive_members(previous_archive):
        path = pinned.source / name
        # A directory the release replaced with a link leads elsewhere in the tree,
        # possibly to a file the release just installed; nothing is removed through it.
        if (name not in names and not name.startswith(tools) and not member.isdir()
                and within_directories(pinned.source, path) and (path.exists() or path.is_symlink())):
            path.unlink()
            removed.append(name)
    # Directories the release no longer has, as a fresh source wouldn't have
    # them, deepest first so a parent is looked at after its children.
    parents = {parent for name in removed for parent in Path(name).parents if parent != Path(".")}
    for parent in sorted(parents, key=lambda parent: len(parent.parts), reverse=True):
        directory = pinned.source / parent
        if (parent.as_posix() not in names and within_directories(pinned.source, directory) and directory.is_dir()
                and not directory.is_symlink() and not any(directory.iterdir())):
            directory.rmdir()
    if any(name.startswith("tools/gn/") for name in changed + removed):
        output = pinned.source / "out/CrestBaseline"
        run(sys.executable, pinned.source / "tools/gn/bootstrap/bootstrap.py", "-o", output / "gn",
            "--skip-generate-buildfiles", cwd=pinned.source)
        shutil.copy2(output / "gn", pinned.source / "buildtools/mac/gn")
    (pinned.directory / "host.json").rename(pinned.directory / "host-previous.json")
    pinned.directory.rename(target.directory)
    write_json(target.directory / "prepared.json", {"preparationKey": target.key})
    write_json(target.directory / "advanced.json", {"from": pinned.lock["chromium"]["version"],
        "to": target.lock["chromium"]["version"], "changed": sorted(changed), "removed": sorted(removed)})
    (target.directory / ADVANCING).unlink()
    return {"changed": len(changed), "removed": len(removed)}


def refresh_host_inputs(repo, source, installed=None):
    """Check the host patches apply without fuzz before pinning new upstream bytes."""
    host = repo / ENGINE
    patch = chromium_engine.host_patch(repo)
    names = list(dict.fromkeys(name for name, _ in chromium_engine.patch_sections(patch)))
    if not names:
        raise ValueError("The host patches change no files")
    hashes = {}
    with tempfile.TemporaryDirectory(prefix="host-refresh-") as temporary:
        root = Path(temporary)
        previous = read_json(installed) if installed and installed.exists() else None
        copied_names = set(names) | (set(previous["inputs"]) if previous else set())
        for name in copied_names:
            relative = Path(name)
            if relative.is_absolute() or ".." in relative.parts:
                raise ValueError("Invalid path in host patch")
            destination = root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / relative, destination)
        if previous:
            for name, expected in previous["inputs"].items():
                if sha256(root / name) != expected["after"]:
                    raise ValueError(f"Existing update workspace has a modified host: {name}")
            # A retried update may already have its host installed. Reconstruct
            # pristine inputs in the temporary copy, leaving the live build intact.
            subprocess.run(["patch", "--batch", "--fuzz=0", "-R", "-p1"],
                           input=chromium_engine.reversed_patch(previous["patch"]), cwd=root, text=True, check=True)
        for name in names:
            hashes[name] = {"before": sha256(root / name)}
        subprocess.run(["patch", "--batch", "--fuzz=0", "--forward", "-p1"], input=patch, cwd=root, text=True, check=True)
        for name in names:
            hashes[name]["after"] = sha256(root / name)
    write_json(host / "host-inputs.json", hashes)


def resolve_cipd(package, version):
    """The SHA-256 instance digest CIPD holds for `package` at `version`."""
    request = urllib.request.Request(CIPD, data=json.dumps({"package": package, "version": version}).encode(),
                                     headers={"Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=60) as response:
        # pRPC prefixes its JSON with an anti-XSSI line.
        instance = json.loads(response.read().decode().split("\n", 1)[1])["instance"]
    if instance["hashAlgo"] != "SHA256":
        raise ValueError(f"CIPD returned an unexpected digest for {package}")
    return instance["hexDigest"]


def deps_cipd(deps_text, directory):
    """{checkout path: [(package, version, version file)]} for the CIPD packages a DEPS file pins on this host.

    `directory` is where the DEPS file sits in the checkout, such as "src/". An
    entry whose condition is false on this host, such as an Android one, is not
    part of this build. A version kept in a file comes back as that file's
    checkout path, with no version, for the caller to read; any other form is
    an error rather than a package left out.
    """
    scope = {}
    exec(deps_text, {"Var": lambda name: "{" + name + "}", "Str": str}, scope)
    variables = {**scope.get("vars", {}), **chromium_host.MAC_DEPS_VARIABLES,
                 **(DEPS_EMBEDDED if directory != "src/" else {})}

    class Variables(dict):
        def __missing__(self, _):
            return False

    def applies(condition):
        return not condition or bool(eval(condition, {"__builtins__": {}}, Variables(variables)))

    def expand(text):
        text = re.sub(r"\$\{\{(\w+)\}\}", lambda match: CIPD_PLATFORM[match.group(1)], text)
        return re.sub(r"\{(\w+)\}", lambda match: str(variables[match.group(1)]), text)

    prefix = directory if scope.get("use_relative_paths") else ""
    packages = {}
    for path, dependency in scope["deps"].items():
        if not isinstance(dependency, dict) or dependency.get("dep_type") != "cipd":
            continue
        if not applies(dependency.get("condition")):
            continue
        for item in dependency["packages"]:
            if "version" in item:
                pinned = (expand(item["version"]), None)
            elif "version_file" in item:
                pinned = (None, directory + item["version_file"])
            else:
                raise ValueError(f"DEPS pins {prefix + path} in a form Crest does not read: {sorted(item)}")
            packages.setdefault(prefix + path, []).append((expand(item["package"]), *pinned))
    return packages


def archive_members(archive):
    """Each (path below the top directory, member, stream) of a source archive, decompressed on every core."""
    process = subprocess.Popen(["xz", "-dc", "-T0", str(archive)], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|") as stream:
            for member in stream:
                name = member.name.split("/", 1)[1] if "/" in member.name else ""
                if name:
                    yield name, member, stream
        # The archive's trailing padding follows its last member.
        while process.stdout.read(1 << 20):
            pass
        if process.wait():
            raise ValueError(f"Could not decompress {archive.name}")
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        process.stdout.close()


def read_archive(archive, names):
    """{path: bytes} for the regular files at `names` below the archive's top directory; absent ones are left out."""
    wanted, found = set(names), {}
    for name, member, stream in archive_members(archive):
        if name in wanted and member.isfile():
            found[name] = stream.extractfile(member).read()
            if len(found) == len(wanted):
                break
    return found


def archive_files(archive, version, paths):
    """{checkout path: text} for files under src in the Chromium source archive."""
    found = read_archive(archive, [path.removeprefix("src/") for path in paths])
    if missing := sorted(path for path in paths if path.removeprefix("src/") not in found):
        raise ValueError(f"The source archive is missing {', '.join(missing)}")
    return {path: found[path.removeprefix("src/")].decode() for path in paths}


def candidate_lock(repo, root, version):
    """The source lock for Chrome `version`, resolved from its own DEPS; the running build is untouched."""
    lock = read_json(repo / ENGINE / "source.lock.json")
    if release_version(version) <= release_version(lock["chromium"]["version"]):
        raise ValueError("Upstream updates must advance the pinned release")
    url = ARCHIVE.format(version=version)
    try:
        with urllib.request.urlopen(url + ".hashes", timeout=120) as response:
            manifest = response.read().decode()
    except urllib.error.HTTPError as error:
        raise ArchiveNotPublished(f"Chromium has not published the {version} source archive yet") from error
    checksums = re.findall(r"^sha256\s+([a-f0-9]{64})\s+(\S+)\s*$", manifest, re.MULTILINE)
    if len(checksums) != 1 or checksums[0][1] != url.rsplit("/", 1)[1]:
        raise ValueError("Source manifest does not identify the requested archive")
    lock["chromium"] = {"version": version, "sourceArchive": url,
                        "hashManifest": manifest, "sourceArchiveSha256": checksums[0][0]}
    archive = root / "downloads" / url.rsplit("/", 1)[1]
    if not archive.is_file() or sha256(archive) != checksums[0][0]:
        download(url, archive)
        if sha256(archive) != checksums[0][0]:
            raise ValueError("Chromium source archive does not match its published manifest")
    # The archive's own DEPS names the CIPD tool versions and the PGO profile.
    deps = ("src/", "src/third_party/dawn/", "src/third_party/devtools-frontend/src/")
    profile_files = {cpu: "src/" + architecture["pgoProfileFile"] for cpu, architecture in lock["architectures"].items()}
    found = archive_files(archive, version, [directory + "DEPS" for directory in deps] + list(profile_files.values()))
    packages = {}
    for directory in deps:
        for path, entries in deps_cipd(found[directory + "DEPS"], directory).items():
            packages.setdefault(path, []).extend(entries)
    chosen = {}
    for path, pinned in lock["cipd"].items():
        entries = packages.get(path, [])
        matching = [entry for entry in entries if entry[0] == pinned["package"]] or entries
        if len(matching) != 1:
            raise ValueError(f"DEPS pins several packages at {path}" if entries else f"DEPS no longer pins {path}")
        chosen[path] = matching[0]
    version_files = sorted({version_file for _, _, version_file in chosen.values() if version_file})
    versions = archive_files(archive, version, version_files) if version_files else {}
    for path, (package, package_version, version_file) in chosen.items():
        package_version = versions[version_file].strip() if version_file else package_version
        pinned = lock["cipd"][path]
        if (package, package_version) != (pinned["package"], pinned["version"]):
            lock["cipd"][path] = {"package": package, "version": package_version,
                                  "sha256": resolve_cipd(package, package_version)}
    for cpu, profile_file in profile_files.items():
        profile_name = found[profile_file].strip()
        profile = download_profile(root, {"pgoProfile": profile_name})
        lock["architectures"][cpu].update(pgoProfile=profile_name, pgoSHA256=sha256(profile))
    return lock


def apply_section(text, path, section):
    """`text`, the file at `path`, with one patch section applied without fuzz, or None when it does not apply."""
    with tempfile.TemporaryDirectory(prefix="crest-section-") as temporary:
        target = Path(temporary) / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        # --forward: a patch whose change the file already has must not pass by applying in reverse.
        result = subprocess.run(["patch", "--batch", "--forward", "--fuzz=0", "-p1", "-s", "--no-backup-if-mismatch"],
                                input=section, cwd=temporary, text=True, capture_output=True)
        return target.read_text() if result.returncode == 0 else None


def merge_three_way(ours, base, theirs):
    """(merged text, whether it conflicts) for Crest's change from `base` to `ours` carried onto `theirs`."""
    with tempfile.TemporaryDirectory(prefix="crest-merge-") as temporary:
        files = [Path(temporary) / name for name in ("ours", "base", "theirs")]
        for file, text in zip(files, (ours, base, theirs)):
            file.write_text(text)
        result = subprocess.run(["git", "merge-file", "-p", "--diff3", "-L", "crest", "-L", "pinned", "-L", "release",
                                 *map(str, files)], capture_output=True, text=True)
    if result.returncode < 0 or result.returncode > 127:
        raise ValueError("git merge-file failed")
    return result.stdout, result.returncode > 0


def rebase_patches(repo, pinned, release, report):
    """Carry each host patch from the pinned upstream files to a new release's, in series order.

    `pinned` and `release` map each patched path to its upstream text; a path
    the release lacks maps to None. A section that applies to the release's file
    without fuzz is kept, including one already rebased for that release.
    Otherwise Crest's change is merged three ways onto the release's file: a
    clean merge gives a rebased section, and a conflicting one is written with
    diff3 markers; a merge that leaves the release's file as it is means the
    release already has Crest's change, and the section is dropped. Writes the
    rebased patch files, conflicts and `report.json` below `report`, and returns
    {patch: {path: status}}, where each status is unchanged, applies, rebased,
    upstream, conflict or missing.
    """
    patches = repo / ENGINE / "Patches"
    series = [line.split("#", 1)[0].strip() for line in (patches / "series").read_text().splitlines()]
    shutil.rmtree(report / "Patches", ignore_errors=True)
    shutil.rmtree(report / "conflicts", ignore_errors=True)
    (report / "Patches").mkdir(parents=True)
    before, after = dict(pinned), dict(release)
    results = {}
    for name in filter(None, series):
        text = (patches / name).read_text()
        header, sections = text[:text.index("--- a/")], []
        for path, section in chromium_engine.patch_sections(text):
            base, theirs = before[path], after[path]
            # A section rebased for the release no longer applies to the pinned file,
            # which then has no known state for the patches after it.
            ours = apply_section(base, path, section) if base is not None else None
            before[path] = ours
            if theirs is None:
                status = "missing"
            elif (applied := apply_section(theirs, path, section)) is not None:
                status, after[path] = ("unchanged" if base == theirs else "applies"), applied
            else:
                merged, conflicted = merge_three_way(ours, base, theirs) if ours is not None else (section, True)
                if conflicted:
                    status = "conflict"
                    conflict = report / "conflicts" / name / path
                    conflict.parent.mkdir(parents=True, exist_ok=True)
                    conflict.write_text(merged)
                elif merged == theirs:
                    results.setdefault(name, {})[path] = "upstream"
                    continue
                else:
                    status = "rebased"
                    section = "".join(difflib.unified_diff(theirs.splitlines(keepends=True),
                                                           merged.splitlines(keepends=True), f"a/{path}", f"b/{path}"))
                    after[path] = merged
            results.setdefault(name, {})[path] = status
            sections.append(section)
        (report / "Patches" / name).write_text(header + "".join(sections))
    write_json(report / "report.json", results)
    return results


def check_build_patches(repo, lock, release):
    """{patch: "applies" or "fails"} for the lock's build adjustments, applied in order to the release's files.

    Preparation and an advance both apply them without fuzz, so a release they
    no longer fit must stop before either touches a source.
    """
    results = {}
    with tempfile.TemporaryDirectory(prefix="crest-build-patches-") as temporary:
        scratch = Path(temporary)
        for path, data in release.items():
            if data is not None:
                (scratch / path).parent.mkdir(parents=True, exist_ok=True)
                (scratch / path).write_bytes(data)
        for relative in lock["crestPatches"]:
            result = subprocess.run(["patch", "--batch", "--forward", "--fuzz=0", "-p1", "-s", "--no-backup-if-mismatch",
                                     "--input", str(repo / ENGINE / relative)], cwd=scratch, capture_output=True, text=True)
            results[relative] = "applies" if result.returncode == 0 else "fails"
    return results


def interface_changes(pinned, release):
    """{header: {"added": [...], "removed": [...]}} for the pure virtual methods that changed in each header."""
    changes = {}
    for header in sorted(set(pinned) | set(release)):
        old, new = ({" ".join(item.split()) for item in PURE_VIRTUAL.findall((files.get(header) or b"").decode(errors="replace"))}
                    for files in (pinned, release))
        if old != new:
            changes[header] = {"added": sorted(new - old), "removed": sorted(old - new)}
    return changes


def advance_obstacles(lock, candidate, pinned_toolchains, release_toolchains):
    """Why the built tree can't move to `candidate`'s release in place; none when only the source changes.

    A new milestone, a toolchain its DEPS fetches or a tool the lock pins would
    leave stale compilers or tools in an advanced tree.
    """
    version = candidate["chromium"]["version"]
    reasons = []
    if release_version(version)[0] != release_version(lock["chromium"]["version"])[0]:
        reasons.append(f"{version} starts milestone {release_version(version)[0]}")
    reasons += [f"DEPS changes the toolchain at {path}" for path in lock["dependencies"]
                if pinned_toolchains.get(path) != release_toolchains.get(path)]
    reasons += [f"The pinned tool at {path} changes" for path in sorted(set(lock["cipd"]) | set(candidate["cipd"]))
                if candidate["cipd"].get(path) != lock["cipd"].get(path)]
    return reasons


def plan_update(repo, root, version, allow_major=False, report=None):
    """Decide how to move the pinned engine to `version` and check Crest's patches against it, changing nothing.

    The path is "advance" when the release keeps the milestone, every toolchain
    DEPS fetches and every pinned tool: the built tree then moves in place and
    Ninja recompiles only what changed. Anything else needs a "fresh" source.
    The plan also reports whether the PGO profile rolled, which recompiles
    everything; how each host patch carries over; the pure virtual methods that
    changed in the headers the overlay includes; helper apps packaging doesn't
    know; and the network traffic annotations the request review must look at.
    """
    lock = read_json(repo / ENGINE / "source.lock.json")
    current = lock["chromium"]["version"]
    milestone = release_version(version)[0] != release_version(current)[0]
    if milestone and not allow_major:
        raise ValueError(f"{version} is a new milestone; pass --allow-major to plan it")
    report = report or root / "reports" / version
    report.mkdir(parents=True, exist_ok=True)
    candidate = candidate_lock(repo, root, version)
    pinned_archive = root / "downloads" / Path(lock["chromium"]["sourceArchive"]).name
    if not pinned_archive.is_file() or sha256(pinned_archive) != lock["chromium"]["sourceArchiveSha256"]:
        download(lock["chromium"]["sourceArchive"], pinned_archive)
        if sha256(pinned_archive) != lock["chromium"]["sourceArchiveSha256"]:
            raise ValueError("The pinned source archive does not match the lock")
    release_archive = root / "downloads" / Path(candidate["chromium"]["sourceArchive"]).name
    patched = list(dict.fromkeys(path for path, _ in chromium_engine.patch_sections(chromium_engine.host_patch(repo))))
    overlay = repo / ENGINE / "Overlay"
    headers = sorted({name for path in overlay.rglob("*") if path.is_file() and path.suffix in (".h", *COMPILED)
                      for name in INCLUDE.findall(path.read_text(errors="replace"))
                      if not (overlay / name).exists()})
    build_patched = {path for relative in candidate["crestPatches"]
                     for path, _ in chromium_engine.patch_sections((repo / ENGINE / relative).read_text())}
    names = {*patched, *headers, *build_patched, "DEPS", HELPER_LIST, ANNOTATIONS}
    pinned, release = read_archive(pinned_archive, names), read_archive(release_archive, names)
    if missing := sorted(set(patched) - set(pinned)):
        raise ValueError(f"The pinned archive lacks patched files: {', '.join(missing)}")

    reasons = advance_obstacles(lock, candidate, *(deps_dependencies(files["DEPS"]) for files in (pinned, release)))
    patches = rebase_patches(repo, {path: pinned[path].decode() for path in patched},
                             {path: release[path].decode() if path in release else None for path in patched}, report)
    helpers = {kind or "" for kind in HELPER_APP.findall(release.get(HELPER_LIST, b"").decode())}
    annotations = [set(ANNOTATION.findall(files.get(ANNOTATIONS, b"").decode())) for files in (pinned, release)]
    plan = {
        "current": current, "version": version, "milestone": milestone,
        "path": "fresh" if reasons else "advance", "reasons": reasons,
        "pgoChanged": any(candidate["architectures"][cpu]["pgoProfile"] != architecture["pgoProfile"]
                          for cpu, architecture in lock["architectures"].items()),
        "patches": {status: sorted(f"{name}: {path}" for name, files in patches.items()
                                   for path, value in files.items() if value == status)
                    for status in ("applies", "rebased", "upstream", "conflict", "missing")},
        "buildPatches": check_build_patches(repo, candidate, {path: release.get(path) for path in build_patched}),
        "unchangedPatchedFiles": sum(value == "unchanged" for files in patches.values() for value in files.values()),
        "interfaceChanges": interface_changes({name: pinned.get(name) for name in headers},
                                              {name: release.get(name) for name in headers}),
        "unknownHelpers": sorted(helpers - set(chromium_engine.ENGINE_HELPER_KINDS)),
        "annotations": {"added": sorted(annotations[1] - annotations[0]),
                        "removed": sorted(annotations[0] - annotations[1])},
        "releaseNotes": release_notes(version),
        "report": str(report),
    }
    plan["blocked"] = (any(plan["patches"][status] for status in ("rebased", "upstream", "conflict", "missing"))
                       or "fails" in plan["buildPatches"].values())
    write_json(report / "plan.json", plan)
    write_json(report / "source.lock.json", candidate)
    return plan, candidate


def deps_dependencies(text):
    """The toolchains a DEPS file has preparation fetch for this host, read as engine:prepare reads them."""
    spec = importlib.util.spec_from_file_location("prepare_chromium", REPO / chromium_engine.STEPS["prepare"])
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with tempfile.TemporaryDirectory(prefix="crest-deps-") as temporary:
        (Path(temporary) / "DEPS").write_bytes(text)
        scope = module.deps_scope(Path(temporary))
    dependencies = module.deps_dependencies(scope, chromium_host.MAC_DEPS_VARIABLES)
    return {"src/" + path.removeprefix("src/"): value for path, value in dependencies.items()}


def make_room_for_milestone(root, pinned, workspace, pinned_key, repository=None):
    """Remove the pinned source when a new milestone's fresh source doesn't fit beside it.

    Once Google promotes a milestone to full stable, the one before it gets no
    more stable fixes, so its source only rebuilds an engine that isn't
    published yet. An unpublished pinned engine keeps its source, and the
    update stops saying how much space it needs.
    """
    free = shutil.disk_usage(root).free
    if free >= PREPARE_FREE_GIB * 1024**3 or not pinned.directory.is_dir() or pinned.directory == workspace.directory:
        return []
    repository = repository or os.environ.get("GITHUB_REPOSITORY") or REPOSITORY
    tag = chromium_engine.release_tag(pinned_key)
    if not chromium_engine.release_ready(chromium_engine.published_release(repository, pinned_key), pinned_key):
        version = workspace.lock["chromium"]["version"]
        raise ValueError(f"A fresh Chromium {version} source needs {PREPARE_FREE_GIB} GiB free and "
                         f"{free // 1024**3} GiB is free. The pinned engine {tag} isn't published, so its "
                         "source stays: publish it or free the space, then run the update again.")
    return prune_sources(root, {workspace.directory.name})


def prepare_update(repo, root, version, allow_major=False, timings=None, replace_published_pinned=False):
    """Plan the update, then prepare its source: the pinned tree advanced in place, or a fresh one.

    With `replace_published_pinned`, a milestone whose fresh source doesn't fit
    beside the pinned one removes the pinned source first, when its engine is
    published.
    """
    timings = {} if timings is None else timings
    with timed(timings, "plan"):
        plan, candidate = plan_update(repo, root, version, allow_major)
    print(json.dumps(plan, indent=2), flush=True)
    if plan["blocked"]:
        raise ValueError(f"Crest's patches don't apply to {version} as they are; review {plan['report']}")
    lock_path, host_path = repo / ENGINE / "source.lock.json", repo / ENGINE / "host-inputs.json"
    original_lock, original_host = lock_path.read_bytes(), host_path.read_bytes()
    pinned = Workspace(root, repo)
    # The pinned engine, whose source a milestone may replace once it is published.
    replace_pinned = replace_published_pinned and plan.get("milestone")
    pinned_key = chromium_engine.engine_key(repo) if replace_pinned else None
    if (pinned.directory / ADVANCING).exists():
        raise ValueError(f"An advance to a new release stopped partway at {pinned.directory}. Inspect it before updating.")
    # Only a pinned tree that a build installed Crest's host in can be reversed and advanced.
    can_advance = plan["path"] == "advance" and all((pinned.directory / name).is_file()
                                                    for name in ("prepared.json", "host.json"))
    try:
        write_json(lock_path, candidate)
        workspace = Workspace(root, repo)
        with timed(timings, "source"):
            if can_advance:
                previous = root / "downloads" / Path(pinned.lock["chromium"]["sourceArchive"]).name
                print(json.dumps(advance(pinned, workspace, previous)), flush=True)
                refresh_host_inputs(repo, workspace.source)
            else:
                # Every fresh source needs its own directory. Keep only the checkout's own,
                # which its branch still builds from, and this update's; any other is superseded.
                for name in prune_sources(root, {pinned.directory.name, workspace.directory.name}):
                    print(f"Removed superseded Chromium source {name}", flush=True)
                if replace_pinned:
                    for name in make_room_for_milestone(root, pinned, workspace, pinned_key):
                        print(f"Removed the pinned Chromium source {name}; its engine is published", flush=True)
                workspace.prepare()
                refresh_host_inputs(repo, workspace.source, workspace.directory / "host.json")
        return Workspace(root, repo), plan
    except BaseException:
        lock_path.write_bytes(original_lock)
        host_path.write_bytes(original_host)
        raise


def adopt(workspace, source):
    """Move an existing prepared source and build on the same volume into the workspace."""
    source = source.expanduser().resolve()
    if source == workspace.source:
        raise ValueError("This source is already in the managed workspace")
    processes = run("ps", "-axo", "comm=,args=", capture=True)
    for line in processes.splitlines():
        command = line.split()[0] if line.split() else ""
        if Path(command).name in ("ninja", "autoninja", "clang", "clang++", "rustc"):
            raise ValueError("Wait for active Chromium/compiler processes to finish before adopting the build")
    workspace.script("prepare", "--source", source, "--verify-only")
    validation = workspace.script("apply", "--source", source, capture=True)
    if "(after)" not in validation:
        raise ValueError("Adoption requires the current Crest host to be installed")
    for path in (REPO / ENGINE / "Overlay").rglob("*"):
        if path.is_file() and sha256(source / path.relative_to(REPO / ENGINE / "Overlay")) != sha256(path):
            raise ValueError(f"Source overlay differs from Crest: {path}")
    if workspace.directory.exists():
        raise ValueError(f"Destination already exists: {workspace.directory}")
    workspace.directory.mkdir(parents=True)
    # rename on the same volume preserves all output files without a second copy.
    source.rename(workspace.source)
    try:
        source.symlink_to(workspace.source, target_is_directory=True)
    except BaseException:
        workspace.source.rename(source)
        raise
    write_json(workspace.directory / "prepared.json", {"preparationKey": workspace.key})
    host = REPO / ENGINE
    overlay = {p.relative_to(host / "Overlay").as_posix(): sha256(p)
               for p in (host / "Overlay").rglob("*") if p.is_file()}
    write_json(workspace.directory / "host.json", {
        "patch": chromium_engine.host_patch(REPO),
        "inputs": read_json(host / "host-inputs.json"), "overlay": overlay,
    })
    write_json(workspace.root / "adoption.json", {"previousPath": str(source), "source": str(workspace.source)})
    print(f"Moved build to {workspace.source}; retained compatibility link at {source}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path,
                        default=Path(os.environ.get("CREST_CHROMIUM_WORKSPACE") or Path.home() / "Dev/CrestChromium"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("prune", help="Remove every prepared source except the one this checkout builds from")
    check = commands.add_parser("check-upstream")
    check.add_argument("--allow-major", action="store_true")
    adoption = commands.add_parser("adopt")
    adoption.add_argument("--source", type=Path, required=True)
    planning = commands.add_parser("plan", help="Check an upstream release against Crest's patches; changes nothing")
    planning.add_argument("--version", default="auto", help="A release on the fork's channel, or auto for the newest eligible")
    planning.add_argument("--allow-major", action="store_true")
    planning.add_argument("--report", type=Path, help="Where to write the plan, rebased patches and conflicts")
    planning.add_argument("--when-published", action="store_true",
                          help="Exit successfully without a plan while the release's source archive isn't published")
    for name in ("build", "update"):
        build = commands.add_parser(name)
        build.add_argument("--sdk", type=Path, required=True)
        build.add_argument("--ninja", type=Path, default=Path(shutil.which("ninja") or "ninja"))
        build.add_argument("--jobs", type=int, default=8)
        build.add_argument("--min-free-gib", type=int, default=15)
        if name == "update":
            build.add_argument("--version", required=True, help="A release on the fork's channel, or auto")
            build.add_argument("--allow-major", action="store_true")
            build.add_argument("--when-idle", action="store_true",
                               help="Exit successfully without building while another Chromium operation runs")
            build.add_argument("--replace-published-pinned", action="store_true",
                               help="For a milestone without room for a second source, remove the pinned source "
                                    "first if its engine is published")
    args = parser.parse_args()
    workspace = Workspace(args.workspace)
    policy = read_json(REPO / ENGINE / "fork.json")
    if getattr(args, "version", None) == "auto":
        plan = select_update(workspace.lock["chromium"]["version"], upstream_releases(policy), args.allow_major,
                             stable_milestone(release_feed()))
        if not plan["candidate"]:
            print(json.dumps(plan, indent=2))
            return
        args.version = plan["candidate"]
    if args.command == "status":
        key = chromium_engine.engine_key(REPO)
        print(json.dumps({"workspace": str(workspace.root), "source": str(workspace.source),
                          "prepared": (workspace.directory / "prepared.json").exists(),
                          "chromium": workspace.lock["chromium"]["version"],
                          "engineKey": key, "engineTag": chromium_engine.release_tag(key),
                          "policy": policy}, indent=2))
        return
    if args.command == "check-upstream":
        feed = release_feed()
        result = select_update(workspace.lock["chromium"]["version"], upstream_releases(policy), args.allow_major,
                               stable_milestone(feed))
        for field in ("candidate", "latest", "earlyStable"):
            if result[field] and result[field] != result["current"]:
                result[f"{field}Notes"] = release_notes(result[field], feed)
        print(json.dumps(result, indent=2))
        return
    if args.command == "plan":
        if args.version not in upstream_releases(policy):
            parser.error(f"{args.version} is not a {policy['upstream']['channel']} release")
        try:
            plan, _ = plan_update(REPO, workspace.root, args.version, args.allow_major, args.report)
        except ArchiveNotPublished as error:
            if not args.when_published:
                raise
            return skip(f"{error}; the next check plans it.")
        print(json.dumps(plan, indent=2))
        if output := os.environ.get("GITHUB_OUTPUT"):
            with Path(output).open("a") as stream:
                stream.write(f"blocked={str(plan['blocked']).lower()}\nreport={plan['report']}\n")
        return
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("Engine preparation and builds require an Apple Silicon Mac")
    if getattr(args, "when_idle", False) and building():
        return skip("A Chromium build is running in the workspace; this update waits for the next check.")
    with contextlib.ExitStack() as stack:
        try:
            stack.enter_context(exclusive_workspace(workspace.root))
        except ValueError:
            if getattr(args, "when_idle", False):
                return skip("Another Chromium operation owns the workspace; this update waits for the next check.")
            raise
        if args.command == "adopt":
            adopt(workspace, args.source)
            return
        if args.command == "prune":
            if not (workspace.directory / "prepared.json").is_file():
                parser.error(f"This checkout's Chromium {workspace.lock['chromium']['version']} source isn't prepared; "
                             "prune from the checkout whose engine the workspace builds")
            for name in prune_sources(workspace.root, {workspace.directory.name}):
                print(f"Removed Chromium source {name}")
            for name in prune_downloads(workspace.root, workspace.lock):
                print(f"Removed cached {name}")
            return
        timings, plan = {}, None
        if args.command == "update":
            current = workspace.lock["chromium"]["version"]
            if args.version not in upstream_releases(policy):
                parser.error(f"{args.version} is not a {policy['upstream']['channel']} release")
            if not args.allow_major and release_version(args.version)[0] != release_version(current)[0]:
                parser.error("Select a release on the current milestone, or explicitly pass --allow-major")
            if run("git", "-C", REPO, "status", "--porcelain", capture=True).strip():
                parser.error("Start an upstream update from a clean Crest checkout")
            workspace, plan = prepare_update(REPO, workspace.root, args.version, args.allow_major, timings,
                                             replace_published_pinned=args.replace_published_pinned)
        workspace.build(args.sdk, args.ninja.resolve(), args.jobs, args.min_free_gib, timings)
        key = chromium_engine.engine_key(REPO)
        receipt = {"engineKey": key, "chromium": workspace.lock["chromium"]["version"],
                   "source": str(workspace.source), "configuration": "performance",
                   "argsSHA256": {cpu: sha256(workspace.source / architecture["output"] / "args.gn")
                                  for cpu, architecture in workspace.lock["architectures"].items()},
                   "commit": run("git", "-C", REPO, "rev-parse", "HEAD", capture=True).strip(),
                   "secondsPerStep": timings}
        if plan:
            receipt |= {"path": plan["path"], "pgoChanged": plan["pgoChanged"], "plan": plan["report"]}
        write_json(workspace.root / "last-build.json", receipt)
        print(json.dumps(receipt, indent=2))
        if output := os.environ.get("GITHUB_OUTPUT"):
            with Path(output).open("a") as stream:
                stream.write(f"source={workspace.source}\nengine_tag={chromium_engine.release_tag(key)}\n"
                             f"plan={plan['report'] if plan else ''}\n")


def skip(reason):
    """End a scheduled update without building, leaving a notice in the run."""
    print(f"::notice title=Chromium::{reason}")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with Path(output).open("a") as stream:
            stream.write("skipped=true\n")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as error:
        raise SystemExit(str(error)) from error
