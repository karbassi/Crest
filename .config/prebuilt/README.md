# Prebuilt engine and content filter scripts

The Chromium engine and the content filter are published once per key, and each key hashes these scripts' bytes under their original `Scripts/control-plane/` names (see `MOVED_INPUTS` in `chromium_engine.py` and `.config/mise/lib/content_filter.py`). Any edit to `prepare-chromium.py`, `apply-chromium-host.py`, `configure-chromium.py`, `build-chromium-baseline.py`, `chromium_host.py` or `content_filter_recipe.py` changes a key and needs that engine or filter published again.

They find the repository as the folder two levels above themselves, so this folder sits exactly two levels below the root, with `chromium_engine.py` and `input_key.py`, which they import from beside them. Moving one means moving it byte for byte and adding its old name to `MOVED_INPUTS`.

They are not mise tasks: `mise run engine:workspace` and `mise run filter` run them, and the self-hosted engine builders call them by path.
