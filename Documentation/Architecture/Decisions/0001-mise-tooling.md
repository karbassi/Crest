# 0001. Project tooling runs through mise

Status: Accepted

## Context

Crest builds on macOS with Xcode and, for the desktop shell, on Windows and Linux, using .NET, Node, Python and Swift. Contributors, Xcode build phases and CI jobs all need the same tool versions and the same build steps. mise pins the tools (`.config/mise/config.toml` and the root `global.json`) and runs every project task from `.config/mise/tasks`, one file per task.

## Decisions

### Minimum mise version

The configuration requires mise 2026.11.10 or later because the tasks use task locks and tags, which earlier versions lack. Code: `.config/mise/config.toml` (`min_version`).

### The .NET pin lives in the root global.json

`global.json` pins .NET for both mise and the .NET SDK. mise reads idiomatic version files only from the directory it starts in, so the file stays at the repository root. The CI cache key hashes it explicitly because mise-action's default key covers the mise configuration and the tool list but not `global.json`. Code: `.config/mise/config.toml` (`idiomatic_version_file_enable_tools`), `.github/actions/setup-mise/action.yml` (`cache_key_prefix`).

### Tasks skip by the contents of their sources

A task with `sources` skips while those files hold the same contents as at its last run, so switching branches back and forth doesn't rerun it. A task's sources must therefore name everything it reads: the `generate` task lists every Swift source because the generator scans them for string keys, alongside the contract records, the generator, the string catalog and the hand-written headers, and it skips only while none changed and every output exists. Code: `.config/mise/config.toml` (`task.source_freshness_hash_contents`), `.config/mise/tasks/generate/_default.sh` (`sources`).

### Generated contract sources are build output

The contract codecs and models are generated, not tracked, so a fresh clone has none until something generates them; mise's postinstall hook runs `mise run generate`. Every build path that compiles them generates them itself: the native core's project runs the generator before every compile, building it for the host whatever runtime the core publishes for; Xcode targets that compile the generated sources but link a separately built core run `generate` as a pre-build phase; and npm's `prepare` in the desktop interface runs the generator to write the TypeScript models. Because they are output, the core's build hashes the contract records and string catalog as inputs and excludes the generated codec. The generator runs with the dotnet that runs the build: the CLI and Visual Studio 2026 set `DOTNET_HOST_PATH`, while older Visual Studio sets only the SDK root, hence the fallbacks. Code: `.config/mise/config.toml` (`hooks.postinstall`), `CrestCore/src/CrestCore.Native/CrestCore.Native.csproj` (`CrestContractGenerator`, `CrestGenerateContracts`), `project.yml` (`Generate contract sources`), `.config/mise/tasks/build/apple-core.py` (`GENERATED_CODEC`).

### The core's MSBuild runs in a controlled environment

MSBuild imports environment variables case-insensitively as project properties, and an Xcode build phase sets `TARGETNAME`, which would rename every referenced assembly (or the generator's) to Crest. The Xcode core build passes dotnet an allowlisted environment and `generate` unsets `TARGETNAME`. MSBuild runs the content filter fetch with the Python named by `CrestPython`, so the tasks set it to mise's Python, as a native path. Code: `.config/mise/tasks/build/apple-core.py` (`dotnet_environment`), `.config/mise/tasks/generate/_default.sh`, `.config/mise/tasks/test/core.sh` (`CrestPython`).

### Xcode build phases run tasks through mise-run.sh

Xcode starts build phases without the shell's `PATH`, so their `python3` is the system's 3.9, which the tasks don't support. `Config/mise-run.sh` finds mise where its installers put it (`CREST_MISE` first) and runs the task with mise's pinned tools. A build installs nothing, so it stops when mise hasn't installed the tools yet. The core's build phase reuses the target's derived data. Code: `Config/mise-run.sh`, `.config/mise/tasks/build/apple-core.py`.

### Xcode-only tasks exist only on macOS

mise reads `.config/miserc.toml` before its config files, so it can select the `not-macos` config environment off macOS, which excludes the tasks that need Xcode; running one there fails as an unknown task. Each of those tasks also checks for macOS itself, for a run with `MISE_ENV` set or of the file directly, except the App Store archive guard, whose tests run it with a stand-in `xcodebuild`. Script tests that read the generated schemes skip without a generated project, because only the Apple CI jobs run XcodeGen before the script tests. Code: `.config/miserc.toml` (`env`), `.config/mise/config.not-macos.toml` (`task_config.excludes`), `.config/mise/tests/test_cloudkit_environment_configuration.py` (`REQUIRES_GENERATED_PROJECT`).

### Cross-platform tasks are Python

Tasks that desktop shell contributors run on Windows, such as `bootstrap`, are Python rather than shell. Shared modules that Windows tasks import keep POSIX-only imports out of module scope: `fcntl` is imported inside the function that uses it. Code: `.config/mise/tasks/bootstrap/_default.py`, `.config/mise/lib/chromium_fork.py` (`exclusive_workspace`).

### XcodeGen's cache is used only when the project exists

XcodeGen's cache skips generating while `project.yml` and the files it names are unchanged, but it doesn't notice a deleted project, so bootstrap passes `--use-cache` only when `Crest.xcodeproj` exists and otherwise generates in full. Code: `.config/mise/tasks/bootstrap/_default.py`.

### CI sets up mise through one composite action

Jobs load only the checkout's own mise configuration. On Windows, Git Bash goes first on `PATH` because mise starts a bash task with the first bash it finds, which would otherwise be the WSL launcher in System32. A job that asks for specific tools turns off hooks and task auto-install, because otherwise the postinstall `mise run generate`, and any later `mise run`, would install every pinned tool; such jobs get their generated sources from the core's build or npm's `prepare`, which is why the Windows packaging installs only .NET, Node and Python and the desktop interface job installs .NET with Node. Code: `.github/actions/setup-mise/action.yml` (`Put Git Bash first on PATH`, `Install only the requested tools`), `.github/actions/package-windows/action.yml`, `.github/workflows/ci.yml`.

### CI change detection follows what each platform builds

The engine sources count as Apple-only for change detection because the desktop checks don't build them. Code: `.config/mise/tasks/ci/changed-areas.py` (`APPLE_ONLY`).

### Validation and audit tasks

`validate` holds a lock shared across worktrees because its suites share the Simulator. `test:scripts` turns off commit and tag signing because the tests commit and tag in throwaway repositories, which a signing requirement in the person's own Git configuration would refuse. The Periphery audit scans the `CrestChromiumUIProduct` scheme as well as `Crest`, because the Chromium product's callers count as uses only when its scheme is scanned and the `Crest` scheme alone builds the WebKit app. The repository lint reads a target's settings only from that target's own block, since other targets declare the same settings. `desktop:parity` acts on the native and Svelte processes that `desktop/compare.py` starts and prints. Code: `.config/mise/tasks/validate/_default.sh` (`lock`), `.config/mise/tasks/test/scripts.sh`, `.config/mise/tasks/audit/periphery.sh` (`schemes`), `.config/mise/tasks/lint/repository.py` (`target_settings`), `.config/mise/tasks/desktop/parity.swift`.

### Shell tasks stay portable

`install:local-release` stays compatible with the bash 3.2 macOS ships. bash matches a quoted `=~` pattern literally, so regular expressions live in variables. Code: `.config/mise/tasks/install/local-release.sh` (`whole_number`, `build_number_pattern`).

## Consequences

- Adding a tool means pinning it in `.config/mise/config.toml` (or `global.json` for .NET) and, for CI jobs that install a subset, adding it to that job's `tools` list.
- A task with `sources` must list every file it reads, or mise skips it while its output is stale.
- Never commit generated contract sources; any new build path that compiles them must generate them itself.
- Any new MSBuild invocation from Xcode or a task must keep `TARGETNAME` and other stray environment variables out, and pass `CrestPython` when it builds the core.
- A new Xcode-only task belongs in `.config/mise/config.not-macos.toml`'s `excludes` and should still check for macOS itself.
- Code imported by Windows tasks must import POSIX-only modules lazily.
- Raising `min_version` requires contributors and CI (`.github/actions/setup-mise/action.yml`) to move to that mise.
