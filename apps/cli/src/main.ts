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
});
process.exit(code);
