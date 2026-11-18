"""The integrations' i18n layer (ADR-0032). English is the primary language.

Every user-facing panel string is an id in `strings.json`, the same table
`integrations/common/strings.js` exports to the UXP panels. Placeholders are
`{name}`. A missing id renders as the id itself, so a typo is visible.
"""

import json
import os
import re

_PLACEHOLDER = re.compile(r"\{(\w+)\}")

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "strings.json"), encoding="utf-8") as _fh:
    STRINGS = json.load(_fh)


def text(key, **params):
    """English text for `key`, with `{name}` placeholders filled from `params`."""
    template = STRINGS.get(key, key)

    def fill(match):
        name = match.group(1)
        return str(params[name]) if name in params else match.group(0)

    return _PLACEHOLDER.sub(fill, template)
