"""File operations each DCC implements. No DCC imports.

`app_key`, `ext`, `work_template`, and `publish_template` are host preferences.
The current Blender defaults are app key `blender`, ext `blend`, templates
`shot_work` and `shot_publish`. Asset templates are another preference, not
another code path. Tests implement this with a fake host.
"""

from typing import Optional, Protocol, runtime_checkable


@runtime_checkable
class Host(Protocol):
    app_key: str
    ext: str
    work_template: str
    publish_template: str

    def current_path(self) -> Optional[str]:
        """Path of the file open in the host, or None when the scene has no path."""

    def open_file(self, path: str) -> None:
        """Open `path` in the host."""

    def save(self) -> None:
        """Save the current file in place."""

    def save_as(self, path: str) -> None:
        """Save the current scene to `path`."""
