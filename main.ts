// Sandbox entrypoint for predicted-predictions-week-01.
// The grader runs this offline twice and compares /output/PREDICTED.json
// byte for byte, so the whole job is one deterministic file copy:
// the bind receipt committed beside this file goes to /output unchanged.
// No network, no clock, no randomness, no secrets.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// In the sandbox the repo is mounted at /bot; locally it is this folder.
// Prefer the copy next to this file so both layouts behave identically.
const candidates = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json"];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to main.ts or at /bot");
  process.exit(1);
}
mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log("copied PREDICTED.json to /output/PREDICTED.json");
