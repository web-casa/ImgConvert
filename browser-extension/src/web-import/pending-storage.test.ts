// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";

import { createPendingImageImport, PENDING_IMPORT_TTL_MS } from "./descriptor";
import {
  clearPendingImageImportForWindow,
  isPendingImportStorageKey,
  pendingImportStorageKey,
  purgeExpiredPendingImageImports,
  removePendingImageImportIfNonce,
  storePendingImageImport,
  takePendingImageImport,
} from "./pending-storage";

const NOW = 1_800_000_000_000;
const descriptor = createPendingImageImport({
  documentUrl: "https://photos.example.net/",
  nonce: "123e4567-e89b-42d3-a456-426614174000",
  now: NOW,
  sourceUrl: "https://cdn.example.net/image.png",
});

function storageFixture() {
  const values: Record<string, unknown> = {};
  return {
    api: {
      get: vi.fn(async (key: null | string) =>
        key === null ? { ...values } : key in values ? { [key]: values[key] } : {},
      ),
      remove: vi.fn(async (key: string) => {
        delete values[key];
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(values, items);
      }),
    },
    values,
  };
}

describe("pending import session storage", () => {
  it("uses bounded per-window keys", () => {
    expect(pendingImportStorageKey(0)).toBe("imgconvert.pendingImport.0");
    expect(pendingImportStorageKey(undefined)).toBe("imgconvert.pendingImport.current");
    expect(isPendingImportStorageKey("imgconvert.pendingImport.42")).toBe(true);
    expect(isPendingImportStorageKey("imgconvert.pendingImport.-1")).toBe(false);
    expect(isPendingImportStorageKey("imgconvert.preferences")).toBe(false);
  });

  it("stores and destructively consumes a valid descriptor", async () => {
    const fixture = storageFixture();
    await storePendingImageImport(fixture.api, 7, descriptor);

    await expect(takePendingImageImport(fixture.api, 7, NOW)).resolves.toEqual(descriptor);
    await expect(takePendingImageImport(fixture.api, 7, NOW)).resolves.toBeUndefined();
    expect(fixture.values).toEqual({});
  });

  it("serializes simultaneous claims so only one receives the descriptor", async () => {
    const fixture = storageFixture();
    await storePendingImageImport(fixture.api, 9, descriptor);

    const claims = await Promise.all([
      takePendingImageImport(fixture.api, 9, NOW),
      takePendingImageImport(fixture.api, 9, NOW),
    ]);
    expect(claims.filter(Boolean)).toEqual([descriptor]);
  });

  it("does not disclose a descriptor if destructive removal fails", async () => {
    const fixture = storageFixture();
    await storePendingImageImport(fixture.api, 3, descriptor);
    fixture.api.remove.mockRejectedValueOnce(new Error("storage unavailable"));

    await expect(takePendingImageImport(fixture.api, 3, NOW)).rejects.toThrow(
      "storage unavailable",
    );
  });

  it("serializes writes behind an in-flight empty claim so a new handoff is not deleted", async () => {
    const fixture = storageFixture();
    let markGetStarted: (() => void) | undefined;
    const getStarted = new Promise<void>((resolve) => {
      markGetStarted = resolve;
    });
    let releaseGet: (() => void) | undefined;
    fixture.api.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          markGetStarted?.();
          releaseGet = () => resolve({});
        }),
    );

    const claimPromise = takePendingImageImport(fixture.api, 11, NOW);
    const storePromise = storePendingImageImport(fixture.api, 11, descriptor);
    await getStarted;
    expect(fixture.api.set).not.toHaveBeenCalled();
    releaseGet?.();
    await expect(claimPromise).resolves.toBeUndefined();
    await storePromise;

    await expect(takePendingImageImport(fixture.api, 11, NOW)).resolves.toEqual(descriptor);
  });

  it("expires unclaimed handoffs without deleting a newer handoff for the same window", async () => {
    const fixture = storageFixture();
    const newer = createPendingImageImport({
      documentUrl: "https://photos.example.net/",
      nonce: "223e4567-e89b-42d3-a456-426614174000",
      now: NOW + 10_000,
      sourceUrl: "https://cdn.example.net/newer.png",
    });
    await storePendingImageImport(fixture.api, 12, descriptor);
    await storePendingImageImport(fixture.api, 12, newer);

    await expect(
      removePendingImageImportIfNonce(fixture.api, 12, descriptor.nonce, NOW + 120_001),
    ).resolves.toBe(false);
    expect(fixture.values[pendingImportStorageKey(12)]).toEqual(newer);

    await expect(
      removePendingImageImportIfNonce(fixture.api, 12, newer.nonce, NOW + 130_001),
    ).resolves.toBe(true);
    expect(fixture.values).toEqual({});
  });

  it("purges expired unclaimed entries across worker restarts while preserving active ones", async () => {
    const fixture = storageFixture();
    const active = createPendingImageImport({
      documentUrl: "https://photos.example.net/",
      nonce: "323e4567-e89b-42d3-a456-426614174000",
      now: NOW + 90_000,
      sourceUrl: "https://cdn.example.net/fresh.png",
    });
    fixture.values["unrelated.key"] = "keep";
    await storePendingImageImport(fixture.api, 1, descriptor);
    await storePendingImageImport(fixture.api, 2, active);

    const remaining = await purgeExpiredPendingImageImports(fixture.api, NOW + 125_000);
    expect(remaining).toEqual([
      {
        expiresAt: active.createdAt + PENDING_IMPORT_TTL_MS,
        nonce: active.nonce,
        windowId: 2,
      },
    ]);
    expect(fixture.values[pendingImportStorageKey(1)]).toBeUndefined();
    expect(fixture.values[pendingImportStorageKey(2)]).toEqual(active);
    expect(fixture.values["unrelated.key"]).toBe("keep");

    await clearPendingImageImportForWindow(fixture.api, 2);
    expect(fixture.values[pendingImportStorageKey(2)]).toBeUndefined();
  });
});
