// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");

const options = {
  profile: "release",
  bundles: ["msi", "nsis"],
};

for (const arg of process.argv.slice(2)) {
  if (arg === "--") {
    continue;
  } else if (arg.startsWith("--profile=")) {
    options.profile = arg.slice("--profile=".length);
  } else if (arg.startsWith("--bundles=")) {
    options.bundles = arg
      .slice("--bundles=".length)
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
  } else {
    fail(`unknown argument: ${arg}`);
  }
}

if (!["debug", "release"].includes(options.profile)) {
  fail(`unsupported profile: ${options.profile}`);
}

const extensions = { msi: ".msi", nsis: ".exe" };
for (const bundle of options.bundles) {
  if (!extensions[bundle]) {
    fail(`unsupported Windows bundle: ${bundle}`);
  }
}

const targetRoot = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR)
  : path.join(repoRoot, "apps", "gpui", "target");
const bundleRoot = path.join(targetRoot, options.profile, "bundle");
const entries = [];

for (const bundle of options.bundles) {
  const dir = path.join(bundleRoot, bundle);
  if (!existsSync(dir)) {
    fail(`missing bundle directory: ${dir}`);
  }
  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(extensions[bundle]))
    .sort()
    .map((name) => path.join(dir, name));
  if (files.length === 0) {
    fail(`no ${bundle} artifacts found under ${dir}`);
  }
  for (const file of files) {
    if (statSync(file).size <= 0) {
      fail(`empty Windows bundle artifact: ${file}`);
    }
    const rel = path.relative(bundleRoot, file).replaceAll("\\", "/");
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    entries.push(`${digest}  ${rel}`);
  }
}

const checksumPath = path.join(bundleRoot, "SHA256SUMS");
writeFileSync(checksumPath, `${entries.join("\n")}\n`, "utf8");
console.log(`wrote ${checksumPath} (${entries.length} entries)`);

function fail(message) {
  console.error(`generate-windows-release-checksums: ${message}`);
  process.exit(1);
}
