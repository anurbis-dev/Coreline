import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import { configDir, envVar } from "@coreline/shared/node";
import { run } from "./cli.ts";

const interrupted = new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
const code = await run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text + "\n"),
  write: (chunk) => process.stdout.write(chunk),
  err: (text) => process.stderr.write(text + "\n"),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  env: process.env,
  configPath: envVar(process.env, "CONFIG") ?? join(configDir(), "cli.json"),
  interrupted,
  hostName: hostname(),
  // The system browser, without a shell: the URL is one argument, so its "&" are never interpreted.
  openUrl: (url) => {
    const [cmd, args] =
      process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  },
});
process.exit(code);
