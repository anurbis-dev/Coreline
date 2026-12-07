"""Loads the Coreline add-on when Coreline Deck starts Blender (ADR-0052).

Deck passes `--python <this file>` when the project enables the Coreline plugin
for Blender. The add-on is enabled from this folder for this session only: it is
not copied into the artist's add-ons and not written into the preferences, so a
Blender started without Deck is unchanged. An add-on the artist installed and
enabled themselves wins; then this does nothing.
"""

import os
import sys

ADDON = "coreline"


def addon_folder():
    """The folder that holds the `coreline` add-on package: next to this file."""
    return os.path.dirname(os.path.abspath(__file__))


def load(addon_utils=None):
    """Enables the add-on unless it is already loaded. Returns True when this call enabled it."""
    if addon_utils is None:
        import addon_utils  # noqa: PLC0415 (only inside Blender)
    loaded, enabled = addon_utils.check(ADDON)
    if loaded or enabled:
        return False
    folder = addon_folder()
    if folder not in sys.path:
        sys.path.insert(0, folder)
    # default_set=False keeps it out of the preferences: saved preferences never name an add-on Blender cannot find
    # when it is started without Deck. The add-on then uses its default settings.
    return addon_utils.enable(ADDON, default_set=False, persistent=True) is not None


if __name__ == "__main__":
    try:
        load()
    except Exception as error:  # noqa: BLE001 (a failed plugin must never stop Blender from starting)
        print("Coreline: could not load the add-on: %s" % error)
