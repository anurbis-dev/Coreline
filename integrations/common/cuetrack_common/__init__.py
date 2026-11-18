"""Shared Cuetrack DCC code (ADR-0032): agent client, panel actions, host protocol, strings.

Standard library only, no DCC imports. The package has a unique name, so adding
`integrations/common` to `sys.path` cannot shadow another plugin's `client` or
`actions` module. The Blender add-on ships a copy of this package inside itself
(`npm run sync:integrations`).
"""
