"""The key a prebuilt artifact is published under: a hash of its inputs.

The Chromium engine and the content filter each name their inputs. The key
hashes every file of every input under the input's name, never under where
the file lives now, so moving an input only updates its entry in the
artifact's map of moved inputs and leaves the key, and the published
artifact it names, as they were. An input's name is the path it had when it
became an input.

It runs under the Python 3.9 that Xcode's build phases find.
"""
import hashlib
from pathlib import Path

# A file at the root of every checkout.
ROOT_MARKER = "CrestEngines/Chromium/source.lock.json"


def repository_root(start) -> Path:
    """The checkout holding `start`: the nearest folder above it with the
    engine's source lock. The scripts the keys hash find the repository this
    way, not by how deep they sit, so moving one leaves its bytes, and the
    keys, as they were. Outside a checkout, as when an earlier release's
    scripts are extracted alone to read its key, it answers `start`'s own
    folder, and the caller passes the root it means."""
    here = Path(start).resolve().parent
    return next((folder for folder in (here, *here.parents) if (folder / ROOT_MARKER).is_file()), here)


def location(name: str, moved: dict) -> str:
    """Where the input named `name` lives now, relative to the checkout."""
    return moved.get(name, name)


def input_key(repo: Path, names, moved: dict, kind: str) -> str:
    """The key over `names`, each read from where `moved` says it is now.

    A directory's files are hashed in the order the Mac and Linux sort their
    paths, case and all: Windows compares paths without case and would hash
    them in another order, under a key no other machine computes.
    """
    digest = hashlib.sha256()
    for name in names:
        path = repo / location(name, moved)
        if path.is_dir():
            files = sorted((p for p in path.rglob("*") if p.is_file()), key=lambda p: p.relative_to(path).parts)
        else:
            files = [path]
        if not files or not all(p.is_file() for p in files):
            raise SystemExit(f"Missing {kind} input: {name}")
        for file in files:
            hashed = name if file == path else f"{name}/{file.relative_to(path).as_posix()}"
            digest.update(hashed.encode() + b"\0")
            digest.update(hashlib.sha256(file.read_bytes()).hexdigest().encode() + b"\n")
    return digest.hexdigest()
