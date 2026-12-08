import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const binPath = resolve(process.cwd(), "dist/cli/index.js");
if (existsSync(binPath)) {
  chmodSync(binPath, 0o755);
}
