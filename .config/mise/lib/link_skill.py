"""Links .claude/skills/crest-contribution to .agents/skills/crest-contribution.

Runs from the repository root. On Windows a symlink needs Developer Mode or an
elevated shell; without either it copies nothing and says how to fix it.
"""

import os
import sys
from pathlib import Path

link = Path(".claude/skills/crest-contribution")
target = Path("../../.agents/skills/crest-contribution")

if link.exists() and not link.is_symlink():
    sys.exit(f"{link} exists but is not a symlink to {target}. Move it aside, then rerun bootstrap.")
if (link / "SKILL.md").is_file():
    sys.exit(0)

link.parent.mkdir(parents=True, exist_ok=True)
if link.is_symlink():
    link.unlink()
try:
    os.symlink(target, link, target_is_directory=True)
except OSError as error:
    if os.name == "nt":
        sys.exit(f"Could not link {link} ({error}). Turn on Developer Mode in Windows Settings, then rerun bootstrap.")
    raise
print(f"Linked {link} for Claude Code")
