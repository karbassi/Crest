import hashlib
from pathlib import Path


def repository_root(start) -> Path:
    # ADR 0002: found by source lock, not depth, so moving keeps keys stable
    here = Path(start).resolve().parent
    return next((folder for folder in (here, *here.parents)
                 if (folder / "CrestEngines/Chromium/source.lock.json").is_file()), here)


def input_key(repo: Path, names, kind: str) -> str:
    # ADR 0002: case-sensitive path order so Windows computes the same key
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
