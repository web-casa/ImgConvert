// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";

import { resolvePnpmCommand } from "../../scripts/lib/resolve-pnpm.mjs";

const browser = process.argv
  .find((argument) => argument.startsWith("--browser="))
  ?.slice("--browser=".length);

if (browser !== "chrome" && browser !== "edge") {
  throw new Error("Expected --browser=chrome or --browser=edge");
}

const resolved = resolvePnpmCommand(["exec", "wxt", "build", "-b", browser]);
const child = spawn(resolved.command, resolved.args, {
  env: { ...process.env, IMGCONVERT_RUNTIME_DIAGNOSTICS: "1" },
  shell: false,
  stdio: "inherit",
  ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
});

const exitCode = await new Promise((resolvePromise, reject) => {
  child.once("error", reject);
  child.once("exit", (code, signal) => {
    if (signal) {
      reject(new Error(`Diagnostics build terminated by ${signal}`));
      return;
    }
    resolvePromise(code ?? 1);
  });
});

if (exitCode !== 0) process.exitCode = exitCode;
