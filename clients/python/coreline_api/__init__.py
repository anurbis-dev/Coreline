"""Python client for Coreline (ADR-0105): standard library only, Python 3.9+.

    from coreline_api import Coreline, link
    cl = Coreline.from_env()  # CORELINE_SERVER and CORELINE_TOKEN, or `coreline login`
    for shot in cl.find("shot", {"field": "status", "op": "is", "value": "ip"}, sort="code"):
        print(shot["id"], shot["fields"]["code"])

See clients/python/README.md and docs/API.md.
"""

# The Coreline release this library ships with (root package.json); a unit test keeps them equal.
__version__ = "0.1.0"

from .client import MAX_PAGE, Coreline, sort_spec  # noqa: E402
from .errors import (  # noqa: E402
    AuthenticationError,
    ConflictError,
    CorelineError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    TransportError,
    ValidationError,
)
from .ops import link  # noqa: E402
from . import ops  # noqa: E402

__all__ = [
    "__version__",
    "Coreline",
    "MAX_PAGE",
    "sort_spec",
    "link",
    "ops",
    "CorelineError",
    "TransportError",
    "ValidationError",
    "AuthenticationError",
    "PermissionDeniedError",
    "NotFoundError",
    "ConflictError",
    "RateLimitError",
    "ServerError",
]
