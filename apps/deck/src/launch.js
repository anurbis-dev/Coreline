// Starts Deck in development (`npm start -w @coreline/deck`) with ELECTRON_RUN_AS_NODE removed.
// Hosts such as this repository's own agent set that variable so their shells stay Node.
// Electron would then run as Node and fail to open a window.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electron = require("electron");
const cwd = fileURLToPath(new URL("..", import.meta.url));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(String(electron), [".", ...process.argv.slice(2)], { cwd, env, stdio: "inherit", windowsHide: false });
child.on("exit", (code) => process.exit(code ?? 0));
