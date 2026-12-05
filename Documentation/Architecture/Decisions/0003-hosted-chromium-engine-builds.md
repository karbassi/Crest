# 0003. Hosted Chromium engine builds

Status: Accepted

## Context

The Mac engine is normally built on a registered Mac, but it can also be built on hosted macOS runners: Blacksmith's, whose minutes Blacksmith sponsors, or GitHub's standard ones. A hosted job runs for at most six hours on a runner with limited disk, while a Chromium compile can take longer and its source, outputs and archives do not fit on the disk together. Engines built anywhere must also reach releases safely: checked before publishing, published only from reviewed commits, and never cancelled halfway through a day-long build.

## Decisions

### The hosted compile is a chain of resumable jobs

A hosted macOS job may run for 360 minutes, so each job compiles until `BUILD_MINUTES` (300) after it started, which leaves time to pack and upload its output, and hands that output to the next job, which carries on where it stopped. A job that starts with too little time left to compile anything worth packing skips straight to the next. The job that finishes packs the finished output and the jobs after it are skipped, so the chain's output is the last part artifact that was set; more jobs can be added if the last one is not enough. Code: `.github/workflows/chromium-engine-hosted-chain.yml` (`BUILD_MINUTES`, `LAST_PART`, `artifact` output), `.config/mise/tasks/engine/hosted.py` (`build`, `MINIMUM_BUILD_SECONDS`).

### Every job uses the same workspace path

The generated build files name the workspace by absolute path, so every job of a hosted build uses the same `CREST_CHROMIUM_WORKSPACE`, and the same runner type. Code: `.github/workflows/chromium-engine-hosted.yml` and `.github/workflows/chromium-engine-hosted-chain.yml` (`CREST_CHROMIUM_WORKSPACE`).

### A resumed job does not recompile finished work

When a job's time runs out the build wrapper is sent SIGTERM so it stops its Ninja, which removes the outputs it was half-way through writing, leaving nothing corrupt for the next job. Outputs are packed in pax format, which keeps each timestamp to the nanosecond, because Ninja compares timestamps to decide what to rebuild. Code: `.config/mise/tasks/engine/hosted.py` (`build`, `pack`).

### Disk is spent on the tree, never on the tree and its archive together

Workspace folders no later job reads (downloads, scratch and engines) are left out of packs. Unpacking deletes each part once it is read, and the merge job downloads and unpacks one archive at a time, so the disk holds the source and both architectures' outputs but never their archives as well. Code: `.config/mise/tasks/engine/hosted.py` (`UNPACKED`, `unpack`), `.github/workflows/chromium-engine-hosted.yml` (`merge`).

### Runners are trimmed to what Chromium needs

Runner preparation keeps one Xcode and deletes what Chromium never uses, but keeps Go, which the build runs, and Python in the tool cache. It installs the Metal toolchain, which ANGLE compiles its shaders with, and, for the merge job, Rosetta, because the smoke test launches each architecture and x64 runs through it on an arm64 runner. Code: `.config/mise/tasks/engine/hosted.py` (`prepare_runner`), `.github/actions/prepare-engine-runner`.

### Engine builds queue instead of cancelling

Engine builds never cancel a run in progress: a newer run waits rather than kill a build that may be a day in. Code: `.github/workflows/chromium-engine-hosted.yml` (`concurrency`), `.github/workflows/chromium-engine.yml` and `.github/workflows/windows-engine.yml` (`cancel-in-progress: false`).

### Hosted builds publish only draft candidates

The hosted workflow publishes nothing unless asked to leave a draft candidate, which is the only reason its `merge` job holds `contents: write`. Only a commit on main publishes a candidate as the engine; a branch's candidate stays a draft. Ensure Chromium engine promotes a merged candidate both on the push to main and again before a release looks for its engine, whichever runs first. Code: `.github/workflows/chromium-engine-hosted.yml` (`merge`), `.github/workflows/chromium-engine.yml` (`promote`), `.config/mise/tasks/publish/engine.py` (`promote`).

### The release waits only on its own engine jobs

In Ensure Chromium engine, `inspect` runs only for a release's call, which always names its commit, and is skipped on a push. `ready` runs under `always()` with explicit checks that `inspect` succeeded and `build` succeeded or was skipped, so it is skipped with `inspect` on a push and a call's outcome depends only on its own jobs' results. Code: `.github/workflows/chromium-engine.yml` (`inspect`, `ready`).

### The Windows engine publishes on merge from a registered builder

The Windows engine is built on a registered Windows builder for any commit whose `win-x64` key has no release. A release's call runs it for the commit it packages, and a push to main that changes the engine's inputs runs it so a merge publishes its own engine; a manual run from main builds the pinned engine and publishes it only when asked. The builder stays off until `CHROMIUM_WINDOWS_CI_ENABLED` is true, and while it is off a missing engine fails only a release's call, which needs the engine now; a push waits for the builder. A run that queued behind another looks for its engine again, since that run may already have published it. Code: `.github/workflows/windows-engine.yml` (`inspect`, `engine`, "Look for the engine again").

### Smoke tests wait out Rosetta

On a fresh build's first launch, Rosetta translates the whole framework, about 35 seconds, before the page runs, so a launch check under a non-native architecture waits `LAUNCH_TIMEOUT` (180 seconds) while a native one waits 30. The merge job's smoke test also reads the newest release's engine, using the workflow token, because the new engine must open that engine's profiles unchanged. Code: `.config/mise/lib/chromium_fork.py` (`LAUNCH_TIMEOUT`, `smoke_engine`), `.github/workflows/chromium-engine-hosted.yml` ("Merge and smoke-test the universal engine").

### Smoke tests leave nothing behind

A profile-folder launch passes only the switch that reports the folder and `--use-mock-keychain`, so it never reaches a real keychain item. Launch Services records each launched copy and its helper apps, so once a check's temporary directory is gone every app that was in it is unregistered and no record outlives its copy. A check ends its browser's whole process group and waits until every member is gone, because helpers can outlive the browser, keep writing into its folders, and hold output pipes open after `--dump-dom` completes; it then waits for every process whose command line names the check's folder, because some helpers run outside the group and keep writing the profile for a moment, longer under Rosetta. Code: `.config/mise/lib/chromium_fork.py` (`launch_without_profile_folder`, `launch_directory`, `stop_process_group`, `stop_helpers`, `check_renders_page`).

## Consequences

- If a hosted compile stops finishing within the chain, add jobs to `chromium-engine-hosted-chain.yml` and extend its `artifact` output expression; raising `BUILD_MINUTES` cuts into the time left to pack and upload.
- Keep the workspace path and runner type identical across every job of one hosted build, or the next job's build files point at paths that do not exist.
- Packing must keep nanosecond timestamps and stopping must go through the build wrapper, or every resumed job recompiles from scratch.
- New workspace folders that later jobs do not need belong in `UNPACKED`; new hosted steps must not hold an archive and its unpacked tree on disk at once.
- Write access to releases stays limited to the jobs that publish, and only a commit on main turns a candidate into the engine a release uses.
- Smoke checks must use mock credentials, isolated homes and temporary app copies, and must wait for every helper before deleting anything they wrote.
