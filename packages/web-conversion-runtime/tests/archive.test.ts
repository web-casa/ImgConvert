import { describe, expect, it, vi } from "vitest";

import {
  ARCHIVE_SCHEMA_VERSION,
  ArchiveScheduler,
  assertArchiveRequest,
  isArchiveWorkerResult,
  sanitizeBatchFileName,
  type ArchiveWorkerLike,
} from "../src/index";
import { registerArchiveWorker } from "../src/workers/archive";

class FakeArchiveScope {
  readonly messages: unknown[] = [];
  #listener: ((event: MessageEvent<unknown>) => void) | undefined;

  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.#listener = listener;
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  dispatch(data: unknown): void {
    this.#listener?.({ data } as MessageEvent<unknown>);
  }
}

describe("shared archive runtime", () => {
  it("keeps filename validation independent from Web UI code", () => {
    expect(sanitizeBatchFileName("CON.png")).toBe("_CON.png");
    expect(() =>
      assertArchiveRequest({
        files: [{ blob: new Blob(["ok"]), name: "../result.png" }],
        maxBytes: 1024,
      }),
    ).toThrow("Archive entry is invalid");
  });

  it("ignores malformed commands and creates a bounded stored ZIP", async () => {
    const scope = new FakeArchiveScope();
    registerArchiveWorker(scope);
    scope.dispatch({ type: "create-archive" });
    expect(scope.messages).toEqual([]);

    scope.dispatch({
      executionId: "archive-test:1",
      request: {
        files: [{ blob: new Blob(["local image bytes"]), name: "result.txt" }],
        maxBytes: 4096,
      },
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      type: "create-archive",
    });

    await vi.waitFor(() => expect(scope.messages).toHaveLength(2));
    expect(scope.messages[0]).toMatchObject({ completed: 1, type: "archive-progress" });
    expect(isArchiveWorkerResult(scope.messages[1])).toBe(true);
  });

  it("fails immediately instead of hanging when ArchiveScheduler.#onMessage encounters a failing archive Blob", async () => {
    let terminated = false;
    const fakeWorker: ArchiveWorkerLike = {
      onerror: null,
      onmessage: null,
      onmessageerror: null,
      postMessage(command) {
        const brokenBlob = new Blob(["PK\x03\x04"], { type: "application/zip" });
        brokenBlob.slice = () =>
          ({
            arrayBuffer: () => Promise.reject(new Error("simulated I/O failure")),
          }) as unknown as Blob;
        queueMicrotask(() => {
          fakeWorker.onmessage?.({
            data: {
              completed: 1,
              executionId: command.executionId,
              schemaVersion: ARCHIVE_SCHEMA_VERSION,
              total: 1,
              type: "archive-progress",
            },
          } as MessageEvent<unknown>);
          fakeWorker.onmessage?.({
            data: {
              executionId: command.executionId,
              outcome: {
                archive: brokenBlob,
                entryCount: 1,
                ok: true,
              },
              schemaVersion: ARCHIVE_SCHEMA_VERSION,
              type: "archive-result",
            },
          } as MessageEvent<unknown>);
        });
      },
      terminate() {
        terminated = true;
      },
    };

    const scheduler = new ArchiveScheduler({
      timeoutMs: 60_000,
      workerFactory: () => fakeWorker,
    });
    const handle = scheduler.enqueue("job_broken", {
      files: [{ blob: new Blob(["ok"]), name: "a.png" }],
      maxBytes: 1024,
    });
    await expect(handle.outcome).resolves.toEqual({ ok: false, reason: "worker-failed" });
    expect(terminated).toBe(true);
    scheduler.dispose();
  });
});
