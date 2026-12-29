"""The integrations' i18n layer (ADR-0032, ADR-0121). English is the primary language.

Every user-facing panel string is an id in `strings.json` (English) and in one
`strings.<language>.json` per other language, the same tables
`integrations/common/strings.js` exports to the UXP panels. Placeholders are
`{name}`. A value is a string, or a plural object chosen by the `count`
parameter (`one`/`other` in English; `one`/`few`/`many`/`other` in Russian).
A key missing in a language falls back to English; an unknown key renders as
the key itself, so a typo is visible.

The current language is module state: `choose_language` in `actions.py` sets
it from the Coreline account (through the agent), else the host program's
language (`resolve`).
"""

import json
import locale as _locale
import os
import re

_PLACEHOLDER = re.compile(r"\{(\w+)\}")
_HERE = os.path.dirname(os.path.abspath(__file__))

# Languages the panels ship, English first. Same list as UI_LANGUAGES in packages/shared.
LANGUAGES = ("en", "ru")
# Locale names some systems report instead of a code (Windows: "Russian_Russia").
_NAMES = {"english": "en", "russian": "ru"}


def _load(name):
    with open(os.path.join(_HERE, name), encoding="utf-8") as fh:
        return json.load(fh)


CATALOGS = {code: _load("strings.json" if code == "en" else "strings.%s.json" % code) for code in LANGUAGES}
# The English table, the source of truth.
STRINGS = CATALOGS["en"]

_current = "en"


def normalize(tag):
    """The shipped language a locale tag names ("ru_RU.UTF-8", "ru-RU", "Russian_Russia", "ru"), else None."""
    if not isinstance(tag, str):
        return None
    head = re.split(r"[-_.@\s]", tag.strip().lower(), maxsplit=1)[0]
    code = _NAMES.get(head, head)
    return code if code in LANGUAGES else None


def resolve(account=None, host=None):
    """The account's language when it is one we ship, else the host program's, else English."""
    return normalize(account) or normalize(host) or "en"


def set_language(code):
    """Make `code` the language of `text`. An unknown code means English. Returns the language set."""
    global _current
    _current = normalize(code) or "en"
    return _current


def language():
    """The language `text` uses now."""
    return _current


def system_locale():
    """The operating system's language tag, or None. For hosts that have no UI language of their own."""
    for name in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        value = os.environ.get(name)
        if value and value not in ("C", "POSIX"):
            return value.split(":")[0]
    try:
        return _locale.getlocale()[0]
    except (ValueError, TypeError):
        return None


def plural_category(code, count):
    """CLDR plural category of `count` in language `code` (integers; anything else is "other")."""
    if isinstance(count, bool) or not isinstance(count, int):
        return "other"
    n = abs(count)
    if code == "ru":
        if n % 10 == 1 and n % 100 != 11:
            return "one"
        if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
            return "few"
        return "many"
    return "one" if n == 1 else "other"


def _template(key, params):
    for code in (_current, "en"):
        value = CATALOGS[code].get(key)
        if isinstance(value, dict):
            form = value.get(plural_category(code, params.get("count"))) or value.get("other")
            if isinstance(form, str):
                return form
        elif isinstance(value, str):
            return value
    return key


def text(key, **params):
    """Text for `key` in the current language, with `{name}` placeholders filled from `params`."""

    def fill(match):
        name = match.group(1)
        return str(params[name]) if name in params else match.group(0)

    return _PLACEHOLDER.sub(fill, _template(key, params))
