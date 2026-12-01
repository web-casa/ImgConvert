// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { codeReadabilityFailures } from "./code-readability.mjs";

test("rejects the Red Titanium snippet with source and minified quote styles", () => {
  for (const quote of ["'", '"', "`"]) {
    const source = `var t = ${quote}java${quote} + p + ${quote}:${quote};`;
    assert.ok(codeReadabilityFailures(source).some((failure) => failure.includes("fragmented")));
  }
  assert.ok(codeReadabilityFailures('new ActiveXObject("htmlfile")').length > 0);
  assert.ok(codeReadabilityFailures('doc.write("document.F=Object")').length > 0);
});

test("allows readable protocol validation and ordinary minification", () => {
  assert.deepEqual(
    codeReadabilityFailures('function a(u){return new URL(u).protocol!=="javascript:"}'),
    [],
  );
});

const runtimeRequire = createRequire(
  new URL("../../packages/web-conversion-runtime/package.json", import.meta.url),
);
for (const name of ["pdf.mjs", "pdf.worker.mjs"]) {
  test(`${name} uses native Object.create with prototype and descriptor semantics intact`, async () => {
    const source = await readFile(
      runtimeRequire.resolve(`pdfjs-dist/legacy/build/${name}`),
      "utf8",
    );
    assert.deepEqual(codeReadabilityFailures(source), []);
    // Execute the actual dependency module that previously contained the IE
    // fallback, without evaluating the rest of PDF.js in a simulated browser.
    const match = source.match(
      /\/\/ MODULE: \.\/node_modules\/core-js\/internals\/object-create\.js\r?\nvar object_create_namespaceFn = \/\*#__PURE__\*\/__webpack_require__\.cw\(\(module\) => \{([\s\S]*?)\r?\n\}\);/u,
    );
    assert.ok(match, "review the patched core-js module when upgrading PDF.js");
    const module = { exports: undefined };
    runInNewContext(match[1], { module, Object });
    const create = module.exports;
    const dictionary = create(null);
    assert.equal(Object.getPrototypeOf(dictionary), null);
    assert.equal("toString" in dictionary, false);
    const prototype = { inherited: true };
    const value = create(prototype, { answer: { value: 42, enumerable: true } });
    assert.equal(Object.getPrototypeOf(value), prototype);
    assert.equal(value.inherited, true);
    assert.deepEqual(Object.getOwnPropertyDescriptor(value, "answer"), {
      value: 42,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  });
}
