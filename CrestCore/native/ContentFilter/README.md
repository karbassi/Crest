# Content filter

Crest's content filter is [adblock-rust](https://github.com/brave/adblock-rust),
Brave's MPL-2.0 ad-block engine, behind the C interface in
`include/crest_content_filter.h`. The core links it statically on every Apple
platform; `CrestCore/src/CrestCore/Application/ContentBlocking` holds the
managed side. It compiles EasyList-, uBlock Origin- and AdGuard-style filter
lists into one filter, checks requests against it, describes what a page hides,
and converts lists into WebKit content rules.

## How builds get it

A Mac build of Crest needs Rust only when the crate's sources differ from the
published lock. `artifact.lock.json` names a prebuilt archive of the three
static libraries (macOS, iOS and the iOS Simulator) and the header, with the
digest of the archive and of every file in it. The core's builds run
`Scripts/control-plane/fetch-content-filter.py`, which downloads the archive
from the `content-filter-<key>` release once, checks it against the lock and
keeps it under `CrestCore/artifacts/content-filter`. The core's tests load a
dynamic library linked from the verified macOS static library; on Linux, where
no prebuilt library runs, they compile the crate, which needs Rust.

If the archive is not published yet and Rust is installed, the library is
compiled from source instead and must match the lock's digest. When the crate's
sources no longer match the lock's key, as while changing them, a checkout with
Rust compiles them and one without stops the build. Two variables change where
the library comes from:

| Variable | Effect |
| --- | --- |
| `CREST_CONTENT_FILTER_FROM_SOURCE=1` | Always compile from source, as `fetch-content-filter.py --from-source` does. Needs Rust. |
| `CREST_CONTENT_FILTER_REPOSITORY=owner/name` | Download the archive from another repository's releases, as `--repository` does, such as a fork that published its own. |

## Changing it

The key, which `mise run filter:key` prints, hashes the crate, its
`Cargo.lock`, the pinned `rust-toolchain.toml` and the build recipe,
`Scripts/control-plane/content_filter_recipe.py`. Each input is hashed under its
name, the path it had when it became an input, so moving one only adds it to
`MOVED_INPUTS` in `content_filter.py` and leaves the key as it was.
`content_filter.py` itself, the key, the lock and the command line, is not
hashed. Any change to an input needs a new archive, which
`mise run filter:affected` reports against `origin/main`:

1. Run `mise install`, which installs rustup and the Rust the crate's
   `rust-toolchain.toml` pins.
2. Run `mise run filter:build` on a Mac, then on Windows. Each builds its
   family's libraries with paths remapped, so the result does not depend on
   the machine's folders, packages them and records them in the lock beside
   the other families built for the same key.
3. When `Cargo.lock` changed, run `python Scripts/control-plane/content_filter.py notices`
   and update `contentFilterCrates` in `Config/ThirdPartyDependencies.json`;
   the license audit compares both with the lock.
4. Commit the lock with the change and say in the pull request that the content
   filter changed.

`mise run filter:build --check` rebuilds this machine's family, or the one
`--family` names, and compares each library with the lock instead of
rewriting it. The `Content filter` workflow runs it on a Mac and on Windows,
and on `main` requires the archive to be published.

## Releasing

A maintainer publishes each family's archive for the change before it merges,
on that family's host, after `mise run filter:build` there:

```sh
python Scripts/control-plane/publish-content-filter.py --dry-run
python Scripts/control-plane/publish-content-filter.py
```

Publishing refuses unless the sources hash to the lock's key and the archive
matches the lock's digest, and never replaces a release that is already
published. Check it with `mise run filter:published`.
