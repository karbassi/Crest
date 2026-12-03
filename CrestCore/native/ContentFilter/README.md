# Content filter

Crest's content filter is [adblock-rust](https://github.com/brave/adblock-rust),
Brave's MPL-2.0 ad-block engine, behind the C interface in
`include/crest_content_filter.h`. The core links it statically on every Apple
platform; `CrestCore/src/CrestCore/Application/ContentBlocking` holds the
managed side. It compiles EasyList-, uBlock Origin- and AdGuard-style filter
lists into one filter, checks requests against it, describes what a page hides,
and converts lists into WebKit content rules.

## How builds get it

A Mac build of Crest needs Rust only when the crate's sources differ from the published key. `artifact.lock.json` names that key. Its `content-filter-<key>` release holds one archive per platform family (`apple`, `windows` and `linux`) of the family's static libraries and the header, each with a `.sha256` manifest and a build-provenance attestation from the `Content filter` workflow. The core's builds run `Scripts/control-plane/fetch-content-filter.py`, which downloads the family's archive once, checks it against its manifest and, when an authenticated GitHub CLI is installed, its attestation with `gh attestation verify`, and keeps it under `CrestCore/artifacts/content-filter`. The core's tests load a dynamic library linked from the verified macOS static library; on Linux, where no prebuilt library runs, they compile the crate, which needs Rust.

If the archive is not published yet and Rust is installed, the library is compiled from source instead. When the crate's sources no longer match the lock's key, as while changing them, a checkout with Rust compiles them and one without stops the build. Three variables change where the library comes from:

| Variable | Effect |
| --- | --- |
| `CREST_CONTENT_FILTER_FROM_SOURCE=1` | Always compile from source, as `fetch-content-filter.py --from-source` does. Needs Rust. |
| `CREST_CONTENT_FILTER_REPOSITORY=owner/name` | Download the archive from another repository's releases, as `--repository` does, such as a fork that published its own. |
| `CREST_CONTENT_FILTER_ATTESTATION=require` | Stop unless the attestation is checked. Release builds set it. |

## Changing it

The key, which `mise run filter:key` prints, hashes the crate, its
`Cargo.lock`, the pinned `rust-toolchain.toml` and the build recipe,
`Scripts/control-plane/content_filter_recipe.py`. Each input is hashed under its
name, the path it had when it became an input, so moving one only adds it to
`MOVED_INPUTS` in `content_filter.py` and leaves the key as it was.
`content_filter.py` itself, the key, the lock and the command line, is not hashed. Any change to an input needs a new archive, which `mise run filter:affected` reports against `origin/main`:

1. Run `mise install`, which installs rustup and the Rust the crate's `rust-toolchain.toml` pins, so the core's builds compile your sources.
2. Run `python Scripts/control-plane/content_filter.py lock`, which writes the sources' key to the lock.
3. When `Cargo.lock` changed, run `python Scripts/control-plane/content_filter.py notices` and update `contentFilterCrates` in `Config/ThirdPartyDependencies.json`; the license audit compares both with the lock.
4. Commit the lock with the change and say in the pull request that the content filter changed.

`mise run filter:build` builds this machine's family, or the one `--family` names, into `target/artifact` with paths remapped, so the result does not depend on the machine's folders.

## Releasing

The `Content filter` workflow publishes every key on its own. On a pull request whose key has no release, it builds each family on a hosted runner (Apple on macOS, Windows and Linux) and the required `Content filter` check passes once all three build. In the merge queue it builds them again, attests each archive, and publishes the `content-filter-<key>` release, and the check passes only once that release is complete, so nothing merges without its filter. A push to `main` does the same as a backstop for changes that reached it outside the queue. Nothing is committed back.

Publishing refuses unless the sources hash to the lock's key and each archive matches its manifest, and never replaces an archive a published release holds. Check a key with `mise run filter:published`.
