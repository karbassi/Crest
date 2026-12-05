# 0006. Versions and release notes come from git

Status: Accepted

## Context

Every commit on `main` can become a published build, and pull requests merge in any order. If pull requests bumped the version or named the version their notes belong to, every merge would force the others to rebase and re-bump. Crest instead derives each commit's version from git history and attaches release notes to the commit that merges them.

## Decisions

### A version is the anchor plus first-parent commits

`Config/Version.xcconfig` holds the release line's anchor version: the version of the last commit on main's first-parent history that changed `MARKETING_VERSION`. Every later commit on that history is one patch further on, `X.Y.(Z + git rev-list --first-parent --count anchor..C)`. Pull requests never change the file; only opening a release line does, with `mise run version set --release X.Y.Z`. A commit off main's first-parent history, such as a branch, takes the version of its merge base with main, where main is `origin/main` when the checkout has it, then `main`, then the commit's own history. Code: `.config/mise/lib/crest_version.py` (`VersionHistory`, `place`, `main_ref`), `.config/mise/tasks/version/_default.py`.

### Versions need the full history

Every published build takes its version from this count, so a shallow clone is refused rather than counted short, and workflows that compute a version check out with `fetch-depth: 0`. Code: `.config/mise/lib/crest_version.py` (`VersionHistory.read`), `.github/workflows/app-store-tag.yml` (`tag` job).

### The version computation uses only the standard library

Release workflow jobs without mise run the `version` task by its path on the runner's own `python3`, so `crest_version.py` and the task keep to the standard library. Code: `.config/mise/lib/crest_version.py`, `.github/workflows/release-publish.yml` (`preflight` job).

### Version.xcconfig holds only the anchor

`Config/Version.xcconfig` holds only the anchor, which local builds start from, and the Info.plists and `project.yml` take the version from the build settings. Published builds pass the version computed from git, and the build number, on the `xcodebuild` command line, because command-line settings reach every target, so the app and its extensions share them while the checkout's `Config/Version.xcconfig` and `CURRENT_PROJECT_VERSION` stay as they are. `version check` validates these rules; without `--static` it also resolves the Xcode build settings, which needs macOS and Xcode. Code: `.config/mise/tasks/version/_default.py` (`VersionMetadata`), `.github/workflows/app-store.yml` (`Archive` step).

### Published builds come from main's history

Every commit on main has its own version, so an App Store archive comes only from main or a tag on main's first-parent history; a branch build would share its merge base's version with the main commit that version belongs to. A Stable release resolves its version with `--on-main` because a Stable tag must name a commit on main's own history. Code: `.github/workflows/app-store.yml` (`preflight` job), `.github/workflows/release-publish.yml` (`preflight` job), `.config/mise/tasks/version/_default.py` (`--on-main`).

### Release notes are fragments owned by the merging commit

A pull request that changes Crest adds one fragment, `Documentation/ReleaseNotes/changes/<slug>.json`, with one entry per fix, and never touches the version. A fragment's entries belong to the version of the commit that adds it to main, so pull requests merge in any order. An entry without `platforms` reaches every platform, the desktop shell for Windows and Linux included; a change only the Apple apps receive lists `mac`, `ios` or both. A Stable release is the pull request that adds its curated write-up, `stable/<slug>.json`, holding only `release`; like a fragment, it belongs to the version of the commit that adds it to main, so it never needs renaming when main moves, and a pull request adds at most one. The `<major>.<minor>/<version>.json` files are history from before versions and write-ups came from git. Code: `.config/mise/lib/release_note_catalog.py`, `.config/mise/tasks/notes/_default.py`.

### Entries never change once on main

An entry's ID, category, message and platforms never change once it is on main, and it never moves or goes away; write-ups may be edited at any time. Order is protected too, because release order is the order entries are written and each channel's publication cursor depends on it. Code: `.config/mise/tasks/notes/_default.py` (`validate_pull_request`).

### What needs a release note

A pull request may change documentation, Markdown anywhere, the repository's own tooling and the version file (which has its own rule) without a release note; everything else reaches the apps. The scripts that build, package and publish the core and the engine, and the modules they share, shape what ships, so they need a note even though they live under `.config/mise`; the mise tasks that only run them are tooling. Code: `.config/mise/tasks/notes/_default.py` (`NOTE_FREE_FOLDERS`, `NOTED_FOLDERS`, `NOTE_FREE_FILES`).

### Published Windows versions come from the feed's history

A Development tag alone identifies only a Mac release, so release history reads published Windows versions from the Windows feed's history on the `updates` branch: the signed Windows enclosure is written only after Setup is published, and the branch keeps earlier releases even after they rotate out of the feed. Code: `.config/mise/tasks/release/history.py` (`published_windows_versions`).

## Consequences

- Never edit `MARKETING_VERSION` or `CURRENT_PROJECT_VERSION` in a pull request; a maintainer opens a release line with `mise run version set --release`.
- Any job that computes a version needs a full-history checkout, and a job without mise must be able to run `crest_version.py` on plain `python3`, so it must not gain third-party imports.
- Builds meant for distribution must come from main or a tag on it, and must pass the version on the `xcodebuild` command line rather than writing it into the checkout.
- Fix a published entry by adding a new one, never by editing, moving or deleting the old one.
- When adding a script under `.config/mise` that builds, packages or publishes what ships, add its path to `NOTED_FOLDERS`.
- Run `mise run notes:check` after committing; the **Version and release notes** check enforces these rules on every pull request.
