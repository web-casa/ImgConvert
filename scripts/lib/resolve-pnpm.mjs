// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import os from "node:os";

/**
 * Quote a single token for `cmd.exe /d /s /c`.
 * Callers passing the joined command string to `cmd.exe /d /s /c` MUST wrap the
 * entire string in an outer pair of double quotes and pass
 * `windowsVerbatimArguments: true` so `/s` strips only the outer quotes even
 * when both the executable path and later arguments contain spaces.
 */
export function cmdQuote(value) {
  const raw = String(value);
  if (/[\r\n\0]/u.test(raw)) {
    throw new Error("Windows cmd.exe arguments must not contain control newlines or NUL bytes");
  }
  if (/^[A-Za-z0-9_./:=,+-]+$/u.test(raw)) {
    return raw;
  }
  return `"${raw.replaceAll('"', '""')}"`;
}

export function wrapWindowsCmdCommand(tokens) {
  const joined = tokens.map(cmdQuote).join(" ");
  return {
    command: "cmd.exe",
    args: ["/d", "/s", "/c", `"${joined}"`],
    windowsVerbatimArguments: true,
  };
}

export function resolveCommand(command, args, runtimeOptions = {}) {
  const {
    env = process.env,
    platform = os.platform(),
    nodeExecPath = process.execPath,
    fileExists = existsSync,
  } = runtimeOptions;
  const targetIsWindows = platform === "win32";

  if (command === "node") {
    return { command: nodeExecPath, args, windowsVerbatimArguments: false };
  }

  const npmExecPath = env.npm_execpath;
  if (command === "pnpm" && npmExecPath && fileExists(npmExecPath)) {
    if (/\.(?:c|m)?js$/iu.test(npmExecPath)) {
      return {
        command: nodeExecPath,
        args: [npmExecPath, ...args],
        windowsVerbatimArguments: false,
      };
    }
    if (targetIsWindows && /\.(?:cmd|bat)$/iu.test(npmExecPath)) {
      return wrapWindowsCmdCommand([npmExecPath, ...args]);
    }
    return { command: npmExecPath, args, windowsVerbatimArguments: false };
  }

  if (targetIsWindows && command === "pnpm") {
    return wrapWindowsCmdCommand(["pnpm", ...args]);
  }

  return { command, args, windowsVerbatimArguments: false };
}

export function resolvePnpmCommand(args, runtimeOptions = {}) {
  return resolveCommand("pnpm", args, runtimeOptions);
}
