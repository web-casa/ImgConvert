// SPDX-License-Identifier: Apache-2.0

// Regression checks for the PDF.js/core-js code cited in the 0.3.3 Red Titanium
// rejection. This is a bounded check for that regression, not a general proof
// that arbitrary JavaScript meets every store readability requirement.
export function codeReadabilityFailures(source) {
  const failures = [];
  if (/["'`]java["'`]\s*\+/u.test(source)) {
    failures.push("fragmented javascript: scheme (CWS Red Titanium)");
  }
  if (/\bActiveXObject\b|document\.F\s*=\s*Object/u.test(source)) {
    failures.push("obsolete core-js ActiveX/script-iframe Object.create fallback");
  }
  return failures;
}
