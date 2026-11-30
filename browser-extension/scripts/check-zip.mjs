// SPDX-License-Identifier: Apache-2.0
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

import { codeReadabilityFailures } from "./code-readability.mjs";

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;

function requireValid(condition, message) {
  if (!condition) throw new Error(`ZIP validation failed: ${message}`);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Extend the existing central-directory check with bounded content decoding.
// No archive entry is extracted to the filesystem.
function readZipContents(bytes) {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--) {
    if (
      bytes.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length
    ) {
      end = offset;
      break;
    }
  }
  requireValid(end >= 0, "end-of-central-directory record is missing");
  const count = bytes.readUInt16LE(end + 10);
  const directoryStart = bytes.readUInt32LE(end + 16);
  requireValid(
    bytes.readUInt32LE(end + 4) === 0 &&
      bytes.readUInt16LE(end + 8) === count &&
      count !== 0xffff &&
      directoryStart + bytes.readUInt32LE(end + 12) === end,
    "unsupported or invalid central directory (multi-disk/ZIP64 archives are not supported)",
  );
  const entries = new Map();
  const canonicalNames = new Set();
  const localRanges = [];
  let totalBytes = 0;
  let offset = directoryStart;
  for (let index = 0; index < count; index++) {
    requireValid(
      offset + 46 <= end && bytes.readUInt32LE(offset) === 0x02014b50,
      "invalid directory entry",
    );
    const nameLength = bytes.readUInt16LE(offset + 28);
    const next =
      offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    requireValid(next <= end, "directory entry exceeds its bounds");
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    const directory = name.endsWith("/");
    const components = (directory ? name.slice(0, -1) : name).split("/");
    requireValid(
      name.length > 0 &&
        !name.includes("\\") &&
        !name.includes("\0") &&
        !/^[a-z]:/iu.test(name) &&
        components.every((part) => part !== "" && part !== "." && part !== ".."),
      `unsafe entry path: ${name}`,
    );
    const canonicalName = (directory ? name.slice(0, -1) : name).toLowerCase();
    requireValid(!canonicalNames.has(canonicalName), `duplicate entry: ${name}`);
    canonicalNames.add(canonicalName);
    const unixType = (bytes.readUInt32LE(offset + 38) >>> 16) & 0xf000;
    requireValid(
      unixType === 0 || unixType === (directory ? 0x4000 : 0x8000),
      `non-regular entry: ${name}`,
    );
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20);
    const uncompressed = bytes.readUInt32LE(offset + 24);
    const local = bytes.readUInt32LE(offset + 42);
    requireValid(
      (flags & ~0x080e) === 0 && [0, 8].includes(method) && bytes.readUInt16LE(offset + 34) === 0,
      `encrypted or unsupported entry: ${name}`,
    );
    requireValid(
      totalBytes + uncompressed <= MAX_CONTENT_BYTES,
      "uncompressed content exceeds 16 MiB budget",
    );
    requireValid(
      local + 30 <= directoryStart && bytes.readUInt32LE(local) === 0x04034b50,
      `invalid local header: ${name}`,
    );
    const localNameLength = bytes.readUInt16LE(local + 26);
    const start = local + 30 + localNameLength + bytes.readUInt16LE(local + 28);
    let localEnd = start + compressed;
    requireValid(
      localEnd <= directoryStart &&
        bytes.readUInt16LE(local + 6) === flags &&
        bytes.readUInt16LE(local + 8) === method &&
        bytes.subarray(local + 30, local + 30 + localNameLength).equals(nameBytes),
      `local header mismatch: ${name}`,
    );
    if (flags & 8) {
      requireValid(localEnd + 12 <= directoryStart, `missing data descriptor: ${name}`);
      const descriptor = localEnd + (bytes.readUInt32LE(localEnd) === 0x08074b50 ? 4 : 0);
      localEnd = descriptor + 12;
      requireValid(
        localEnd <= directoryStart &&
          bytes.readUInt32LE(descriptor) === checksum &&
          bytes.readUInt32LE(descriptor + 4) === compressed &&
          bytes.readUInt32LE(descriptor + 8) === uncompressed,
        `data descriptor mismatch: ${name}`,
      );
    } else {
      requireValid(
        bytes.readUInt32LE(local + 14) === checksum &&
          bytes.readUInt32LE(local + 18) === compressed &&
          bytes.readUInt32LE(local + 22) === uncompressed,
        `local size/CRC mismatch: ${name}`,
      );
    }
    localRanges.push({ start: local, end: localEnd });
    const data = bytes.subarray(start, start + compressed);
    let decoded = data;
    if (method === 8) {
      const inflated = inflateRawSync(data, {
        maxOutputLength: Math.max(1, uncompressed),
        info: true,
      });
      requireValid(inflated.engine.bytesWritten === compressed, `unused compressed data: ${name}`);
      decoded = inflated.buffer;
    }
    requireValid(decoded.length === uncompressed, `uncompressed size mismatch: ${name}`);
    requireValid(crc32(decoded) === checksum, `CRC mismatch: ${name}`);
    requireValid(!directory || decoded.length === 0, `directory contains data: ${name}`);
    totalBytes += decoded.length;
    entries.set(name, decoded);
    offset = next;
  }
  requireValid(offset === end, "central-directory size does not match");
  let localEnd = 0;
  for (const range of localRanges.sort((left, right) => left.start - right.start)) {
    requireValid(range.start === localEnd, "overlapping or unlisted local entry data");
    localEnd = range.end;
  }
  requireValid(localEnd === directoryStart, "unlisted data before central directory");
  return entries;
}

async function buildFiles(directory, root = directory) {
  requireValid((await lstat(directory)).isDirectory(), "build root must be a real directory");
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await buildFiles(path, root)));
    else {
      requireValid(entry.isFile(), `build contains a non-regular file: ${path}`);
      result.push(relative(root, path).split(sep).join("/"));
    }
  }
  return result;
}

export async function verifyExtensionZip(archivePath, buildRoot) {
  const archiveStat = await lstat(archivePath);
  requireValid(
    archiveStat.isFile() && archiveStat.size <= MAX_ARCHIVE_BYTES,
    "archive must be a regular file within 8 MiB budget",
  );
  const archive = await readFile(archivePath);
  requireValid(archive.length <= MAX_ARCHIVE_BYTES, "archive exceeds 8 MiB budget");
  const entries = readZipContents(archive);
  const expectedFiles = (await buildFiles(buildRoot)).sort();
  const actualFiles = [...entries.keys()].filter((name) => !name.endsWith("/")).sort();
  requireValid(
    JSON.stringify(actualFiles) === JSON.stringify(expectedFiles),
    "file list does not exactly match the unpacked build",
  );
  for (const required of ["manifest.json", "converter.html"])
    requireValid(entries.has(required), `missing ${required}`);
  const expectedDirectories = new Set();
  for (const name of expectedFiles) {
    for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) {
      expectedDirectories.add(`${parent.split(sep).join("/")}/`);
    }
  }
  for (const name of entries.keys()) {
    if (name.endsWith("/")) {
      requireValid(expectedDirectories.has(name), `directory does not match build: ${name}`);
    }
  }
  for (const name of actualFiles) {
    const content = entries.get(name);
    if ([".js", ".mjs"].includes(extname(name))) {
      const failures = codeReadabilityFailures(content.toString("utf8"));
      requireValid(failures.length === 0, `${name} contains ${failures.join("; ")}`);
    }
    const path = join(buildRoot, name);
    const fileStat = await lstat(path);
    requireValid(
      fileStat.isFile() && fileStat.size === content.length,
      `content size differs from build: ${name}`,
    );
    requireValid(content.equals(await readFile(path)), `content differs from build: ${name}`);
  }
  return { files: actualFiles.length, archiveBytes: archive.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  const browser = process.argv
    .find((argument) => argument.startsWith("--browser="))
    ?.slice("--browser=".length);
  if (browser !== "chrome" && browser !== "edge")
    throw new Error("Expected --browser=chrome or --browser=edge");
  const result = await verifyExtensionZip(
    join(projectRoot, ".output", `imgconvert-${browser}-mv3-${packageJson.version}.zip`),
    join(projectRoot, ".output", `${browser}-mv3`),
  );
  console.log(
    `${browser}: ZIP contents, CRC, readability, and build equality passed (${result.files} files, ${result.archiveBytes} bytes)`,
  );
}
