# 0007. Release workflows

Status: Accepted

## Context

Crest publishes the Mac app through Developer ID with Sparkle feeds on the `updates` branch, the Windows app as an Inno Setup installer with its own feed, and the iPhone and iPad app through App Store Connect, on Development, Nightly and Stable channels. Releases run in GitHub Actions from a public repository, so they must never execute unreviewed code with release secrets, must not lose a queued Stable release, and must work within GitHub's and Apple's constraints.

## Decisions

### Releases start from merges into main

A push to main publishes only when the pushed commit is the merge commit of a pull request merged into main, and builds that commit with main's own workflow, never the pull request's code: Stable when the pull request adds a write-up under `Documentation/ReleaseNotes/stable/`, otherwise Development. GitHub blocks `pull_request_target` in public repositories, so the release never uses it. A maintainer can still publish Stable by pushing a version's tag. The publishing workflow checks again that a push asking for Stable adds a write-up rather than trusting its caller; the check reads only the commit and its first parent, so a checkout two commits deep answers it. Code: `.github/workflows/release.yml` (`merge` job), `.github/workflows/release-publish.yml` (`preflight` job), `.config/mise/tasks/notes/_default.py` (`added_write_up`).

### A Stable release from a merge tags its own commit

A tag a workflow pushes with its token starts no other workflow, so a Stable release from a merge creates its version's tag itself instead of relying on a tag-triggered run. It tags the commit as a maintainer would: annotated and named for its version. A rerun finds and reuses the tag its first attempt pushed, and a tag of that name on any other commit is refused. Code: `.github/workflows/release-publish.yml` (`preflight` job, `Create GitHub Release` step).

### Stable waits in a queue of its own

A GitHub concurrency group holds one waiting run and a newer one replaces it. A later Development build may replace another Development build, but never a Stable release, whose version is its own commit's, so Stable uses its own group. Only a run that publishes joins a queue, so a direct push to main, including a commit made in GitHub's web editor, can never replace a publication waiting there. Runs join the queue as their lookups finish rather than in merge order, so a Development run stands aside when a pull request merged after its own has a run that publishes both; a Stable run never stands aside. Code: `.github/workflows/release.yml` (`publish` job `concurrency`, `merge` job).

### Feed publication retries against a moving branch

Because Stable publishes in its own queue, another release may push the `updates` branch while this one writes it. Each attempt starts again from the branch as it is and regenerates the feeds, and a push it raced tries again from there. Each attempt runs in a subshell outside any condition so `errexit` stays in force and any failing step ends that attempt. Code: `.github/workflows/release-publish.yml` (`publish_feeds` in the `Publish signed Sparkle appcast` step).

### Stable needs a reviewer's approval

Stable waits for a reviewer of the `production-stable` environment once its source validates and its engine is published. That environment holds no secrets; the release job's own environment does. Every App Store upload likewise goes through the `app-store` environment, whose reviewers approve it, whether started by hand or after a Stable release. Code: `.github/workflows/release-publish.yml` (`stable-approval` job), `.github/workflows/app-store.yml` (`archive` job).

### Windows publishes only what changed for Windows

Windows publishes a commit only when what Windows ships changed since the build its channel's feed offers. Development reads its own feed and Nightly shares Stable's, as on the Mac. Stable and a manual run always publish. Code: `.github/workflows/release-publish.yml` (`preflight` job), `.config/mise/tasks/ci/changed-areas.py` (`--windows-release`).

### Crest writes the Windows update feed itself

Installed Windows builds read a Sparkle-format appcast from the `updates` branch, as the Mac's do: `appcast-windows.xml` for Stable and Nightly and `appcast-development-windows.xml` for Development. Each enclosure is the installer on GitHub Releases, marked `sparkle:os="windows"`, with its length and an Ed25519 signature by the same key that signs the Mac's updates, and Crest's engine checks both before it runs an installer. Sparkle's own `generate_appcast` runs only on a Mac, so Crest writes and signs the Windows feed itself, reading the private key in either of the forms Sparkle's tools accept. Its Ed25519 point decoding follows RFC 8032, section 5.1.3, which makes an encoding with x = 0 and the sign bit set invalid. Code: `.config/mise/lib/windows_update_feed.py` (`feed_item`, `add_item`, `_decompress`, `verify`).

### The Windows installer registers Crest the way Chromium does

Setup installs for the person running it, with no administrator. Crest's registration follows Chromium's own layout (`ShellUtil` in `chrome/installer/util`) with the install mode `windows-branding.patch` gives Crest and no per-user suffix, so the engine finds itself registered and reads whether it is the default browser the way Chromium does: the client `Crest`, the ProgIDs `CrestHTM` and `CrestPDF`, and the app user model ID `Crest`. Code: `CrestDesktop/installer/Crest.iss`.

### The Windows engine builds on a persistent builder that runs only reviewed code

The persistent self-hosted builder executes only reviewed code: main, or a Stable tag on it, which the release preflight checks. A manual run always builds; other runs build only a missing engine. The builder has Windows PowerShell 5.1, not PowerShell 7, so every step names it, and because its `>>` writes UTF-16, which GitHub cannot read in `$GITHUB_OUTPUT` and `$GITHUB_ENV`, those files are appended as UTF-8. Code: `.github/workflows/windows-engine.yml` (`engine` job).

### The Mac engine can build on hosted runners

The Mac engine can build on hosted macOS runners instead of the registered Mac: Blacksmith's, whose minutes Blacksmith sponsors, or GitHub's standard ones, free for a public repository but only three cores. A hosted job stops before six hours, so the build is a chain of jobs: one prepares the source, installs Crest's host and configures both architectures; each architecture then compiles on its own runners at the same time, each job carrying on where the one before stopped (on a 12-core runner one job should finish alone); and the last job merges the universal engine, smoke-tests it and checks it as publishing does. It publishes nothing unless asked to leave a draft candidate, which merging the commit into main publishes as the engine, as a scheduled update's candidate is. ADR 0003 covers these builds in detail. Code: `.github/workflows/chromium-engine-hosted.yml`, `.github/workflows/chromium-engine-hosted-chain.yml`, `.config/mise/tasks/engine/hosted.py`.

### Releases publish the universal Mac core

The Xcode build's core phase publishes only the architectures its build asks for. A release, the local install and the review targets publish the universal library holding every architecture with `package:mac-core`. Code: `.config/mise/lib/mac_core.py` (`publish`, `RUNTIMES`).

### Tagging the live App Store version

Apple decides when an approved iPhone and iPad version goes live, so a scheduled workflow checks App Store Connect a few times a day and records the live version as an annotated `ios-v<version>` tag at the commit on main that carries it. Because a tag pushed with the workflow token starts no other workflow, it starts the site refresh itself when it tags. A version counts as live in either `appVersionState` or the older `appStoreState`, which App Store Connect still reports beside it. It uses the repository-scope App Store Connect key, since reading versions needs no more than the Developer role, and signs its JWT with the 64-byte r||s signature JWT requires, converted from OpenSSL's DER encoding. Code: `.github/workflows/app-store-tag.yml` (`Tag the live version`, `Refresh crestbrowser.com` steps), `.config/mise/tasks/release/tag-app-store.py` (`LIVE_STATES`, `raw_signature`).

### App Store archives

App Store Connect accepts only a build number above every build already uploaded for the version, so App Store build numbers add `CREST_APP_STORE_BUILD_OFFSET`, which keeps them above the last Xcode Cloud `CI_BUILD_NUMBER`; a Stable release passes its Mac build number, which only rises and starts above any run number the workflow reaches by hand. The Mac app ships through Developer ID only, so its App Store archive is built unsigned just to check that it compiles and carries the version. Xcode signs the iOS archive for development and the export for distribution with automatic signing through the App Store Connect API key; the imported development identity keeps Xcode from creating a new certificate on every run, and distribution uses the team's cloud-managed certificate. The archive guard accepts the listed Xcode prerelease builds, whose build versions end in a letter, because Apple accepts those release candidates for App Store and TestFlight submissions, and it reads the archived Info.plist from `Contents` for a Mac app and from the bundle root for an iOS app. Code: `.github/workflows/app-store.yml` (`preflight` job, `Install signing credentials` step), `.config/mise/tasks/release/app-store-archive.py` (`SUBMISSION_PRERELEASE_BUILDS`).

## Consequences

- Never add a `pull_request_target` trigger or build pull request code in a job that holds release secrets.
- Any workflow that pushes a tag and needs follow-up work must start that work itself.
- Keep Stable in its own concurrency group, and keep `publish_feeds` safe to rerun from the current `updates` branch.
- Any new step on the Windows builder must name Windows PowerShell 5.1 and write GitHub's files as UTF-8, and the `engine` job's ref condition must keep it to reviewed code.
- Changing the Windows feed format or signing key affects every installed Windows build, which verifies enclosures before running them.
- Changing the installer's registry layout can break the engine's default-browser detection; keep it aligned with Chromium's `ShellUtil`.
- Raising `CREST_APP_STORE_BUILD_OFFSET` is safe; lowering it can make App Store Connect reject uploads.
- A new Xcode prerelease build is accepted only once added to `SUBMISSION_PRERELEASE_BUILDS`.
