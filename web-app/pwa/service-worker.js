// SPDX-License-Identifier: Apache-2.0

const BUILD = Object.freeze({
  buildId: "__IMGCONVERT_BUILD_ID__",
  cachePrefix: "__IMGCONVERT_CACHE_PREFIX__",
  compatibilityVersion: "__IMGCONVERT_COMPATIBILITY_VERSION__",
  precacheUrls: __IMGCONVERT_PRECACHE_URLS__, // eslint-disable-line no-undef
  scopePath: "__IMGCONVERT_SCOPE_PATH__",
});

const CACHE_NAMES = Object.freeze({
  engine: `${BUILD.cachePrefix}${BUILD.compatibilityVersion}:${BUILD.buildId}:engine`,
  shell: `${BUILD.cachePrefix}${BUILD.compatibilityVersion}:${BUILD.buildId}:shell`,
});
const CURRENT_CACHE_NAMES = new Set(Object.values(CACHE_NAMES));
const APP_URL = new URL(BUILD.scopePath, self.location.origin).href;
const ASSET_PATH_PREFIX = `${BUILD.scopePath}assets/`;
const CMAP_PATH_PREFIX = `${BUILD.scopePath}cmaps/`;
const HASHED_ASSET_PATTERN = /-[A-Za-z0-9_-]{8,}\.(?:css|js|mjs|png|wasm)$/u;
const CMAP_ASSET_PATTERN = /^[A-Za-z0-9._-]+\.bcmap$/u;

// Track window client IDs that were already open when this worker activated
// (excluding the tab that requested Update & Reload). Prior content-hashed
// caches stay readable until every such client reloads or closes.
let activatingClientId = null;
const legacyClientIds = new Set();

function isCacheableResponse(response) {
  return response.ok && response.type === "basic";
}

function isScopedHashedAsset(url) {
  return (
    url.origin === self.location.origin &&
    url.search === "" &&
    url.pathname.startsWith(ASSET_PATH_PREFIX) &&
    HASHED_ASSET_PATTERN.test(url.pathname)
  );
}

function isScopedCmapAsset(url) {
  return (
    url.origin === self.location.origin &&
    url.search === "" &&
    url.pathname.startsWith(CMAP_PATH_PREFIX) &&
    CMAP_ASSET_PATTERN.test(url.pathname.slice(CMAP_PATH_PREFIX.length))
  );
}

function isEngineAsset(url) {
  return (
    isScopedCmapAsset(url) ||
    url.pathname.endsWith(".wasm") ||
    /(?:archive|pdf-codec|raster-codec|svg-codec|pdf)\.worker-/u.test(url.pathname)
  );
}

async function deleteObsoleteImgConvertCaches() {
  try {
    const names = await self.caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(BUILD.cachePrefix) && !CURRENT_CACHE_NAMES.has(name))
        .map((name) => self.caches.delete(name)),
    );
  } catch {
    // Cache pruning is best-effort and must not disrupt active tabs.
  }
}

async function pruneObsoleteCachesIfLegacyClientsGone() {
  if (legacyClientIds.size === 0) return;
  try {
    const openClients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
    const liveIds = new Set(openClients.map((client) => client.id));
    for (const id of legacyClientIds) {
      if (!liveIds.has(id)) legacyClientIds.delete(id);
    }
    if (legacyClientIds.size === 0) {
      await deleteObsoleteImgConvertCaches();
    }
  } catch {
    // Retry on the next client lifecycle event if clients.matchAll fails.
  }
}

async function matchRetainedImgConvertCache(request) {
  try {
    const names = await self.caches.keys();
    for (const name of names) {
      if (!name.startsWith(BUILD.cachePrefix) || CURRENT_CACHE_NAMES.has(name)) continue;
      const cache = await self.caches.open(name);
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
    }
  } catch {
    // Best-effort fallback only.
  }
  return undefined;
}

async function cacheFirst(request, cacheName) {
  let cache;
  try {
    cache = await self.caches.open(cacheName);
    // The URL is already restricted to same-origin, scoped, content-hashed assets or CMaps.
    // Ignore Vary so dev/proxy-added `Vary: Origin` cannot break the offline copy.
    const cached = await cache.match(request, { ignoreVary: true });
    if (cached) return cached;
  } catch {
    // Fall through to retained caches or network when Cache Storage rejects reads.
  }
  const retained = await matchRetainedImgConvertCache(request);
  if (retained) return retained;
  const response = await self.fetch(request);
  if (cache && isCacheableResponse(response)) {
    try {
      await cache.put(request, response.clone());
    } catch {
      // Serve the fetched network response even when storage quota is full.
    }
  }
  return response;
}

async function navigationNetworkFirst(request) {
  let cache;
  try {
    cache = await self.caches.open(CACHE_NAMES.shell);
  } catch {
    cache = undefined;
  }
  try {
    const response = await self.fetch(request);
    const contentType = response.headers.get("content-type") ?? "";
    const requestUrl = new URL(request.url);
    const isCanonicalAppNavigation =
      requestUrl.pathname === BUILD.scopePath ||
      requestUrl.pathname === `${BUILD.scopePath}index.html`;
    if (
      cache &&
      isCanonicalAppNavigation &&
      isCacheableResponse(response) &&
      contentType.includes("text/html")
    ) {
      try {
        await cache.put(APP_URL, response.clone());
      } catch {
        // Ignore quota failures when caching a successful online navigation.
      }
    }
    return response;
  } catch {
    try {
      const cached = await cache?.match(APP_URL, { ignoreVary: true });
      return cached ?? Response.error();
    } catch {
      return Response.error();
    }
  }
}

async function offlineShellReady() {
  try {
    const cache = await self.caches.open(CACHE_NAMES.shell);
    const matches = await Promise.all(
      BUILD.precacheUrls.map((url) => cache.match(url, { ignoreVary: true })),
    );
    return matches.every(Boolean);
  } catch {
    return false;
  }
}

async function precacheOfflineShell() {
  const cache = await self.caches.open(CACHE_NAMES.shell);
  const requests = BUILD.precacheUrls.map(
    (url) => new Request(url, { cache: "reload", credentials: "same-origin" }),
  );
  await cache.addAll(requests);
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheOfflineShell());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const openClients = await self.clients.matchAll({
        includeUncontrolled: true,
        type: "window",
      });
      legacyClientIds.clear();
      for (const client of openClients) {
        if (activatingClientId === null || client.id !== activatingClientId) {
          // If activation happened via Update & Reload, keep caches alive for
          // every other open tab that has not reloaded into this build yet.
          if (activatingClientId !== null || openClients.length > 1) {
            legacyClientIds.add(client.id);
          }
        }
      }
      activatingClientId = null;
      await self.clients.claim();
      if (legacyClientIds.size === 0) {
        await deleteObsoleteImgConvertCaches();
      }
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data?.type === "IMGCONVERT_VERSION_REQUEST") {
    event.waitUntil(
      (async () => {
        await pruneObsoleteCachesIfLegacyClientsGone();
        event.ports[0]?.postMessage({
          buildId: BUILD.buildId,
          compatibilityVersion: BUILD.compatibilityVersion,
          offlineReady: await offlineShellReady(),
          type: "IMGCONVERT_VERSION_RESPONSE",
        });
      })(),
    );
    return;
  }
  if (data?.type === "IMGCONVERT_PREPARE_OFFLINE") {
    event.waitUntil(
      (async () => {
        try {
          await precacheOfflineShell();
          event.ports[0]?.postMessage({ ok: true, type: "IMGCONVERT_PREPARE_RESPONSE" });
        } catch {
          event.ports[0]?.postMessage({ ok: false, type: "IMGCONVERT_PREPARE_RESPONSE" });
        }
      })(),
    );
    return;
  }
  if (
    data?.type === "IMGCONVERT_ACTIVATE" &&
    data.buildId === BUILD.buildId &&
    data.compatibilityVersion === BUILD.compatibilityVersion
  ) {
    activatingClientId =
      event.source && typeof event.source.id === "string" ? event.source.id : null;
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BUILD.scopePath)) return;
  if (request.mode === "navigate") {
    event.waitUntil(pruneObsoleteCachesIfLegacyClientsGone());
    event.respondWith(navigationNetworkFirst(request));
    return;
  }
  if (!isScopedHashedAsset(url) && !isScopedCmapAsset(url)) return;
  event.respondWith(
    cacheFirst(request, isEngineAsset(url) ? CACHE_NAMES.engine : CACHE_NAMES.shell),
  );
});
