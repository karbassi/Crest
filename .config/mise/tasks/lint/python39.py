#!/usr/bin/env python
#MISE description="Check that the scripts Xcode, MSBuild and the App Store archive guard run stay compatible with Python 3.9"
#MISE tools={ python = "3.9.25" }
#MISE tags=["check"]
"""Keep the scripts a build runs itself compatible with Python 3.9.

Xcode build phases, MSBuild and the App Store archive workflow's guard run
these under the system Python 3.9 that ships with Xcode, so they cannot use newer syntax or standard
library additions. Each file is parsed with Python 3.9's grammar and scanned
for standard library APIs added after 3.9. Run under a real Python 3.9, as
`mise run lint:python39` runs it, each file is also imported, which
compiles it and runs its module-level code, such as decorators and
annotations, on that interpreter. The rest of the tooling needs Python 3.11 or
newer and is not checked here.
"""

from __future__ import annotations

import argparse
import ast
import importlib.util
from pathlib import Path
import sys
from typing import Dict, Iterator, List, Optional, Set, Tuple


# This file is .config/mise/tasks/lint/python39.py.
REPOSITORY_ROOT = Path(__file__).resolve().parents[4]

# The scripts a build runs, as repository paths: Xcode's build phases
# (project.yml), MSBuild's targets (CrestCore) and the App Store archive
# workflow's guard, which runs before mise and imports crest_version. The
# modules they import from their own folder, .config/mise/lib or
# Scripts/control-plane are found and checked too. A script added to one of
# those builds joins this list.
MODULE_FOLDERS = (REPOSITORY_ROOT / ".config/mise/lib", REPOSITORY_ROOT / "Scripts/control-plane")
ENTRY_POINTS = (
    ".config/mise/tasks/release/app-store-archive.py",
    ".config/mise/tasks/build/apple-core.py",
    ".config/mise/tasks/package/apple-core.py",
    ".config/mise/tasks/filter/fetch.py",
    ".config/mise/lib/crest_version.py",
)

TARGET = (3, 9)

# Module attributes added after Python 3.9, with the version that added them.
MODULE_ATTRIBUTES: Dict[str, Dict[str, str]] = {
    "asyncio": {"TaskGroup": "3.11", "timeout": "3.11", "Runner": "3.11"},
    "contextlib": {"chdir": "3.11", "aclosing": "3.10"},
    "dataclasses": {"KW_ONLY": "3.10"},
    "datetime": {"UTC": "3.11"},
    "enum": {"StrEnum": "3.11", "verify": "3.11", "member": "3.11", "nonmember": "3.11"},
    "hashlib": {"file_digest": "3.11"},
    "inspect": {"get_annotations": "3.10", "markcoroutinefunction": "3.12"},
    "itertools": {"pairwise": "3.10", "batched": "3.12"},
    "math": {"cbrt": "3.11", "exp2": "3.11", "sumprod": "3.12"},
    "operator": {"call": "3.11"},
    "platform": {"freedesktop_os_release": "3.10"},
    "sys": {"orig_argv": "3.10", "stdlib_module_names": "3.10", "exception": "3.11"},
    "typing": {
        "Concatenate": "3.10",
        "LiteralString": "3.11",
        "Never": "3.11",
        "NotRequired": "3.11",
        "ParamSpec": "3.10",
        "ParamSpecArgs": "3.10",
        "ParamSpecKwargs": "3.10",
        "Required": "3.11",
        "Self": "3.11",
        "TypeAlias": "3.10",
        "TypeGuard": "3.10",
        "TypeVarTuple": "3.11",
        "Unpack": "3.11",
        "assert_never": "3.11",
        "assert_type": "3.11",
        "dataclass_transform": "3.11",
        "is_typeddict": "3.10",
        "override": "3.12",
        "reveal_type": "3.11",
    },
}

# Standard library modules added after Python 3.9.
MODULES = {"tomllib": "3.11", "wsgiref.types": "3.11"}

# Built-in functions added after Python 3.9.
BUILTINS = {"aiter": "3.10", "anext": "3.10", "ExceptionGroup": "3.11", "BaseExceptionGroup": "3.11"}

# Methods whose name is distinctive enough to flag on any receiver.
METHODS = {
    "bit_count": "3.10 (int.bit_count)",
    "hardlink_to": "3.10 (Path.hardlink_to)",
    "is_junction": "3.12 (Path.is_junction)",
    "with_segments": "3.12 (PurePath.with_segments)",
    "full_match": "3.13 (PurePath.full_match)",
}

# Keyword arguments added after Python 3.9, by the called name.
KEYWORDS: Dict[str, Dict[str, str]] = {
    "zip": {"strict": "3.10"},
    "write_text": {"newline": "3.10"},
    "read_text": {"newline": "3.13"},
    "dataclass": {"slots": "3.10", "kw_only": "3.10", "match_args": "3.10", "weakref_slot": "3.11"},
    "run": {"process_group": "3.11"},
    "Popen": {"process_group": "3.11"},
    "check_call": {"process_group": "3.11"},
    "check_output": {"process_group": "3.11"},
    "extractall": {"filter": "3.12, or the 3.9.17 backport Xcode's 3.9 lacks"},
    "extract": {"filter": "3.12, or the 3.9.17 backport Xcode's 3.9 lacks"},
    "glob": {"root_dir": "3.10", "dir_fd": "3.10", "include_hidden": "3.11"},
    "iglob": {"root_dir": "3.10", "dir_fd": "3.10", "include_hidden": "3.11"},
    "ZipFile": {"metadata_encoding": "3.11"},
    "TemporaryDirectory": {"delete": "3.12"},
    "NamedTemporaryFile": {"delete_on_close": "3.12"},
    "rmtree": {"onexc": "3.12"},
    "walk": {"follow_symlinks": "3.12 (Path.walk)"},
}


# Scanning ------------------------------------------------------------------


class Finding:
    def __init__(self, path: str, line: int, detail: str) -> None:
        self.path = path
        self.line = line
        self.detail = detail

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: error: {self.detail}"


def called_name(function: ast.expr) -> Optional[str]:
    if isinstance(function, ast.Name):
        return function.id
    if isinstance(function, ast.Attribute):
        return function.attr
    return None


def is_union(node: ast.expr) -> bool:
    return isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr)


def annotations_of(tree: ast.Module) -> Iterator[ast.expr]:
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            arguments = node.args
            for argument in arguments.posonlyargs + arguments.args + arguments.kwonlyargs:
                if argument.annotation is not None:
                    yield argument.annotation
            for argument in (arguments.vararg, arguments.kwarg):
                if argument is not None and argument.annotation is not None:
                    yield argument.annotation
            if node.returns is not None:
                yield node.returns
        elif isinstance(node, ast.AnnAssign):
            yield node.annotation


def postponed_annotations(tree: ast.Module) -> bool:
    return any(
        isinstance(node, ast.ImportFrom)
        and node.module == "__future__"
        and any(alias.name == "annotations" for alias in node.names)
        for node in tree.body
    )


def scan(relative_path: str, source: str) -> List[Finding]:
    findings: List[Finding] = []

    def flag(node: ast.AST, detail: str) -> None:
        findings.append(Finding(relative_path, getattr(node, "lineno", 0), detail))

    try:
        tree = ast.parse(source, filename=relative_path, feature_version=TARGET)
    except SyntaxError as error:
        return [Finding(relative_path, error.lineno or 0, f"Python 3.9 cannot parse this: {error.msg}")]

    # Local names bound to the modules the tables above describe.
    module_names: Dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in MODULES:
                    flag(node, f"module {alias.name} needs Python {MODULES[alias.name]}")
                if alias.name in MODULE_ATTRIBUTES:
                    module_names[alias.asname or alias.name] = alias.name
        elif isinstance(node, ast.ImportFrom) and node.module is not None:
            if node.module in MODULES:
                flag(node, f"module {node.module} needs Python {MODULES[node.module]}")
            added = MODULE_ATTRIBUTES.get(node.module, {})
            for alias in node.names:
                if alias.name in added:
                    flag(node, f"{node.module}.{alias.name} needs Python {added[alias.name]}")

    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            module = module_names.get(node.value.id)
            added = MODULE_ATTRIBUTES.get(module or "", {})
            if node.attr in added:
                flag(node, f"{module}.{node.attr} needs Python {added[node.attr]}")
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in BUILTINS:
            flag(node, f"built-in {node.id} needs Python {BUILTINS[node.id]}")
        elif isinstance(node, ast.Call):
            name = called_name(node.func)
            if isinstance(node.func, ast.Attribute) and name in METHODS:
                flag(node, f".{name}() needs Python {METHODS[name]}")
            for keyword in node.keywords:
                added_keywords = KEYWORDS.get(name or "", {})
                if keyword.arg in added_keywords:
                    flag(keyword.value, f"{name}({keyword.arg}=) needs Python {added_keywords[keyword.arg]}")
            if name == "isinstance" and len(node.args) == 2 and is_union(node.args[1]):
                flag(node, "isinstance() with an X | Y union needs Python 3.10")

    # Without postponed evaluation, an annotation runs when its definition
    # does, and `X | Y` between types needs 3.10.
    if not postponed_annotations(tree):
        for annotation in annotations_of(tree):
            for node in ast.walk(annotation):
                if is_union(node):
                    flag(node, "an X | Y annotation needs Python 3.10 or `from __future__ import annotations`")
                    break

    return findings


# Discovery -----------------------------------------------------------------


def imported_names(source: str) -> Set[str]:
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return set()
    names: Set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module is not None and node.level == 0:
            names.add(node.module.split(".")[0])
    return names


def build_scripts() -> Tuple[List[Path], List[str]]:
    """The entry points and the modules they import from the repository's module folders."""
    pending = [REPOSITORY_ROOT / relative_path for relative_path in ENTRY_POINTS]
    found: List[Path] = []
    problems: List[str] = []
    while pending:
        path = pending.pop(0)
        if path in found:
            continue
        found.append(path)
        try:
            source = path.read_text(encoding="utf-8")
        except OSError as error:
            problems.append(f"{relative(path)}: error: {error}")
            continue
        for name in sorted(imported_names(source)):
            for folder in (path.parent, *MODULE_FOLDERS):
                module = folder / f"{name}.py"
                if module.is_file():
                    if module not in found:
                        pending.append(module)
                    break
    return found, problems


def relative(path: Path) -> str:
    return path.relative_to(REPOSITORY_ROOT).as_posix()


# Importing -----------------------------------------------------------------


def import_each(paths: List[Path]) -> List[str]:
    """Import every script, as its build would load it, on this interpreter."""
    sys.dont_write_bytecode = True
    failures: List[str] = []
    sys.path[:0] = [str(folder) for folder in MODULE_FOLDERS]
    for path in paths:
        # A module keeps its own name, so the scripts that import it share it;
        # an entry point's file name is not an identifier.
        name = path.stem if path.stem.isidentifier() else "crest_compat_" + path.stem.replace("-", "_")
        if name in sys.modules:
            continue
        specification = importlib.util.spec_from_file_location(name, path)
        if specification is None or specification.loader is None:
            failures.append(f"{relative(path)}: error: cannot be loaded")
            continue
        module = importlib.util.module_from_spec(specification)
        sys.modules[name] = module
        try:
            specification.loader.exec_module(module)
        except BaseException as error:  # noqa: BLE001 - report every failure the same way
            del sys.modules[name]
            failures.append(f"{relative(path)}: error: importing on Python {python_version()} raised {error!r}")
    return failures


def python_version() -> str:
    return ".".join(str(part) for part in sys.version_info[:3])


# Command line --------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--import",
        dest="import_modules",
        action="store_true",
        help="Also import each script; run it under Python 3.9 itself (`mise run lint:python39`).",
    )
    arguments = parser.parse_args()
    # The task runs under Python 3.9 itself, where importing is the point.
    if sys.version_info[:2] == TARGET:
        arguments.import_modules = True

    if arguments.import_modules and sys.version_info[:2] != TARGET:
        print(f"error: --import needs Python 3.9, not {python_version()}", file=sys.stderr)
        return 2

    paths, problems = build_scripts()
    for path in paths:
        if path.is_file():
            problems.extend(str(finding) for finding in scan(relative(path), path.read_text(encoding="utf-8")))
    if arguments.import_modules:
        problems.extend(import_each([path for path in paths if path.is_file()]))

    if problems:
        for problem in problems:
            print(problem, file=sys.stderr)
        print(f"Python 3.9 compatibility check failed with {len(problems)} problem(s).", file=sys.stderr)
        return 1

    mode = f"and imported them on Python {python_version()}" if arguments.import_modules else "with Python 3.9's grammar"
    print(f"Checked {len(paths)} build scripts {mode}: {', '.join(path.name for path in paths)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
