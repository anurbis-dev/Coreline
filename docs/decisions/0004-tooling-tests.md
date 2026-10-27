# ADR-0004: Test runner and TypeScript execution

- Status: accepted
- Date: 2026-10-27

## Context

Stage 0 needs tests in CI. AGENTS.md asks for minimal dependencies. Node.js 22.18+ runs `.ts` files directly by stripping type annotations.

## Options considered

1. **Built-in `node:test` with native type stripping.** Zero dependencies, no build step for tests or development. Requires erasable-only TypeScript syntax (no `enum`, `namespace`, parameter properties) and explicit `.ts` extensions in relative imports.
2. **Vitest.** Nicer output and watch mode, but a large dependency tree.
3. **tsx / ts-node plus a runner.** Extra dependency for what Node already does.

## Decision

Option 1. `tsconfig.base.json` sets `erasableSyntaxOnly`, `allowImportingTsExtensions`, and `verbatimModuleSyntax` so the compiler rejects anything Node cannot strip. Tests live next to code as `*.test.ts`; each workspace runs `node --test "src/**/*.test.ts"`.

## Consequences

- Use `as const` objects or string unions instead of `enum`.
- Relative imports are written with `.ts` extensions.
- Node.js 22.18 is the minimum: earlier 22.x releases need a flag for type stripping (`engines` in `package.json`).
- A production build (emit to `dist/`) is still needed for shipping and is added when the server first ships.
- Revisit if test ergonomics (coverage, watch, snapshots) become a bottleneck; `node --test` already has `--watch` and `--experimental-test-coverage`.
