# 0004. Chromium fork maintenance

Status: Accepted

## Context

Crest builds its Mac engine from a pinned Chromium release prepared in a workspace outside the repository, and `mise run engine:fork` moves that workspace to newer stable releases. A Chromium source and its build output take hundreds of gigabytes and hours to build, so the workspace is shared, pruned carefully and advanced in place whenever that is safe. Each new engine must also launch the way Crest's entry point expects and open the profiles earlier engines wrote, which nothing upstream checks.

## Decisions

### One shared workspace outside the checkout

Every worktree uses the same Chromium workspace, chosen by `--workspace`, else `$CREST_CHROMIUM_WORKSPACE`, else the default location, and the engine step tasks share the `crest-chromium-workspace` mise lock so two worktrees never touch it at once. The prepare, apply, configure and build tasks take the source directory and host explicitly because the engine key hashes them; run without `--source`, they fill both in from the workspace, which is not an engine input, so changing those defaults needs no new engine. The Mac's source is the one `engine:fork` manages under `sources/<preparation key>/src`, and another host's is `<engine key>/src`, as the Windows engine workflow lays it out. Code: `.config/mise/lib/chromium_workspace.py` (`run`, `default_source`).

### The workspace stays apart from the repository

The workspace may not contain the Crest checkout or sit inside it. The one exception is the Actions runner the workspace hosts, which checks Crest out under its own work directory; that directory holds no Chromium source or build output. Code: `.config/mise/lib/chromium_fork.py` (`validate_workspace`).

### Pruning recognises sources by name and never runs under a build

A prepared source directory is named by the first 20 hex digits of its preparation key, so pruning can tell workspace sources from anything else. Pruning refuses while a Chromium build runs: a build reads its PGO profile in every compile command, and a build started without the workspace lock may be compiling in a source that looks superseded. A fresh update keeps only the checkout's own source, which its branch still builds from, and the update's own; every other source is superseded. Code: `.config/mise/lib/chromium_fork.py` (`SOURCE_NAME`, `prune_downloads`, `prune_sources`), `.config/mise/tasks/engine/fork.py` (`prepare_update`).

### Updates follow Google's full-stable promotions

chromiumdash lists early stable builds among stable releases, so a release past the newest milestone Google's notes promote to full stable is treated as early stable: never a candidate, and the newest one is reported as `earlyStable`. Only a note titled exactly "Stable Channel Update for Desktop" marks that promotion, because Early and Extended Stable notes have titles of their own, and such a note names its own release before any other version. Without the notes, only the pinned milestone is eligible and no release is called early stable. Code: `.config/mise/lib/chromium_fork.py` (`select_update`, `stable_milestone`, `FULL_STABLE`).

### Release notes are advisory

Notes name sibling releases in a short form such as "157.0.8103.78/.79", which is expanded to every full version. Some releases, such as a respin that only changes the version, have no note of their own, so the summary falls back to the closest earlier noted release on the same milestone and names it. A failure to read the notes is reported rather than raised, since they never decide an update. Code: `.config/mise/lib/chromium_fork.py` (`noted_versions`, `release_notes`).

### A missing source archive is a retry, not a failure

Google publishes a release's source archive a few hours after the release itself, so an update that finds no archive raises a distinct error that lets a scheduled update skip and try again later. Code: `.config/mise/tasks/engine/fork.py` (`ArchiveNotPublished`).

### Advance in place when only the source changes

An update takes the "advance" path when the release keeps the milestone, every toolchain DEPS fetches and every tool the lock pins; anything else would leave stale compilers or tools in an advanced tree and needs a "fresh" source. Advancing rewrites only the files the release changes, so unchanged files keep their timestamps and Ninja recompiles only what changed; Crest's host is reversed first and installed again by the next build, so only a pinned tree with both its preparation and installed-host records can advance. The plan also reports whether the PGO profile rolled (which recompiles everything), how each host patch carries over, the pure virtual methods that changed in headers the overlay includes, helper apps packaging doesn't know, and the network traffic annotations the request review must look at. Code: `.config/mise/tasks/engine/fork.py` (`plan_update`, `advance_obstacles`, `advance`, `prepare_update`).

### Reinstalling the host accepts a source already at the new patch

Installing the host patches the source first and only then records the installed patch in `host.json`, so a run that stops between the two leaves a source already at the new patch while `host.json` still names the old one. Before reversing the old patch, the workspace accepts a source whose every input file already has a hash the new patch allows, and refuses anything else as a local edit; without that, the next build on the builder would stop with "Locally modified host source". Code: `.config/mise/lib/chromium_fork.py` (`restore_host_base`).

### Build adjustments are checked before any source changes

Preparation and an advance both apply the lock's build adjustment patches without fuzz, so each is first tried against the release's files and a release they no longer fit stops before either touches a source. Code: `.config/mise/tasks/engine/fork.py` (`check_build_patches`).

### An advanced tree matches a freshly prepared one

An advance skips archive members under the lock's dependency and CIPD paths, because preparation installs the Mac toolchains and pinned tools there and the archive's copies are for the Linux host that exported it. A release can turn a file into a directory or the reverse, so whatever is in the way of a member's own type is removed first, and files get the mode preparation's "tar" extraction filter would leave. Files the release drops are removed only within real directories, because a directory the release replaced with a link leads elsewhere in the tree, possibly to a file the release just installed. Reading the archive drains the decompressor after the last member, since the archive's trailing padding follows it and xz must finish cleanly. Code: `.config/mise/tasks/engine/fork.py` (`advance`, `within_directories`, `archive_members`).

### Make room for a new milestone only from a published engine

When a new milestone's fresh source doesn't fit beside the pinned one, the pinned source may be removed: once Google promotes a milestone to full stable, the one before it gets no more stable fixes, so its source only rebuilds an engine that isn't published yet. An unpublished pinned engine keeps its source, and the update stops and says how much space it needs. Code: `.config/mise/tasks/engine/fork.py` (`make_room_for_milestone`).

### Every engine is checked for Crest's launch composition

Crest's entry point, `Overlay/chrome/app/crest_exe_main_mac.cc`, names the product's engine profile folder, refuses an experiment without one and runs Crest's native host before it opens the framework, where upstream's links the framework and calls `ChromeMain` at once. A host patch can still apply cleanly to a file the browser target no longer builds, so the check scans the executable itself, in every architecture, for the entry point's marker, whose spelling must match `kLaunchSentinel`; the host marker resources, the experiment's refusal status and the profile folder names must likewise match what the entry point uses. Code: `.config/mise/lib/chromium_fork.py` (`require_crest_launch`, `LAUNCH_SENTINEL`, `HOST_MARKERS`, `EXPERIMENT_REFUSED`).

### Launches with no profile folder are checked

Finder, the Dock, a login item, the default-browser role and an update's relaunch start Crest with no switches, while every harness and review launch names a `--user-data-dir`, so ordinary testing never exercises the real launch. Without the folder Crest's entry point names, Chromium opens its default one, which every other Chromium install shares, and every Space starts empty. The check launches a product copy, which must settle on Crest's own folder, and an experiment copy, which must refuse to start. Code: `.config/mise/lib/chromium_fork.py` (`check_launches_without_profile_folder`, `PRODUCT_PROFILES`, `DEFAULT_PROFILES`).

### Each engine must open the previous engine's profiles

A milestone that stops reading what an earlier engine wrote, for example by changing the keychain key for Crest's folder, signs every Space out and uninstalls its extensions. The previous engine, the one the newest stable release was built with because it made most people's profiles, signs in to a local site; the new engine opens a copy of that profile as each architecture, twice, and must still send the cookie and keep every tracked setting. A `preference_reset_time` fails the check, because Chromium records it when it resets tracked settings, the extensions Crest installs among them, after failing to trust what was stored. The page title is read only once the browser exits by itself, which is when it has written the profile. Code: `.config/mise/lib/chromium_fork.py` (`check_profile_upgrade`, `open_in_product_profile`, `stable_engine_key`).

### Helper apps are known by kind with their JIT need

Every helper app an engine may contain is listed by what follows "Chromium Helper" in its name, with whether V8 in it maps executable memory and so needs the JIT entitlement, as Chromium's `chrome/installer/mac/signing/parts.py` decides it. A helper kind missing from the list stops packaging and publishing, because a new kind needs a decision about its entitlements, and getting that wrong crashes every page in a signed build while passing everything that runs unsigned. Code: `.config/mise/lib/chromium_engine.py` (`ENGINE_HELPER_KINDS`).

### Unpublished engines wait under a candidate tag

A built but unpublished engine waits in a draft release under a candidate tag distinct from its release tag. Release packaging asks only for the release tag, so it never reads a candidate. Code: `.config/mise/tasks/publish/engine.py` (`candidate_tag`).

### Publishing requires the exact performance configuration

An engine is published only when its output's `args.gn` holds exactly what `engine:configure` writes for a performance build: the lock's build arguments and the host's performance arguments. Code: `.config/mise/tasks/publish/engine.py` (`host_configuration_matches`).

## Consequences

- Changing workspace defaults in `chromium_workspace.py` needs no new engine; changing anything the engine key hashes does.
- Contributors working in several worktrees wait on the shared workspace lock rather than corrupting a source; a build started outside the lock still blocks pruning.
- A new kind of toolchain or pinned tool change must be added to `advance_obstacles`, or an advanced tree silently keeps stale tools.
- An advance and a fresh preparation must keep producing identical trees; changes to preparation's extraction, tool paths or file modes must be mirrored in `advance`.
- Renaming the launch marker, host marker resources, exit status or profile folder means changing `crest_exe_main_mac.cc` and `chromium_fork.py` together.
- A new Chromium helper app blocks packaging until its JIT entitlement is decided in `ENGINE_HELPER_KINDS`.
- Changing what `engine:configure` writes for a performance build changes what publishing accepts.
- Scheduled updates may skip a release for a few hours while its source archive is unpublished.
