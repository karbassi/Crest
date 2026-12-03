#!/usr/bin/env python
#MISE description="Print the Chromium source the engine tasks build in; `--host HOST`, `--workspace DIR`"
#MISE raw_args=true
"""Print the prepared Chromium source in the workspace that engine:prepare,
engine:apply, engine:configure and engine:build use without `--source`."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lib"))
import chromium_workspace  # noqa: E402

workspace, host, rest = chromium_workspace.options(sys.argv[1:])
if rest:
    raise SystemExit(f"engine:source takes only --host and --workspace, not {' '.join(rest)}")
print(chromium_workspace.default_source(workspace, host))
