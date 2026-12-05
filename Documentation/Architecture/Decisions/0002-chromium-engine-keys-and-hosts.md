# 0002. Chromium engine keys and hosts

Status: Accepted

## Context

Crest's Chromium engine is Chromium with Crest's host patches and overlay compiled in. It takes hours to build, too long for a release job, so releases download a prebuilt engine for each host instead of compiling one. That engine has to be identified by exactly what was compiled into it, has to stay valid while unrelated code changes, and has to be carried forward to new Chromium releases without hours of needless recompiling.

## Decisions

### Prebuilt engines named by a key over their inputs

Each host's engine is published once per key, a hash over every input compiled into it: the pinned source lock, the host patches and their reviewed input hashes, the overlay sources, the engine contract headers copied into the tree, the scripts that prepare, apply, configure and build it, and the host's own inputs, such as the Mac's host header or the Windows host profile and the layers it names. Everything else (the Swift UI framework, the desktop interface, the native core, packaging) is built per release and reuses the published engine. Code: `.config/mise/lib/chromium_engine.py` (`engine_key`, `inputs`).

### Shared inputs and per-host inputs

Inputs are split into the set every engine compiles and the set only one host's engine compiles, its own files and the layers its profile names, so changing one host's inputs leaves every other host's published engine valid. Code: `.config/mise/lib/chromium_engine.py` (`COMMON_INPUTS`, `HOST_INPUTS`).

### Host-only sources live in layers

A layer, `CrestEngines/Chromium/Layers/<name>`, holds what only some hosts compile, as the shared engine directory does for every host: patches listed in its `Patches/series`, overlay sources under `Overlay`, and reviewed hashes of the files its patches change in `host-inputs.json`. The desktop shell is a layer Windows and Linux share, Windows' branding is Windows' own, and the Mac adds none. Each layer records a file as the layers before it left it, and `engine:apply` refuses a layer whose starting hash is not where the previous one ended, because that means one of them was reviewed against other bytes. Code: `.config/mise/lib/chromium_host.py` (`host_layers`), `.config/mise/tasks/engine/apply.py` (`host_inputs`).

### Patch combination lives in hashed code

A host's patches (the shared series, then each of its layers') are combined into one diff in the order `engine:apply` installs them. That combining code lives in `chromium_host.py`, which the key hashes, so changing how patches combine changes the key. A file may appear in more than one patch and a later section applies to the earlier ones' result, so reversing a host reverses the sections' order. Code: `.config/mise/lib/chromium_host.py` (`host_patch`, `patch_sections`), `.config/mise/lib/chromium_engine.py` (`reversed_patch`).

### Contract headers are engine inputs

`engine:apply` copies the engine contract the binding implements and the content filter's C interface into `chrome/browser/ui/crest` for every host, so those headers are shared engine inputs. The generated engine contract header therefore stays tracked in Git while the other generated contract sources are ignored: the published engine is keyed on it. Code: `.config/mise/lib/chromium_host.py` (`HEADERS`), `.gitignore`.

### Keys hash paths and bytes in a fixed order

An input key hashes every file under each named input together with its path from the repository root, so moving an input changes the key and needs the artifact published again. A directory's files are hashed in the order Mac and Linux sort their paths, case included; Windows compares paths without case and would otherwise compute a key no other machine computes. Code: `.config/mise/lib/input_key.py` (`input_key`).

### Hashed scripts find the repository by the source lock

The scripts the keys hash find their checkout as the nearest folder above them holding the engine's source lock, not by how deep they sit, so moving one leaves its bytes, and the keys, unchanged. Outside a checkout, as when an earlier release's scripts are extracted alone to read its key, it answers the script's own folder and the caller passes the root it means. Code: `.config/mise/lib/input_key.py` (`repository_root`).

### Earlier commits are keyed by their own scripts

A later checkout may key its inputs another way, so an earlier commit's key always comes from that commit's own scripts. Affected-prebuilt detection compares each key at the branch's merge base, computed by the base's scripts, with the checkout's, so a pull request names exactly the engines and content filter families its merge needs; scripts are looked for at both their current location and the earlier `Scripts/control-plane` one. A release's engine key is computed by its own scripts in a separate interpreter, so modules this checkout already imported, such as its own `input_key`, never leak in. Code: `.config/mise/lib/affected_prebuilts.py` (`SCRIPTS`, `commit_keys`), `.config/mise/lib/chromium_fork.py` (`stable_engine_key`), `.config/mise/tests/test_chromium_fork.py` (`test_a_release_is_keyed_by_its_own_script_and_inputs`, `test_a_release_is_keyed_without_this_checkouts_modules`).

### Published names keep their earlier forms

The Mac engine's release tag omits the host name, as it did before there were hosts; every other host's tag names it. Engine archives are matched by key prefix because engines published before universal builds name their architecture after the key. Code: `.config/mise/lib/chromium_engine.py` (`release_tag`), `.config/mise/lib/chromium_fork.py` (`published_engine`).

### Hosts and their preparation

A host is the operating system and CPU the engine's toolchains run on, which is also the engine it builds: `mac-arm64` builds the Mac engine and `win-x64` the Windows one. The Mac host's preparation lives in the source lock itself because it predates hosts; every other host has a profile in `CrestEngines/Chromium/Hosts` naming the toolchains DEPS pins for it, the dependencies a Linux-exported source archive lacks for it, and its build arguments. Crest prepares Chromium from a source archive rather than a Git checkout, so DEPS is evaluated with the variables gclient sets for a non-Git tree, and a DEPS file below `src` is read as part of Chromium rather than as its own standalone checkout. Code: `.config/mise/lib/chromium_host.py` (`MAC_DEPS_VARIABLES`), `.config/mise/tasks/engine/fork.py` (`DEPS_EMBEDDED`).

### Windows builds without depot_tools

A source-archive build has no depot_tools, so the Windows host supplies what depot_tools would: Chromium uses the installed Visual Studio with the C++ tools, through which it locates its compiler libraries and SDK, instead of Google's internal toolchain package; build steps that run `python3` by name find the Python DEPS pins; and every `gn gen` passes the running Python as its script executable. GNU patch comes from Git for Windows, since Windows has none of its own. Windows lists no process's arguments without elevation, so any running Ninja counts as a Chromium build there. Code: `.config/mise/lib/chromium_host.py` (`build_environment`, `gn_arguments`, `visual_studio`, `patch_tool`, `building`).

### Downloads install whole and match their pins

Each download writes a temporary file of its own, is checked against its pinned SHA-256 digest, and is installed whole, so concurrent runs never read a partial shared file. A download that does not match its pin stops preparation with that error. Code: `.config/mise/lib/chromium_host.py` (`fetch`), `.config/mise/tasks/engine/prepare.py`.

### Rebuilds stay incremental

Ninja rebuilds by timestamp, and reversing and reinstalling the host rewrites every file its patches change, many of them headers most of Chromium includes. Before the host is reversed, the hash and timestamp of each installed file are recorded, and a reinstall that gives a file its old bytes gives it its old timestamp too. An adopted build whose performance configuration already matches is regenerated in place with its existing absolute paths, because rewriting its PGO path alone invalidates every compile command. Code: `.config/mise/lib/chromium_fork.py` (`remember_host_times`, `HOST_TIMES`, `Workspace.configure`, `performance_configuration_matches`).

### Every overlay source must compile into the browser

Chromium sometimes folds the target Crest's host sources sit in into another one, and a source list GN accepts can still compile nothing. Before hours are spent compiling, a build is refused unless every overlay source is an input of the `chrome` target, not merely of some target in the graph. Code: `.config/mise/lib/chromium_fork.py` (`require_overlay_compiled`).

### Host patches are carried to new Chromium releases

Each patch section is carried from the pinned upstream file to the new release's in series order: one that applies without fuzz is kept, otherwise Crest's change is merged three ways, a clean merge giving a rebased section and a conflict being written with diff3 markers; a merge that leaves the release's file unchanged means upstream already has the change, and the section is dropped. Sections are tried with `--forward`, so a file that already has a change cannot pass by applying it in reverse, and once a section no longer applies to the pinned file that file has no known state for the patches after it. A retried update may already have its host installed, so pristine input hashes are reconstructed by reversing it in a temporary copy, leaving the live build intact. Code: `.config/mise/tasks/engine/fork.py` (`rebase_patches`, `apply_section`, `refresh_host_inputs`).

### DEPS toolchains are read as preparation reads them

The update reads the toolchains a DEPS file pins through `engine:prepare`'s own module, so its view matches what preparation fetches. A CIPD entry whose condition is false on this host, such as an Android one, is not part of the build; a version kept in a file is returned as that file's path for the caller to read; any other version form is an error rather than a package silently left out. CIPD's pRPC responses start with an anti-XSSI line, which is dropped before the JSON is parsed. Code: `.config/mise/tasks/engine/fork.py` (`deps_dependencies`, `deps_cipd`, `resolve_cipd`).

### Promotion clears a stale draft under the engine's tag

Promoting a candidate renames it to the engine's tag; a draft already under that tag would block the rename and is never read, since only a published engine is, so it is deleted first. Code: `.config/mise/tasks/publish/engine.py` (`promote`).

### The launch sentinel ties the entry point to its check

Crest's entry point leaves a marker string in the browser executable, and the engine checks look for it in every architecture of that executable, so the two spellings must stay identical. Code: `CrestEngines/Chromium/Overlay/chrome/app/crest_exe_main_mac.cc` (`kLaunchSentinel`), `.config/mise/lib/chromium_fork.py` (`LAUNCH_SENTINEL`, `require_crest_launch`).

## Consequences

- Any change to a file named by `COMMON_INPUTS` needs every host's engine published by a maintainer; a change to one host's inputs or layer needs only that host's. Put host-only sources and patches in a layer, never in the shared `Overlay/` or `Patches/`.
- Moving or renaming an input file changes the key even when its bytes do not, so moves need a republish too.
- Never sort, hash or locate inputs in a way that depends on the machine, the filesystem's case rules or a script's depth in the tree.
- Keying code must keep working for earlier commits: keep `SCRIPTS` listing every location the scripts have lived, and compute an earlier commit's key only with that commit's scripts in their own interpreter.
- Changing how patches are combined or how release tags and asset names are formed changes which engine a release finds; keep the earlier forms readable.
- Keep `kLaunchSentinel` and `LAUNCH_SENTINEL` identical, and keep `crest_engine_contract.h` tracked.
- Build steps that reverse and reinstall the host must preserve recorded timestamps, or an incremental build becomes a full one.
