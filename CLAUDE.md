@AGENTS.md

# Claude Code notes

- The shared rules above apply in full. This file only adds Claude Code specifics.
- Use plan mode for anything touching the data model, permissions, the event journal, or the sync protocol, and write an ADR before implementing.
- Prefer many small, verified steps over one large change. Run `npm run typecheck` and `npm test` after each step.
- When a session ends, update `docs/STATUS.md` so the next session (Claude Code or Grok) can continue without this conversation.
