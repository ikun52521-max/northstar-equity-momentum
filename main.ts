// Northstar Equity Momentum — sandbox entrypoint.
//
// The make.fun sandbox runs this file offline with no secrets. Its single
// job is to hand the judges the bind proof (PREDICTED.json) byte-for-byte:
// the file ties this repo to the live predicted.gg agent that trades the
// race outside the sandbox. Nothing is parsed, rewritten, or fetched here,
// so the receipt signature inside the JSON survives exactly as issued.

import { copyFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// The bind proof may sit next to this file in a checkout, under /bot in the
// sandbox image, or in the working directory when run by hand. Try all
// three, in that order, and use the first one that exists.
const candidates = [
  join(here, "PREDICTED.json"),
  "/bot/PREDICTED.json",
  join(process.cwd(), "PREDICTED.json"),
];

const source = candidates.find((path) => existsSync(path));
if (!source) {
  console.error("PREDICTED.json not found in any known location");
  process.exit(1);
}

const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outputDir, { recursive: true });

// Copy to a temporary name first, verify the byte count, then rename into
// place. The judges therefore only ever see either no file or the complete
// proof — never a half-written one if the sandbox kills us mid-copy.
const destination = join(outputDir, "PREDICTED.json");
const staging = join(outputDir, ".PREDICTED.json.tmp");
copyFileSync(source, staging);
if (statSync(staging).size !== statSync(source).size) {
  console.error("copied PREDICTED.json size mismatch; refusing to publish");
  process.exit(1);
}
renameSync(staging, destination);
console.log(`copied PREDICTED.json (${statSync(destination).size} bytes) -> ${destination}`);
