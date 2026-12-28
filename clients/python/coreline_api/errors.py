"""Exceptions raised by the Coreline client (ADR-0105).

Every error the server answers is a `CorelineError` subclass chosen by HTTP status; the server's own error code,
message and the whole decoded body are kept on the exception.
"""

from __future__ import annotations

from typing import Any, Dict, Optional


class CorelineError(Exception):
    """Base class of every error this library raises.

    Attributes:
        status: The HTTP status, or None when the server did not answer.
        code: The server's error code (``invalid``, ``forbidden``, ``conflict``...), or None.
        message: A human-readable message.
        body: The decoded JSON body of the error answer (``{}`` when there was none).
    """

    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None, body: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.body: Dict[str, Any] = body or {}

    @property
    def details(self) -> Dict[str, Any]:
        """The ``error`` object of the answer, with any extra keys the route adds (``details``, ``index``...)."""
        err = self.body.get("error")
        return err if isinstance(err, dict) else {}

    def __str__(self) -> str:
        prefix = "%s %s: " % (self.status, self.code) if self.status is not None and self.code else ""
        return prefix + self.message


class TransportError(CorelineError):
    """The server could not be reached or did not answer: connection refused, DNS, TLS, timeout.

    A write that timed out may still have been committed by the server.
    """


class ValidationError(CorelineError):
    """400, 413 or 415: the request was refused as invalid (bad field value, unknown field, file too large...)."""


class AuthenticationError(CorelineError):
    """401: no credential, a wrong or revoked API key, or an expired session."""


class PermissionDeniedError(CorelineError):
    """403: the user may not do this (includes ``password_change_required`` for sessions)."""


class NotFoundError(CorelineError):
    """404: the record, type or route does not exist, or the user may not see it."""


class ConflictError(CorelineError):
    """409: the record changed since it was read (stale ``version``), or the selection no longer matches.

    Attributes:
        current: The record as it is now on the server, when the answer includes it.
        index: For a batch, the index of the operation that conflicted, when given.
    """

    @property
    def current(self) -> Optional[Dict[str, Any]]:
        value = self.details.get("current")
        return value if isinstance(value, dict) else None

    @property
    def index(self) -> Optional[int]:
        value = self.details.get("index")
        return value if isinstance(value, int) and not isinstance(value, bool) else None


class RateLimitError(CorelineError):
    """429: too many attempts, or an upload limit (daily volume, unfinished uploads) was reached.

    Attributes:
        retry_after: Seconds to wait, from the ``Retry-After`` header, or None.
    """

    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None, body: Optional[Dict[str, Any]] = None, retry_after: Optional[float] = None) -> None:
        super().__init__(message, status, code, body)
        self.retry_after = retry_after


class ServerError(CorelineError):
    """5xx: the server failed or is unavailable."""


def error_for(status: int, body: Any, retry_after: Optional[str] = None) -> CorelineError:
    """The exception for an error answer with this status and decoded body."""
    data: Dict[str, Any] = body if isinstance(body, dict) else {}
    err = data.get("error") if isinstance(data.get("error"), dict) else {}
    code = err.get("code") if isinstance(err.get("code"), str) else None
    message = err.get("message") if isinstance(err.get("message"), str) else ("HTTP %d" % status)
    if status == 429:
        seconds: Optional[float] = None
        if retry_after:
            try:
                seconds = float(retry_after)
            except ValueError:
                seconds = None
        return RateLimitError(message, status, code, data, seconds)
    if status in (400, 413, 415):
        cls: type = ValidationError
    elif status == 401:
        cls = AuthenticationError
    elif status == 403:
        cls = PermissionDeniedError
    elif status == 404:
        cls = NotFoundError
    elif status == 409:
        cls = ConflictError
    elif status >= 500:
        cls = ServerError
    else:
        cls = CorelineError
    return cls(message, status, code, data)
