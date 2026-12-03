"""Verifies that each given project passes `dotnet format`'s analyzers, style
and whitespace checks without changes.

    format_dotnet.py PROJECT [PROJECT ...]

The projects must already be restored. `mise run lint:dotnet` runs this from
CrestCore.
"""

import subprocess
import sys

CHECKS = ("analyzers", "style", "whitespace")

projects = sys.argv[1:]
if not projects:
    sys.exit(__doc__)
for project in projects:
    for check in CHECKS:
        result = subprocess.run(["dotnet", "format", check, project, "--verify-no-changes", "--no-restore",
                                 "--verbosity", "quiet"])
        if result.returncode:
            sys.exit(result.returncode)
