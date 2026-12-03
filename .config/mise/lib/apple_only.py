"""Runs a command only on macOS.

    apple_only.py [--skip] COMMAND [ARG ...]

Elsewhere it fails with a clear message, or with --skip reports the step as
skipped and succeeds. A COMMAND that is a path to a script runs directly, so
the zsh scripts keep working without a shell in front of them.
"""

import os
import subprocess
import sys

arguments = sys.argv[1:]
skip = bool(arguments) and arguments[0] == "--skip"
if skip:
    arguments = arguments[1:]
if not arguments:
    sys.exit(__doc__)

if sys.platform != "darwin":
    message = f"{arguments[0]} needs macOS and Xcode"
    if skip:
        print(f"Skipped: {message}.")
        sys.exit(0)
    sys.exit(f"{message}; it does not run on {sys.platform}.")

command = arguments[0]
if os.sep in command or "/" in command:
    command = os.path.abspath(command)
sys.exit(subprocess.call([command, *arguments[1:]]))
