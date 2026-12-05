# ADR 0006: version = anchor + first-parent commits; stdlib only

from __future__ import annotations

from dataclasses import dataclass
import pathlib
import re
import subprocess


VERSION_FILE_PATH = "Config/Version.xcconfig"
VERSION = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
MARKETING_VERSION = re.compile(r"^\s*MARKETING_VERSION\s*=\s*(\S+)\s*$", re.MULTILINE)


class VersionError(ValueError):
    """Crest's version cannot be computed for the commit."""


# MARK: - Types


@dataclass(frozen=True, order=True)
class Version:
    """A strict X.Y.Z marketing version, ordered numerically."""

    major: int
    minor: int
    patch: int

    @classmethod
    def parse(cls, text: str) -> Version:
        match = VERSION.fullmatch(text)
        if match is None:
            raise VersionError(f"'{text}' is not a strict X.Y.Z version")
        return cls(*(int(part) for part in match.groups()))

    @classmethod
    def from_version_file(cls, contents: str, source: str) -> Version:
        match = MARKETING_VERSION.search(contents)
        if match is None:
            raise VersionError(f"{source} does not define MARKETING_VERSION")
        return cls.parse(match.group(1))

    @property
    def line(self) -> str:
        return f"{self.major}.{self.minor}"

    def advanced(self, count: int) -> Version:
        """The version `count` patches further along the same line."""
        return Version(self.major, self.minor, self.patch + count)

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"


@dataclass(frozen=True)
class MainCommit:
    """A commit on main's first-parent history, with the version it carries."""

    sha: str
    # The committer date, YYYY-MM-DD.
    date: str
    version: Version


class VersionHistory:
    """The version of every commit on a first-parent history, from its first anchor on."""

    def __init__(self, commits: tuple[MainCommit, ...]) -> None:
        self.commits = commits
        self.by_sha = {commit.sha: commit for commit in commits}

    @classmethod
    def read(cls, repository_root: pathlib.Path, tip: str) -> VersionHistory:
        if git(repository_root, "rev-parse", "--is-shallow-repository") == "true":
            raise VersionError(
                "Crest's version is counted over the full history; "
                "fetch it with `git fetch --unshallow` first"
            )
        chain = [
            line.split(" ", 1)
            for line in reversed(git(repository_root, "log", "--first-parent", "--format=%H %cs", tip).splitlines())
        ]
        touching = git(repository_root, "log", "--first-parent", "--format=%H", tip, "--", VERSION_FILE_PATH).split()
        values = dict(zip(touching, version_file_values(repository_root, touching)))

        commits = []
        anchor: Version | None = None
        offset = 0
        for sha, date in chain:
            value = values.get(sha)
            if value is not None and value != anchor:
                anchor, offset = value, 0
            elif anchor is not None:
                offset += 1
            if anchor is not None:
                commits.append(MainCommit(sha, date, anchor.advanced(offset)))
        return cls(tuple(commits))


@dataclass(frozen=True)
class Placement:
    """Where a commit sits against main: its own place, or the main commit it builds on."""

    history: VersionHistory
    commit: MainCommit
    on_main: bool

    @property
    def version(self) -> Version:
        return self.commit.version

    @property
    def next(self) -> Version:
        """The version the next commit on main after this one gets."""
        return self.commit.version.advanced(1)


# MARK: - Git


def run_git(repository_root: pathlib.Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repository_root), *arguments],
        check=False,
        capture_output=True,
        text=True,
    )


def git(repository_root: pathlib.Path, *arguments: str) -> str:
    result = run_git(repository_root, *arguments)
    if result.returncode != 0:
        raise VersionError(f"git {' '.join(arguments)} failed: {result.stderr.strip()}")
    return result.stdout.strip()


def has_ref(repository_root: pathlib.Path, ref: str) -> bool:
    return run_git(repository_root, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}").returncode == 0


def read_blobs(repository_root: pathlib.Path, objects: list[str]) -> list[str | None]:
    if not objects:
        return []
    output = subprocess.run(
        ["git", "-C", str(repository_root), "cat-file", "--batch"],
        check=True,
        capture_output=True,
        input="".join(f"{name}\n" for name in objects).encode(),
    ).stdout
    contents: list[str | None] = []
    offset = 0
    for _ in objects:
        header_end = output.index(b"\n", offset)
        header = output[offset:header_end].split()
        offset = header_end + 1
        if header[-1] == b"missing":
            contents.append(None)
            continue
        size = int(header[2])
        contents.append(output[offset : offset + size].decode())
        offset += size + 1
    return contents


def version_file_values(repository_root: pathlib.Path, commits: list[str]) -> list[Version | None]:
    values: list[Version | None] = []
    for contents in read_blobs(repository_root, [f"{commit}:{VERSION_FILE_PATH}" for commit in commits]):
        try:
            values.append(None if contents is None else Version.from_version_file(contents, VERSION_FILE_PATH))
        except VersionError:
            values.append(None)
    return values


def main_ref(repository_root: pathlib.Path, requested: str | None) -> str | None:
    if requested is not None:
        if not has_ref(repository_root, requested):
            raise VersionError(f"main ref {requested} does not exist")
        return requested
    return next((ref for ref in ("refs/remotes/origin/main", "refs/heads/main") if has_ref(repository_root, ref)), None)


# MARK: - Placement


def place(repository_root: pathlib.Path, ref: str = "HEAD", main: str | None = None) -> Placement:
    """The main commit whose version `ref` carries."""
    sha = git(repository_root, "rev-parse", f"{ref}^{{commit}}")
    tip = main_ref(repository_root, main) or sha
    history = VersionHistory.read(repository_root, tip)
    if sha in history.by_sha:
        return Placement(history, history.by_sha[sha], True)

    base = git(repository_root, "merge-base", tip, sha)
    if base not in history.by_sha:
        # The base came in through a merge; take the main commit that merged it.
        merged_by = git(repository_root, "rev-list", "--first-parent", "--ancestry-path", "--reverse", f"{base}..{tip}")
        base = merged_by.split("\n", 1)[0]
    if base not in history.by_sha:
        raise VersionError(f"{ref} has no version: no commit before it on main sets MARKETING_VERSION")
    return Placement(history, history.by_sha[base], False)
