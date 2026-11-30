import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_WEB_CONVERSION_PREFERENCES,
  WEB_CONVERSION_PREFERENCES_KEY,
  WEB_LOCALE_PREFERENCE_KEY,
  WEB_THEME_PREFERENCE_KEY,
  clearWebPreferences,
  loadWebConversionPreferences,
  saveWebConversionPreferences,
  validateWebConversionPreferences,
} from "../src/lib/preferences";
import { clearImgConvertOfflineCaches, isImgConvertCacheName } from "../src/lib/pwa";

describe("Web conversion preferences", () => {
  it("round-trips only bounded non-content settings", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    const preferences = {
      ...DEFAULT_WEB_CONVERSION_PREFERENCES,
      jpegBackground: "#F8F5ED",
      outputFormat: "avif" as const,
      pdfDpi: 144,
      pdfPageRange: "1-3,5",
      quality: 74,
      resizeHeight: 720,
      resizeMode: "custom" as const,
      resizeWidth: 1280,
    };

    saveWebConversionPreferences(storage, preferences);
    expect(loadWebConversionPreferences(storage)).toEqual({
      ...preferences,
      jpegBackground: "#f8f5ed",
    });
    const serialized = values.get(WEB_CONVERSION_PREFERENCES_KEY) ?? "";
    expect(serialized).not.toMatch(/(?:blob:|filename|source|result)/iu);
  });

  it("fails closed for malformed, oversized, or unsafe values", () => {
    const invalid = {
      ...DEFAULT_WEB_CONVERSION_PREFERENCES,
      resizeHeight: 8000,
      resizeMode: "custom",
      resizeWidth: 8000,
    };
    expect(validateWebConversionPreferences(invalid)).toBeUndefined();
    expect(loadWebConversionPreferences({ getItem: () => JSON.stringify(invalid) })).toBe(
      DEFAULT_WEB_CONVERSION_PREFERENCES,
    );
    expect(loadWebConversionPreferences({ getItem: () => "x".repeat(4097) })).toBe(
      DEFAULT_WEB_CONVERSION_PREFERENCES,
    );
    expect(
      loadWebConversionPreferences({
        getItem: () => {
          throw new DOMException("blocked", "SecurityError");
        },
      }),
    ).toBe(DEFAULT_WEB_CONVERSION_PREFERENCES);
  });

  it("clears conversion, locale, and theme keys without touching unrelated storage", () => {
    const removeItem = vi.fn();
    expect(clearWebPreferences({ removeItem, setItem: vi.fn() })).toBe(true);
    expect(removeItem.mock.calls.map(([key]) => key)).toEqual([
      WEB_CONVERSION_PREFERENCES_KEY,
      WEB_LOCALE_PREFERENCE_KEY,
      WEB_THEME_PREFERENCE_KEY,
    ]);
  });

  it("continues clearing remaining keys and reports a storage rejection", () => {
    const attempted: string[] = [];
    const storage = {
      removeItem(key: string) {
        attempted.push(key);
        if (key === WEB_LOCALE_PREFERENCE_KEY) throw new DOMException("blocked", "SecurityError");
      },
      setItem: vi.fn(),
    };

    expect(clearWebPreferences(storage)).toBe(false);
    expect(attempted).toEqual([
      WEB_CONVERSION_PREFERENCES_KEY,
      WEB_LOCALE_PREFERENCE_KEY,
      WEB_THEME_PREFERENCE_KEY,
    ]);
  });
});

describe("ImgConvert offline cache boundary", () => {
  it("deletes only ImgConvert Web cache names", async () => {
    const deleteCache = vi.fn(async (name: string) => name !== "imgconvert-web:missing");
    const cacheStorage = {
      delete: deleteCache,
      keys: async () => [
        "imgconvert-web:web-v1-protocol-1:build:shell",
        "another-product-cache",
        "imgconvert-web:missing",
      ],
    } as unknown as CacheStorage;

    await expect(clearImgConvertOfflineCaches(cacheStorage)).resolves.toBe(1);
    expect(deleteCache.mock.calls.map(([name]) => name)).toEqual([
      "imgconvert-web:web-v1-protocol-1:build:shell",
      "imgconvert-web:missing",
    ]);
    expect(isImgConvertCacheName("another-product-cache")).toBe(false);
  });
});

describe("Service worker cache resilience and multi-tab asset retention", () => {
  const swTemplate = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../pwa/service-worker.js"),
    "utf8",
  );

  function loadServiceWorker(options: {
    buildId: string;
    cacheEntries?: Record<string, Record<string, Response>>;
    openClientIds?: string[];
    putError?: Error;
    fetchImpl?: (request: Request) => Promise<Response>;
  }) {
    const stores = new Map<string, Map<string, Response>>();
    for (const [cacheName, entries] of Object.entries(options.cacheEntries ?? {})) {
      stores.set(cacheName, new Map(Object.entries(entries)));
    }
    const openClientIds = [...(options.openClientIds ?? [])];
    const listeners = new Map<string, Array<(event: unknown) => void>>();

    const caches = {
      delete: vi.fn(async (name: string) => stores.delete(name)),
      keys: vi.fn(async () => [...stores.keys()]),
      open: vi.fn(async (name: string) => {
        let store = stores.get(name);
        if (!store) {
          store = new Map();
          stores.set(name, store);
        }
        return {
          addAll: vi.fn(async () => undefined),
          match: vi.fn(async (req: Request | string) => {
            const key = typeof req === "string" ? req : req.url;
            return store.get(key);
          }),
          put: vi.fn(async (req: Request | string, response: Response) => {
            if (options.putError) throw options.putError;
            const key = typeof req === "string" ? req : req.url;
            store.set(key, response);
          }),
        };
      }),
    };

    const clients = {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => openClientIds.map((id) => ({ id }))),
    };

    const fetchFn = vi.fn(
      options.fetchImpl ??
        (async () => {
          const response = new Response("fetched-body", { status: 200 });
          Object.defineProperty(response, "type", { value: "basic" });
          return response;
        }),
    );

    const selfScope = {
      addEventListener(type: string, listener: (event: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      caches,
      clients,
      fetch: fetchFn,
      location: { origin: "https://imgconvert.web.casa" },
      skipWaiting: vi.fn(async () => undefined),
    };

    const rendered = swTemplate
      .replace("__IMGCONVERT_BUILD_ID__", options.buildId)
      .replace("__IMGCONVERT_CACHE_PREFIX__", "imgconvert-web:")
      .replace("__IMGCONVERT_COMPATIBILITY_VERSION__", "web-v1-protocol-1")
      .replace("__IMGCONVERT_PRECACHE_URLS__", JSON.stringify(["/convert/"]))
      .replace("__IMGCONVERT_SCOPE_PATH__", "/convert/");

    runInNewContext(rendered, {
      Request,
      Response,
      Set,
      URL,
      self: selfScope,
    });

    async function dispatch(type: string, event: Record<string, unknown>) {
      const waits: Promise<unknown>[] = [];
      let responded: Promise<Response> | undefined;
      const wrapped = {
        ...event,
        respondWith(promise: Promise<Response>) {
          responded = promise;
        },
        waitUntil(promise: Promise<unknown>) {
          waits.push(promise);
        },
      };
      for (const listener of listeners.get(type) ?? []) {
        listener(wrapped);
      }
      await Promise.all(waits);
      return responded ? await responded : undefined;
    }

    return { caches, clients, dispatch, fetchFn, openClientIds, stores };
  }

  it("serves fetched assets and CMaps even when cache.put fails with QuotaExceededError", async () => {
    const sw = loadServiceWorker({
      buildId: "bbbbbbbbbbbbbbbb",
      putError: new DOMException("storage full", "QuotaExceededError"),
    });

    const wasmResponse = await sw.dispatch("fetch", {
      request: new Request("https://imgconvert.web.casa/convert/assets/webp_enc-ABCDEF12.wasm"),
    });
    expect(wasmResponse?.status).toBe(200);
    expect(await wasmResponse?.text()).toBe("fetched-body");

    const cmapResponse = await sw.dispatch("fetch", {
      request: new Request("https://imgconvert.web.casa/convert/cmaps/UniJIS-UCS2-H.bcmap"),
    });
    expect(cmapResponse?.status).toBe(200);
    expect(sw.fetchFn).toHaveBeenCalledTimes(2);
  });

  it("retains previous-build caches for un-reloaded tabs and prunes them once those tabs leave", async () => {
    const oldAssetUrl =
      "https://imgconvert.web.casa/convert/assets/raster-codec.worker-OLD12345.js";
    const oldCacheName = "imgconvert-web:web-v1-protocol-1:aaaaaaaaaaaaaaaa:engine";
    const sw = loadServiceWorker({
      buildId: "bbbbbbbbbbbbbbbb",
      cacheEntries: {
        [oldCacheName]: {
          [oldAssetUrl]: new Response("old-worker-bytes", { status: 200 }),
        },
      },
      fetchImpl: async () => {
        throw new Error("offline");
      },
      openClientIds: ["tab-a-legacy", "tab-b-updating"],
    });

    await sw.dispatch("message", {
      data: {
        buildId: "bbbbbbbbbbbbbbbb",
        compatibilityVersion: "web-v1-protocol-1",
        type: "IMGCONVERT_ACTIVATE",
      },
      source: { id: "tab-b-updating" },
    });
    await sw.dispatch("activate", {});

    // Old cache must stay alive because tab-a-legacy has not reloaded yet.
    expect(sw.stores.has(oldCacheName)).toBe(true);
    const offlineHit = await sw.dispatch("fetch", {
      request: new Request(oldAssetUrl),
    });
    expect(await offlineHit?.text()).toBe("old-worker-bytes");

    // Once tab-a-legacy reloads (new client ID) or closes, obsolete caches are pruned.
    sw.openClientIds.splice(0, 1, "tab-a-reloaded");
    const portMessages: unknown[] = [];
    await sw.dispatch("message", {
      data: { type: "IMGCONVERT_VERSION_REQUEST" },
      ports: [{ postMessage: (msg: unknown) => portMessages.push(msg) }],
    });
    expect(sw.stores.has(oldCacheName)).toBe(false);
    expect(portMessages).toHaveLength(1);
  });
});
