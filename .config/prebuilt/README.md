# Prebuilt artifact inputs

The scripts here prepare, patch, configure and build the Chromium engine, or hold the content filter's build recipe. The engine and content filter keys hash their bytes, so the release that a key names was built by exactly these files. `chromium_engine.py` and `input_key.py` compute the keys and aren't hashed; the other scripts import them from this folder.

Two rules keep every published engine and content filter valid:

- The folder stays two levels below the repository root. Each script finds the repository with `Path(__file__).resolve().parents[2]`, and changing that line would change its bytes.
- A hashed file stays byte-identical. Any edit, even to a comment or a path, gives a new key that needs a new engine or filter published (see "Releasing" in `CrestEngines/Chromium/README.md`). To move one, keep its bytes and add an entry to `MOVED_INPUTS` in `chromium_engine.py` or `.config/mise/lib/content_filter.py`; the key hashes each file under the name it had when it became an input, so a move leaves the key as it was.

The hashed files are `prepare-chromium.py`, `apply-chromium-host.py`, `configure-chromium.py`, `build-chromium-baseline.py` and `chromium_host.py` for the engine, and `content_filter_recipe.py` for the content filter. They aren't mise tasks: `mise run engine:workspace` and `mise run filter` run them, and the self-hosted engine builders run them by path.
