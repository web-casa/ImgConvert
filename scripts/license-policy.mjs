// SPDX-License-Identifier: Apache-2.0

const ALLOWED_LICENSES = new Set([
  "0bsd",
  "apache-2.0",
  "blueoak-1.0.0",
  "bsd-2-clause",
  "bsd-3-clause",
  "bsl-1.0",
  "cc-by-4.0",
  "cc0-1.0",
  "cdla-permissive-2.0",
  "isc",
  "mit",
  "mit-0",
  "mpl-2.0",
  "python-2.0",
  "unicode-3.0",
  "unicode-dfs-2016",
  "unlicense",
  "wtfpl",
  "zlib",
]);

function isAllowedTerm(token) {
  return ALLOWED_LICENSES.has(String(token).trim().toLowerCase());
}

/**
 * Returns true when an SPDX-style license expression has no fully-allowlisted
 * permissive path (including Unknown, GPL/AGPL/LGPL, or unreviewed custom terms).
 * OR means the distributor may select an allowlisted branch; AND means every
 * branch must be allowlisted.
 */
export function requiresForbiddenLicense(expression) {
  const raw = String(expression ?? "").trim();
  if (!raw) return true;
  const tokens = raw.match(/\(|\)|\bAND\b|\bOR\b|\bWITH\b|[^\s()]+/gi) ?? [];
  let index = 0;

  function parsePrimary() {
    const token = tokens[index];
    if (!token) throw new Error("missing license term");
    if (token === "(") {
      index += 1;
      const allowed = parseOr();
      if (tokens[index] !== ")") throw new Error("missing closing parenthesis");
      index += 1;
      return allowed;
    }
    if ([")", "AND", "OR", "WITH"].includes(token.toUpperCase())) {
      throw new Error("unexpected SPDX operator");
    }
    index += 1;
    let allowed = isAllowedTerm(token);
    if (tokens[index]?.toUpperCase() === "WITH") {
      index += 1;
      const exception = tokens[index];
      if (!exception || ["(", ")", "AND", "OR", "WITH"].includes(exception.toUpperCase())) {
        throw new Error("missing SPDX exception");
      }
      // Only allow standard permissive exceptions paired with an allowed base license.
      allowed = allowed && /^llvm-exception$/i.test(exception);
      index += 1;
    }
    return allowed;
  }

  function parseAnd() {
    let allowed = parsePrimary();
    while (tokens[index]?.toUpperCase() === "AND") {
      index += 1;
      allowed = parsePrimary() && allowed;
    }
    return allowed;
  }

  function parseOr() {
    let allowed = parseAnd();
    while (tokens[index]?.toUpperCase() === "OR") {
      index += 1;
      allowed = parseAnd() || allowed;
    }
    return allowed;
  }

  try {
    if (tokens.length === 0) return true;
    const hasPermissiveChoice = parseOr();
    if (index !== tokens.length) throw new Error("trailing SPDX tokens");
    return !hasPermissiveChoice;
  } catch {
    return true;
  }
}
