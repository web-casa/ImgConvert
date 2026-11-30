// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, symlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";

import { verifyExtensionZip } from "./check-zip.mjs";

const normalFiles = {
  "manifest.json": '{"manifest_version":3,"version":"0.3.4"}',
  "converter.html": '<script src="background.js"></script>',
  "background.js": 'const answer = "safe";',
  "assets/codec.wasm": Buffer.from([0, 97, 115, 109]),
};

// Real ZIP fixtures, following the existing release-fixture writer. Kept
// independent of the reader so malformed headers can be tested explicitly.
function makeZip(entries, { method = 8, descriptor = false, trailingData = "" } = {}) {
  const locals = [];
  const centrals = [];
  let position = 0;
  for (const [filename, value] of entries) {
    const name = Buffer.from(filename);
    const content = Buffer.from(value);
    let crc = 0xffffffff;
    for (const byte of content) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const compressed =
      method === 8 ? Buffer.concat([deflateRawSync(content), Buffer.from(trailingData)]) : content;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(descriptor ? 8 : 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    if (!descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(content.length, 22);
    }
    const trailer = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      trailer.writeUInt32LE(0x08074b50, 0);
      trailer.writeUInt32LE(crc, 4);
      trailer.writeUInt32LE(compressed.length, 8);
      trailer.writeUInt32LE(content.length, 12);
    }
    const record = Buffer.concat([local, name, compressed, trailer]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(descriptor ? 8 : 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(position, 42);
    locals.push(record);
    centrals.push(Buffer.concat([central, name]));
    position += record.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(position, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function fixture(
  t,
  { files = normalFiles, entries = Object.entries(files), ...options } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "imgconvert-zip-content-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = join(root, "build");
  for (const [name, content] of Object.entries(files)) {
    const path = join(build, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const archive = join(root, "extension.zip");
  const bytes = makeZip(entries, options);
  await writeFile(archive, bytes);
  return { root, build, archive, bytes, check: () => verifyExtensionZip(archive, build) };
}

for (const method of [0, 8]) {
  for (const descriptor of [false, true]) {
    test(`accepts matching stored/DEFLATE content (method=${method}, descriptor=${descriptor})`, async (t) => {
      const sample = await fixture(t, {
        method,
        descriptor,
        entries: [["assets/", ""], ...Object.entries(normalFiles)],
      });
      assert.equal((await sample.check()).files, 4);
    });
  }
}

test("rejects the review reproduction: clean build but Red Titanium code inside ZIP", async (t) => {
  const files = { ...normalFiles, "background.js": 'var p="script"; var t="java"+p+":";' };
  const sample = await fixture(t, { entries: Object.entries(files) });
  await assert.rejects(sample.check(), /background\.js contains fragmented javascript:/u);
});

test("scans packaged code even when the build has the same forbidden code", async (t) => {
  const sample = await fixture(t, {
    files: { ...normalFiles, "background.js": 'new ActiveXObject("htmlfile")' },
  });
  await assert.rejects(sample.check(), /ActiveX/u);
});

for (const [name, replacement] of [
  ["background.js", 'const answer = "evil";'],
  ["assets/codec.wasm", Buffer.from([0, 97, 115, 110])],
]) {
  test(`rejects same-name, same-size content changes: ${name}`, async (t) => {
    const sample = await fixture(t, {
      entries: Object.entries({ ...normalFiles, [name]: replacement }),
    });
    await assert.rejects(sample.check(), /content differs from build/u);
  });
}

test("rejects missing and extra archive files", async (t) => {
  for (const entries of [
    Object.entries(normalFiles).slice(1),
    [...Object.entries(normalFiles), ["extra.js", ""]],
  ]) {
    const sample = await fixture(t, { entries });
    await assert.rejects(sample.check(), /file list/u);
  }
});

test("rejects bytes hidden after a complete DEFLATE stream", async (t) => {
  const sample = await fixture(t, { trailingData: 'var t="java"+p+":";' });
  await assert.rejects(sample.check(), /unused compressed data/u);
});

test("rejects ZIP directories absent from the build", async (t) => {
  const sample = await fixture(t, {
    entries: [["unexpected/", ""], ...Object.entries(normalFiles)],
  });
  await assert.rejects(sample.check(), /directory does not match build/u);
});

test("rejects invalid paths, duplicate entries and case collisions", async (t) => {
  for (const name of [
    "../escape.js",
    "/absolute.js",
    "C:/drive.js",
    "a\\b.js",
    "a/./b.js",
    "background.js",
    "BACKGROUND.JS",
  ]) {
    const sample = await fixture(t, { entries: [...Object.entries(normalFiles), [name, ""]] });
    await assert.rejects(sample.check(), /unsafe entry path|duplicate entry/u);
  }
});

test("rejects CRC corruption even when the filename is unchanged", async (t) => {
  const sample = await fixture(t, { method: 0 });
  sample.bytes[30 + Buffer.byteLength("manifest.json")] ^= 1;
  await writeFile(sample.archive, sample.bytes);
  await assert.rejects(sample.check(), /CRC mismatch/u);
});

test("rejects inconsistent local filenames and truncated archives", async (t) => {
  const sample = await fixture(t);
  sample.bytes[30] ^= 1;
  await writeFile(sample.archive, sample.bytes);
  await assert.rejects(sample.check(), /local header mismatch/u);
  await writeFile(sample.archive, sample.bytes.subarray(0, -10));
  await assert.rejects(sample.check(), /end-of-central-directory/u);
});

test("rejects encrypted, symlink and overlapping local entries", async (t) => {
  for (const mutation of ["encrypted", "symlink", "overlap"]) {
    const sample = await fixture(t);
    const central = sample.bytes.readUInt32LE(sample.bytes.length - 6);
    if (mutation === "encrypted") sample.bytes.writeUInt16LE(1, central + 8);
    if (mutation === "symlink") sample.bytes.writeUInt32LE((0xa1ff << 16) >>> 0, central + 38);
    if (mutation === "overlap") {
      const second = central + 46 + sample.bytes.readUInt16LE(central + 28);
      sample.bytes.writeUInt32LE(0, second + 42);
    }
    await writeFile(sample.archive, sample.bytes);
    await assert.rejects(
      sample.check(),
      /unsupported entry|non-regular entry|local header mismatch/u,
    );
  }
});

test("bounds both declared and actual decompressed sizes", async (t) => {
  const sample = await fixture(t);
  const central = sample.bytes.readUInt32LE(sample.bytes.length - 6);
  sample.bytes.writeUInt32LE(17 * 1024 * 1024, central + 24);
  await writeFile(sample.archive, sample.bytes);
  await assert.rejects(sample.check(), /16 MiB budget/u);
  sample.bytes.writeUInt32LE(1, central + 24);
  sample.bytes.writeUInt32LE(1, 22);
  await writeFile(sample.archive, sample.bytes);
  await assert.rejects(sample.check(), /larger than|size mismatch/u);
});

test("rejects symlinked build files and oversized archives", async (t) => {
  const sample = await fixture(t);
  const script = join(sample.build, "background.js");
  const target = join(sample.root, "real.js");
  await writeFile(target, await readFile(script));
  await rm(script);
  await symlink(target, script);
  await assert.rejects(sample.check(), /non-regular file/u);
  await writeFile(sample.archive, Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(sample.check(), /8 MiB budget/u);
});
