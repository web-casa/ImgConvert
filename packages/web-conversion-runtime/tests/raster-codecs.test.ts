// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from "vitest";

import { rasterCodecs } from "../src/raster-codecs";

class TestImageData {
  readonly data: Uint8ClampedArray;
  readonly height: number;
  readonly width: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

beforeAll(() => {
  if (typeof globalThis.ImageData === "undefined") {
    Object.defineProperty(globalThis, "ImageData", {
      configurable: true,
      value: TestImageData,
    });
  }
});

function makeLocalColorTableOnlyGif(): ArrayBuffer {
  // Minimal valid 1x1 GIF89a with NO global color table (packed=0x00)
  // and a 2-entry local color table: index 0 = (12, 34, 56), index 1 = (255, 0, 0).
  return Uint8Array.from([
    // Header: GIF89a
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    // Logical Screen Descriptor: 1x1, packed=0x00 (no GCT), bg=0, aspect=0
    0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    // Image Descriptor: left=0, top=0, width=1, height=1, packed=0x80 (LCT present, size=2^(0+1)=2)
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x80,
    // Local Color Table (2 * 3 bytes): entry 0 = RGB(12, 34, 56), entry 1 = RGB(255, 0, 0)
    12, 34, 56, 255, 0, 0,
    // Image Data: LZW min code size = 2, sub-block len = 2, codes (clear=4, index 1=1, eoi=5), block terminator
    0x02,
    0x02, 0x4c, 0x01, 0x00,
    // Trailer
    0x3b,
  ]).buffer;
}

describe("raster-codecs GIF decoding", () => {
  it("decodes a static GIF that provides only a local color table", async () => {
    const image = await rasterCodecs.decode("gif", makeLocalColorTableOnlyGif());
    expect(image.width).toBe(1);
    expect(image.height).toBe(1);
    expect([...image.data]).toEqual([255, 0, 0, 255]);
  });
});
