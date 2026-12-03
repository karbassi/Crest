"""Runs the macOS and iOS test suites in a throwaway DerivedData (macOS only)."""

import os
import shutil
import subprocess
import sys
import tempfile

if sys.platform != "darwin":
    sys.exit("validate needs macOS and Xcode.")

derived = os.environ.get("CREST_DERIVED_DATA_PATH")
owns = not derived
if owns:
    derived = tempfile.mkdtemp(prefix="crest-validation.", dir="/private/tmp")
else:
    os.makedirs(derived, exist_ok=True)

ios = os.environ.get("CREST_IOS_DESTINATION", "platform=iOS Simulator,name=iPhone 17 Pro,OS=latest")
runs = [
    ["-scheme", "Crest", "-destination", "platform=macOS,arch=arm64"],
    ["-scheme", "CrestMobile", "-destination", ios, "-only-testing:CrestMobileTests"],
]
try:
    for run in runs:
        subprocess.run(["xcodebuild", "-project", "Crest.xcodeproj", *run, "-derivedDataPath", derived, "test"], check=True)
except subprocess.CalledProcessError as error:
    sys.exit(error.returncode)
finally:
    if owns:
        shutil.rmtree(derived, ignore_errors=True)
