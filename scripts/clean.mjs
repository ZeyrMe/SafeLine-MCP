import { readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const targets = ["dist", "coverage", ".vitest"];

for (const rel of targets) {
  rmSync(resolve(root, rel), { recursive: true, force: true });
}

for (const entry of readdirSync(root)) {
  if (entry.endsWith(".tgz") || entry.endsWith(".tsbuildinfo")) {
    rmSync(resolve(root, entry), { force: true });
  }
}
