"""The key a prebuilt artifact is published under: a hash of its inputs.

The Chromium engine and the content filter each name their inputs, by path
from the repository root. The key hashes every file of every input under that
path, so moving an input changes the key and needs the artifact published again.
"""
import hashlib
from pathlib import Path


def repository_root(start) -> Path:
    """The checkout holding `start`: the nearest folder above it with the
    engine's source lock. The scripts the keys hash find the repository this
    way, not by how deep they sit, so moving one leaves its bytes, and the
    keys, as they were. Outside a checkout, as when an earlier release's
    scripts are extracted alone to read its key, it answers `start`'s own
    folder, and the caller passes the root it means."""
    here = Path(start).resolve().parent
    return next((folder for folder in (here, *here.parents)
                 if (folder / "CrestEngines/Chromium/source.lock.json").is_file()), here)


def input_key(repo: Path, names, kind: str) -> str:
    """The key over `names`, paths relative to `repo`.

    A directory's files are hashed in the order the Mac and Linux sort their
    paths, case and all: Windows compares paths without case and would hash
    them in another order, under a key no other machine computes.
    """
    digest = hashlib.sha256()
    for name in names:
        path = repo / name
        files = sorted((p for p in path.rglob("*") if p.is_file()),
                       key=lambda p: p.relative_to(path).parts) if path.is_dir() else [path]
        if not files or not files[0].is_file():
            raise SystemExit(f"Missing {kind} input: {name}")
        for file in files:
            hashed = name if file == path else f"{name}/{file.relative_to(path).as_posix()}"
            digest.update(hashed.encode() + b"\0")
            digest.update(hashlib.sha256(file.read_bytes()).hexdigest().encode() + b"\n")
    return digest.hexdigest()
