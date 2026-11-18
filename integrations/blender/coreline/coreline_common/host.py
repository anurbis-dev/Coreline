"""File operations each DCC implements. No DCC imports.

`app_key`, `ext`, `work_template`, `publish_template`, `link_types`, and
`default_link` are host preferences. A template may contain `{link}`, which
`actions.templates_for` replaces with the type of the entity the task is linked
to: the first of `link_types` that is the task's own type or the type of one of
its entity link fields. When none matches, `default_link` is used. The defaults
(`{link}_work`, `{link}_publish`, `("shot", "asset")`) choose `shot_work` for a
shot task and `asset_work` for an asset task in `templates/pipeline-default.json`.
A template without `{link}` is used as written. Tests implement this with a fake host.
"""

from typing import Optional, Protocol, Sequence, runtime_checkable

WORK_TEMPLATE = "{link}_work"
PUBLISH_TEMPLATE = "{link}_publish"
LINK_TYPES = ("shot", "asset")


@runtime_checkable
class Host(Protocol):
    app_key: str
    ext: str
    work_template: str
    publish_template: str
    link_types: Sequence[str]
    default_link: str

    def current_path(self) -> Optional[str]:
        """Path of the file open in the host, or None when the scene has no path."""

    def has_unsaved_changes(self) -> bool:
        """True when opening another file would discard the artist's changes."""

    def open_file(self, path: str) -> None:
        """Open `path` in the host."""

    def save(self) -> None:
        """Save the current file in place."""

    def save_as(self, path: str) -> None:
        """Save the current scene to `path`."""
