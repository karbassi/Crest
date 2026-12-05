# 0005. Prebuilt content filter

Status: Accepted

## Context

Crest's content filter is Brave's adblock engine behind Crest's C interface, compiled from Rust in `CrestCore/native/ContentFilter` and linked by the core on every platform. Requiring Rust of every contributor and release build, and trusting hand-built binaries, would both be costly, so the filter is built once per change and downloaded prebuilt. The scriptlet and redirect resources it runs in pages come from uBlock Origin under a different license and need their own handling.

## Decisions

### Download the filter prebuilt, named by a key

Contributors and release builds download the content filter prebuilt, so none of them needs Rust. The key hashes everything compiled into it: the crate and its lock file, the pinned toolchain and the build recipe, which lives in `content_filter_recipe.py` for that reason. The key, the lock and the command line live in `content_filter.py`, which the key does not hash, so editing them needs no new archive, while any edit to the recipe does. The lock names only the key, and `mise run filter lock` rewrites it. Code: `.config/mise/lib/content_filter.py` (`artifact_key`, `release_tag`), `.config/mise/lib/content_filter_recipe.py`.

### One archive per platform family, built on that family's host

Apple, Windows and Linux each have an archive of their own under the same key, built on that family's own host, because a Mac cannot link MSVC libraries and Windows cannot build Apple ones; `build` builds the family of the machine it runs on. The crate's `rust-toolchain.toml` lists no Apple targets and the recipe adds them when it builds them, so a Linux test run fetches only its own standard library. Code: `.config/mise/lib/content_filter_recipe.py` (`FAMILY_HOSTS`, `host_family`, `compile_library`), `CrestCore/native/ContentFilter/rust-toolchain.toml`.

### CI builds, attests and publishes every archive

The `Content filter` workflow builds every family's archive on hosted runners whenever the lock's key has no release, and in the merge queue or on main publishes them as the key's one `content-filter-<key>` release, each with a `.sha256` manifest and a build-provenance attestation, so no maintainer builds or uploads it by hand. Builds that download an archive check it against both. Code: `.github/workflows/content-filter.yml` (`build`, `publish`), `.config/mise/tasks/filter/fetch.py` (`verified`, `check_attestation`).

### The required check runs on every pull request and never commits

The `Content filter` job is the required check: a pull request passes once every family builds, while the merge queue and main pass only once the merged key is published. The workflow has no paths filter, since a required check must report on every pull request; a run whose key is already published finishes in seconds. It never commits, because a bot commit on main would shift the versions git derives. Code: `.github/workflows/content-filter.yml` (`published`).

### Published releases never change

Publishing adds to a published release only the assets it lacks, while an interrupted draft is replaced whole, and a release that names a different key is refused, so a published archive never changes under a key. Code: `.config/mise/tasks/publish/content-filter.py` (`main`).

### Build from source when the key is not published

An unpublished key is expected between a change to the filter and the workflow publishing it, so fetching falls back to compiling from source. CI installs Rust for that case, and mise pins Rust for it and for publishing; its version must stay the one the crate's `rust-toolchain.toml` pins. The recipe installs the pinned toolchain explicitly, because newer rustup no longer installs a pinned toolchain on first use. Code: `.config/mise/tasks/filter/fetch.py` (`Unpublished`, `resolve`), `.config/mise/config.toml` (`rust`), `.github/workflows/ci.yml` (`core`), `.config/mise/lib/content_filter_recipe.py` (`compile_library`).

### Libraries target the app's minimum OS

Each Apple runtime is built for the same minimum OS versions as `project.yml`, so the linked libraries match the app. Cargo keeps what it compiled when a minimum OS changes, so each set of minimums builds in a target directory of its own. Code: `.config/mise/lib/content_filter_recipe.py` (`DEPLOYMENT_TARGETS`, `target_directory`).

### Archives are reproducible

Every build of the crate uses an environment that remaps the checkout and Cargo home paths, so the libraries do not depend on where they were built. Every archive member gets the same timestamp and mode, so an archive's bytes depend only on what it holds. Code: `.config/mise/lib/content_filter_recipe.py` (`cargo_environment`, `MEMBER_DATE`, `package`).

### License notices cover every crate

The notices list the license texts of every crate the filter is built from, each distinct text once with the crates it covers. A crate that ships no license file is covered by its declared license's standard text, with the borrowed text's copyright lines dropped because they name another crate's authors. Code: `.config/mise/tasks/filter/_default.py` (`notices`).

### uBlock resources are data behind a reviewed pin

`mise run catalog:ublock-resources` builds the resources the filter loads for scriptlets (`##+js(...)`) and `$redirect` filters from a uBlock Origin source release, in adblock-rust's resource format. uBlock Origin's resources are GPL-3.0, so Crest fetches the generated file at runtime as data and never compiles it in. Scriptlets uBlock runs only for trusted lists carry a permission only Crest's own lists hold, and those it runs only in an isolated world are left out. The core requires the SHA-256 of the resources built for the pinned release before it loads them, so code it runs in pages comes only from a reviewed pin. Code: `.config/mise/tasks/catalog/ublock-resources.py` (`GENERATE`, `build`), `CrestCore/src/CrestCore/Application/ContentBlocking/FilterLibrary.cs` (`FilterLibrary.ResourcesSHA256`).

## Consequences

- A change to the crate, its lock file, the toolchain or `content_filter_recipe.py` needs `mise run filter lock` and a new release, which the merge queue publishes; say in the pull request that the content filter changed.
- Changes to `content_filter.py`, the fetch and publish tasks or the workflow need no new archive.
- Raising the app's minimum OS in `project.yml` means raising `DEPLOYMENT_TARGETS` too, which changes the key.
- The Rust version in `.config/mise/config.toml` and `rust-toolchain.toml` move together.
- A merge waits for every family's archive to be published; a pull request only waits for them to build.
- Updating the uBlock resources means regenerating them and updating the pinned release and SHA-256 in the core together.
