"""Builders for `Coreline.batch` operations and link values (ADR-0105).

A batch runs as one transaction on the server (up to 1,000 operations). A record created earlier in the same batch
is referred to by its ``ref``::

    from coreline_api import ops, link
    cl.batch([
        ops.create("shot", {"project": link("project", 1), "code": "sh010"}, ref="s1"),
        ops.create("task", {"project": link("project", 1), "entity": link("shot", ref="s1"), "name": "anim"}),
    ])
"""

from __future__ import annotations

from typing import Any, Dict, Optional

Op = Dict[str, Any]


def link(type: str, id: Optional[int] = None, ref: Optional[str] = None) -> Dict[str, Any]:
    """A link field value: ``{"type": type, "id": id}``, or ``{"type": type, "ref": ref}`` for a record created
    earlier in the same batch."""
    if (id is None) == (ref is None):
        raise ValueError("link() needs exactly one of id and ref")
    return {"type": type, "id": id} if id is not None else {"type": type, "ref": ref}


def create(type: str, fields: Dict[str, Any], ref: Optional[str] = None) -> Op:
    """Creates a record of ``type``. ``ref`` names it for links later in the same batch."""
    op: Op = {"op": "create", "type": type, "fields": dict(fields)}
    if ref is not None:
        op["ref"] = ref
    return op


def update(type: str, id: int, version: int, fields: Dict[str, Any]) -> Op:
    """Changes ``fields`` of a record, refused with a conflict unless the record is still at ``version``."""
    return {"op": "update", "type": type, "id": id, "version": version, "fields": dict(fields)}


def delete(type: str, id: int, version: int) -> Op:
    """Moves a record to the Trash, refused with a conflict unless it is still at ``version``."""
    return {"op": "delete", "type": type, "id": id, "version": version}


def restore(type: str, id: int, version: int) -> Op:
    """Brings a record back from the Trash, refused with a conflict unless it is still at ``version``."""
    return {"op": "restore", "type": type, "id": id, "version": version}
