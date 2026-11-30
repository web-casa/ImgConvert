// SPDX-License-Identifier: Apache-2.0
import {
  MAX_PENDING_IMPORT_BYTES,
  PENDING_IMPORT_TTL_MS,
  pendingImportSerializedBytes,
  validatePendingImageImport,
  type PendingImageImport,
} from "./descriptor";

export const PENDING_IMPORT_STORAGE_PREFIX = "imgconvert.pendingImport";

export interface PendingImportSessionStorage {
  get(key: string): Promise<Record<string, unknown>>;
  remove(key: string): Promise<void>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface PendingImportSweepSessionStorage {
  get(key: null | string): Promise<Record<string, unknown>>;
  remove(key: string): Promise<void>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface ActivePendingImportEntry {
  readonly expiresAt: number;
  readonly nonce: string;
  readonly windowId: number | undefined;
}

const pendingImportGates = new Map<string, Promise<void>>();

function validWindowId(windowId: number | undefined): windowId is number {
  return Number.isSafeInteger(windowId) && (windowId ?? -1) >= 0;
}

function parsePendingImportWindowId(key: string): number | undefined {
  const prefix = `${PENDING_IMPORT_STORAGE_PREFIX}.`;
  if (!key.startsWith(prefix)) return undefined;
  const suffix = key.slice(prefix.length);
  if (suffix === "current") return undefined;
  if (!/^\d+$/u.test(suffix)) return undefined;
  const parsed = Number(suffix);
  return validWindowId(parsed) ? parsed : undefined;
}

async function withPendingImportGate<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingImportGates.get(key) ?? Promise.resolve();
  let releaseCurrent: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  pendingImportGates.set(key, current);

  await previous;
  try {
    return await operation();
  } finally {
    releaseCurrent?.();
    if (pendingImportGates.get(key) === current) pendingImportGates.delete(key);
  }
}

export function pendingImportStorageKey(windowId: number | undefined): string {
  return `${PENDING_IMPORT_STORAGE_PREFIX}.${validWindowId(windowId) ? windowId : "current"}`;
}

export function isPendingImportStorageKey(key: string): boolean {
  return (
    key === `${PENDING_IMPORT_STORAGE_PREFIX}.current` ||
    new RegExp(`^${PENDING_IMPORT_STORAGE_PREFIX.replaceAll(".", "\\.")}\\.\\d+$`, "u").test(key)
  );
}

export async function storePendingImageImport(
  session: PendingImportSessionStorage,
  windowId: number | undefined,
  descriptor: PendingImageImport,
): Promise<void> {
  const serializedBytes = pendingImportSerializedBytes(descriptor);
  if (serializedBytes === undefined || serializedBytes > MAX_PENDING_IMPORT_BYTES) {
    throw new RangeError("Pending web-image descriptor exceeds its storage budget");
  }
  const key = pendingImportStorageKey(windowId);
  await withPendingImportGate(key, async () => {
    await session.set({ [key]: descriptor });
  });
}

async function takeWithoutLock(
  session: PendingImportSessionStorage,
  key: string,
  now: number,
): Promise<PendingImageImport | undefined> {
  const stored = await session.get(key);
  if (!(key in stored)) return undefined;
  await session.remove(key);
  return validatePendingImageImport(stored[key], now);
}

export async function takePendingImageImport(
  session: PendingImportSessionStorage,
  windowId: number | undefined,
  now = Date.now(),
): Promise<PendingImageImport | undefined> {
  const key = pendingImportStorageKey(windowId);
  return withPendingImportGate(key, () => takeWithoutLock(session, key, now));
}

export async function removePendingImageImportIfNonce(
  session: PendingImportSessionStorage,
  windowId: number | undefined,
  expectedNonce: string,
  now = Date.now(),
): Promise<boolean> {
  const key = pendingImportStorageKey(windowId);
  return withPendingImportGate(key, async () => {
    const stored = await session.get(key);
    if (!(key in stored)) return false;
    const raw = stored[key];
    const valid = validatePendingImageImport(raw, now);
    const storedNonce =
      raw && typeof raw === "object" && "nonce" in raw
        ? (raw as { nonce?: unknown }).nonce
        : undefined;
    if (valid && valid.nonce !== expectedNonce) return false;
    if (!valid && storedNonce !== undefined && storedNonce !== expectedNonce) {
      // Expired or malformed record from an older handoff; still remove it.
    }
    await session.remove(key);
    return true;
  });
}

export async function clearPendingImageImportForWindow(
  session: PendingImportSessionStorage,
  windowId: number | undefined,
): Promise<void> {
  const key = pendingImportStorageKey(windowId);
  await withPendingImportGate(key, async () => {
    await session.remove(key);
  });
}

export async function purgeExpiredPendingImageImports(
  session: PendingImportSweepSessionStorage,
  now = Date.now(),
): Promise<readonly ActivePendingImportEntry[]> {
  const all = await session.get(null);
  const active: ActivePendingImportEntry[] = [];
  for (const key of Object.keys(all)) {
    if (!isPendingImportStorageKey(key)) continue;
    await withPendingImportGate(key, async () => {
      const current = await session.get(key);
      if (!(key in current)) return;
      const valid = validatePendingImageImport(current[key], now);
      if (!valid) {
        await session.remove(key);
        return;
      }
      active.push(
        Object.freeze({
          expiresAt: valid.createdAt + PENDING_IMPORT_TTL_MS,
          nonce: valid.nonce,
          windowId: parsePendingImportWindowId(key),
        }),
      );
    });
  }
  return Object.freeze(active);
}
