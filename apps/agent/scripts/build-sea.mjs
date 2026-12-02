// Builds the agent as one executable for Coreline Deck (ADR-0047): esbuild bundles src/main.ts into one CommonJS
// file, and Node's single executable application support (SEA) injects it into a copy of this Node binary.
// The result is named the way Tauri's externalBin expects: dist/coreline-agent-<rust target triple>[.exe].
//
//   node scripts/build-sea.mjs                 bundle and make the executable
//   node scripts/build-sea.mjs --bundle-only   only the bundle, dist/sea/agent.cjs (also: --out-dir <dir>)
//
// Node 22 runs a SEA's main script as CommonJS, so two things in the ES module source are rewritten while bundling:
// the top-level await in main.ts goes into an async function, and the version that local-api.ts reads from
// package.json next to it (no such file next to an executable) is inlined.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const bundleOnly = args.includes("--bundle-only");
const outIndex = args.indexOf("--out-dir");
const outDir = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : join(root, "dist");
const work = join(outDir, "sea");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/** Rust target triples by Node platform and architecture, as Tauri names sidecars. */
const TRIPLES = {
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
};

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
    const exported = ts.isExportDeclaration(st) || ts.isExportAssignment(st) || (ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (exported) throw new Error(`${file}: an entry point with top-level code cannot export (${text.trim().split("\n")[0]})`);
    body += text;
  }
  body += source.slice(sf.statements.at(-1)?.getEnd() ?? 0);
  return `${head}\nvoid (async () => {${body}\n})().catch((e) => {\n  console.error(e);\n  process.exit(1);\n});\n`;
}

const VERSION_READ = /JSON\.parse\(\s*readFileSync\(\s*new URL\(\s*"\.\.\/package\.json",\s*import\.meta\.url\s*\),\s*"utf8"\s*\)\s*\)/;

const QUIET_EXPERIMENTAL = `{
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type === "ExperimentalWarning" || warning?.name === "ExperimentalWarning") return;
    return emitWarning.call(process, warning, ...rest);
  };
}`;

/** @type {import("esbuild").Plugin} */
const seaSource = {
  name: "coreline-sea-source",
  setup(b) {
    b.onLoad({ filter: /[\\/]apps[\\/]agent[\\/]src[\\/](main|local-api)\.ts$/ }, (a) => {
      let contents = readFileSync(a.path, "utf8");
      if (a.path.endsWith("local-api.ts")) {
        if (!VERSION_READ.test(contents)) throw new Error("local-api.ts no longer reads ../package.json as expected; update VERSION_READ in build-sea.mjs");
        contents = contents.replace(VERSION_READ, `(${JSON.stringify({ version })})`);
      } else {
        contents = wrapTopLevel(a.path, contents);
      }
      return { contents, loader: "ts" };
    });
  },
};

async function bundle() {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const outfile = join(work, "agent.cjs");
  await build({
    entryPoints: [join(root, "src", "main.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    // Optional native speedups of ws, loaded in a try block; without them ws uses JavaScript.
    external: ["bufferutil", "utf-8-validate"],
    plugins: [seaSource],
    // Anything still reading import.meta would get an empty object in CommonJS: fail instead.
    logOverride: { "empty-import-meta": "error" },
    // As `--no-warnings=ExperimentalWarning` does for `npm start`: node:sqlite is experimental in Node 22.
    banner: { js: QUIET_EXPERIMENTAL },
    legalComments: "none",
    logLevel: "warning",
  });
  return outfile;
}

/** @param {string} cmd @param {string[]} argv */
const run = (cmd, argv) => execFileSync(cmd, argv, { stdio: "inherit" });

async function main() {
  const entry = await bundle();
  if (bundleOnly) {
    console.log(`bundle: ${entry}`);
    return;
  }
  const key = `${process.platform}-${process.arch}`;
  const triple = process.env.CORELINE_SEA_TARGET ?? TRIPLES[/** @type {keyof typeof TRIPLES} */ (key)];
  if (!triple) throw new Error(`no Rust target triple known for ${key}; set CORELINE_SEA_TARGET`);
  const blob = join(work, "agent.blob");
  const config = join(work, "sea-config.json");
  writeFileSync(config, JSON.stringify({ main: entry, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }));
  run(process.execPath, ["--experimental-sea-config", config]);

  const exe = join(outDir, `coreline-agent-${triple}${process.platform === "win32" ? ".exe" : ""}`);
  rmSync(exe, { force: true });
  copyFileSync(process.execPath, exe);
  // The copied node binary keeps its vendor signature, which the injection invalidates ("signature seems corrupted"
  // on Windows is that warning). Release builds sign the result; macOS needs the old signature removed first.
  if (process.platform === "darwin") run("codesign", ["--remove-signature", exe]);
  const { inject } = (await import("postject")).default;
  await inject(exe, "NODE_SEA_BLOB", readFileSync(blob), {
    sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
  });
  // macOS refuses to run a modified binary without a signature; an ad-hoc one is enough until release signing.
  if (process.platform === "darwin") run("codesign", ["--sign", "-", exe]);
  console.log(`agent executable: ${exe}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
