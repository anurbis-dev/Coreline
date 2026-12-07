"""Coreline at Houdini start: reports this Houdini to Coreline Deck (ADR-0047). The same file sits in every
pythonX.Ylibs folder, so each Houdini version finds it; the work is in integrations/houdini/coreline_startup.py.
"""

try:
    import coreline_startup

    coreline_startup.start()
except Exception:
    # A missing or broken Coreline install must never stop Houdini from starting.
    pass
