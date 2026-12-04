#!/usr/bin/env python
#MISE description="Generate the contracts, link the contribution skill, on macOS generate Crest.xcodeproj, and check the version, identity and cache hygiene"
#MISE depends=["generate"]
"""Sets up a checkout after a clone, a pull or a branch switch. Python, since
the desktop shell's contributors run it on Windows too."""

import os
from pathlib import Path
import subprocess
import sys

SKILL_LINK = Path(".claude/skills/crest-contribution")
SKILL_TARGET = Path("../../.agents/skills/crest-contribution")


def link_skill():
    """Links the contribution skill where Claude Code finds it."""
    if SKILL_LINK.exists() and not SKILL_LINK.is_symlink():
        sys.exit(f"{SKILL_LINK} exists but is not a symlink to {SKILL_TARGET}. Move it aside, then rerun bootstrap.")
    if (SKILL_LINK / "SKILL.md").is_file():
        return
    SKILL_LINK.parent.mkdir(parents=True, exist_ok=True)
    if SKILL_LINK.is_symlink():
        SKILL_LINK.unlink()
    try:
        os.symlink(SKILL_TARGET, SKILL_LINK, target_is_directory=True)
    except OSError as error:
        if os.name == "nt":
            sys.exit(f"Could not link {SKILL_LINK} ({error}). Turn on Developer Mode in Windows Settings, "
                     "then rerun bootstrap.")
        raise
    print(f"Linked {SKILL_LINK} for Claude Code")


def run(*command):
    if subprocess.run(command).returncode:
        sys.exit(f"bootstrap: {' '.join(command)} failed")


link_skill()
if sys.platform == "darwin":
    # XcodeGen's cache skips generating while project.yml and the files it
    # names are unchanged. It doesn't notice a deleted project, so a missing
    # one is generated in full.
    cache = ["--use-cache"] if Path("Crest.xcodeproj/project.pbxproj").is_file() else []
    run("xcodegen", "generate", *cache)
else:
    print("Skipped: generating Crest.xcodeproj needs macOS.")
run(sys.executable, ".config/mise/tasks/version/_default.py", "check")
run(sys.executable, ".config/mise/tasks/lint/repository.py", "identity")
run(sys.executable, ".config/mise/tasks/lint/repository.py", "cache-hygiene")
