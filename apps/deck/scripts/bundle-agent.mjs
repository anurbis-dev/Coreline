// Bundles the agent into one CommonJS file for the packaged Deck (ADR-0049). Deck runs it on Electron's own Node
// (ELECTRON_RUN_AS_NODE), from the installer's resources folder: Node strips TypeScript types only outside
// node_modules and never inside an asar archive, so the packaged app cannot run apps/agent/src/main.ts directly.
// In development Deck still runs the TypeScript source.
//
//   node scripts/bundle-agent.mjs                  writes dist/agent/agent.cjs
//   node scripts/bundle-agent.mjs --out-dir <dir>  writes <dir>/agent.cjs
//
// Two things in the ES module source are rewritten while bundling to CommonJS: the top-level await in main.ts goes
// into an async function, and the version that local-api.ts reads from ../package.json (no such file next to the
// bundle) is inlined.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

const deckRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentRoot = resolve(deckRoot, "..", "agent");

/**
 * Moves everything but the imports of an ES module into an async function, so that its top-level await works in
 * CommonJS. A failure exits with code 1, as an uncaught top-level await does.
 * @param {string} file
 * @param {string} source
 */
export function wrapTopLevel(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let head = "";
  let body = "";
  for (const st of sf.statements) {
    const text = source.slice(st.getFullStart(), st.getEnd());
    if (ts.isImportDeclaration(st)) {
      head += text;
      continue;
    }
    const exported =
      ts.isExportDeclaration(st) || ts.isExportAssignment(st) || (ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (exported) throw new Error(`${file}: an entry point with top-level code cannot export (${text.trim().split("\n")[0]})`);
    body += text;
  }
  body += source.slice(sf.statements.at(-1)?.getEnd() ?? 0);
  return `${head}\nvoid (async () => {${body}\n})().catch((e) => {\n  console.error(e);\n  process.exit(1);\n});\n`;
}

const VERSION_READ = /JSON\.parse\(\s*readFileSync\(\s*new URL\(\s*"\.\.\/package\.json",\s*import\.meta\.url\s*\),\s*"utf8"\s*\)\s*\)/;

// As `--no-warnings=ExperimentalWarning` does for `npm start`: node:sqlite is still experimental in some Node versions.
const QUIET_EXPERIMENTAL = `{
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type === "ExperimentalWarning" || warning?.name === "ExperimentalWarning") return;
    return emitWarning.call(process, warning, ...rest);
  };
}`;

/**
 * @param {{ outDir?: string }} [opts]
 * @returns {Promise<{ file: string, version: string }>}
 */
export async function bundleAgent(opts = {}) {
  const outDir = opts.outDir ?? join(deckRoot, "dist", "agent");
  const version = JSON.parse(readFileSync(join(agentRoot, "package.json"), "utf8")).version;
  /** @type {import("esbuild").Plugin} */
  const source = {
    name: "coreline-agent-source",
    setup(b) {
      b.onLoad({ filter: /[\\/]apps[\\/]agent[\\/]src[\\/](main|local-api)\.ts$/ }, (a) => {
        let contents = readFileSync(a.path, "utf8");
        if (a.path.endsWith("local-api.ts")) {
          if (!VERSION_READ.test(contents)) throw new Error("local-api.ts no longer reads ../package.json as expected; update VERSION_READ in bundle-agent.mjs");
          contents = contents.replace(VERSION_READ, `(${JSON.stringify({ version })})`);
        } else {
          contents = wrapTopLevel(a.path, contents);
        }
        return { contents, loader: "ts" };
      });
    },
  };
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, "agent.cjs");
  await build({
    entryPoints: [join(agentRoot, "src", "main.ts")],
    outfile: file,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    // Optional native speedups of ws, loaded in a try block; without them ws uses JavaScript.
    external: ["bufferutil", "utf-8-validate"],
    plugins: [source],
    // Anything still reading import.meta would get an empty object in CommonJS: fail instead.
    logOverride: { "empty-import-meta": "error" },
    banner: { js: QUIET_EXPERIMENTAL },
    legalComments: "none",
    logLevel: "warning",
  });
  writeFileSync(join(outDir, "version.json"), JSON.stringify({ version }));
  return { file, version };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--out-dir");
  const { file } = await bundleAgent(i >= 0 && args[i + 1] ? { outDir: resolve(args[i + 1]) } : {});
  console.log(`agent bundle: ${file}`);
}
