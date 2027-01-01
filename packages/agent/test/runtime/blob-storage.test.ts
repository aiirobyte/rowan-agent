import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BLOB_INLINE_MAX_BYTES,
  BLOB_MANDATORY_COMPRESS_BYTES,
  decodeBlob,
  encodeBlob,
  externalizeLargeValues,
  hydrateBlobValues,
  isBlobRef,
  preferredBlobCodec,
  type BlobCodec,
} from "../../src/runtime/blob-codec";
import { SqliteStore } from "../../src/runtime/index";
import type { MessageId, RunId, ToolCallId } from "../../src/runtime-events";

async function withTempStore<T>(fn: (ctx: { store: SqliteStore; dbPath: string }) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rowan-blob-test-"));
  const dbPath = join(dir, "runtime.sqlite");
  const store = new SqliteStore(dbPath);
  try {
    return await fn({ store, dbPath });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("blob-codec", () => {
  test("round-trips payloads across zstd, gzip, and identity codecs", () => {
    const sample = new TextEncoder().encode("rowan-blob-payload-".repeat(256));
    const codecs: BlobCodec[] = ["identity", "gzip"];
    if (preferredBlobCodec() === "zstd") codecs.push("zstd");

    for (const codec of codecs) {
      const encoded = encodeBlob(sample, { forceCodec: codec });
      expect(encoded.codec).toBe(codec);
      expect(encoded.rawBytes).toBe(sample.byteLength);
      if (codec !== "identity") {
        expect(encoded.data.byteLength).toBeLessThan(sample.byteLength);
      }
      const decoded = decodeBlob(encoded.data, encoded.codec, encoded.rawBytes);
      expect(decoded).toEqual(sample);
    }
  });

  test("rejects unknown codecs and corrupt compressed bytes", () => {
    const sample = new TextEncoder().encode("corrupt-test-data-".repeat(32));
    expect(() => decodeBlob(sample, "brotli-unknown")).toThrow(/Unknown blob codec/);
    expect(() => decodeBlob(new Uint8Array([1, 2, 3, 4]), "gzip")).toThrow(/Failed to decompress gzip blob/);
    if (preferredBlobCodec() === "zstd") {
      expect(() => decodeBlob(new Uint8Array([1, 2, 3, 4]), "zstd")).toThrow(/Failed to decompress zstd blob/);
    }
    expect(() => decodeBlob(sample, "identity", sample.byteLength + 1)).toThrow(/Corrupt blob payload/);
  });

  test("enforces inline (<= 2 KiB), externalize (> 2 KiB), and mandatory compress (> 64 KiB) thresholds", () => {
    const blobs = new Map<string, { data: Uint8Array; codec: string; rawBytes: number }>();
    const put = (raw: Uint8Array, kind: Parameters<typeof encodeBlob>[1] extends infer O ? O extends { kind?: infer K } ? K : never : never) => {
      const encoded = encodeBlob(raw, { kind });
      blobs.set(encoded.hash, { data: encoded.data, codec: encoded.codec, rawBytes: encoded.rawBytes });
      return { hash: encoded.hash, codec: encoded.codec, rawBytes: encoded.rawBytes };
    };

    const inlineStr = "a".repeat(BLOB_INLINE_MAX_BYTES);
    const largeStr = "b".repeat(BLOB_INLINE_MAX_BYTES + 1);
    const result = externalizeLargeValues({ inlineStr, largeStr }, put, { kind: "tool_result" }) as Record<string, unknown>;
    expect(result.inlineStr).toBe(inlineStr);
    expect(isBlobRef(result.largeStr)).toBe(true);

    // > 64 KiB must use compressed codec even for incompressible pseudo-random bytes.
    const randomBytes = new Uint8Array(BLOB_MANDATORY_COMPRESS_BYTES + 1024);
    let seed = 0x12345678;
    for (let i = 0; i < randomBytes.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      randomBytes[i] = (seed >>> 24) & 0xff;
    }
    const encodedRandom = encodeBlob(randomBytes, { kind: "tool_result" });
    if (preferredBlobCodec() !== "identity") {
      expect(encodedRandom.codec).toBe(preferredBlobCodec());
    }
    expect(decodeBlob(encodedRandom.data, encodedRandom.codec, encodedRandom.rawBytes)).toEqual(randomBytes);

    // 2 KiB..64 KiB incompressible data falls back to identity when compression doesn't shrink it.
    const midRandom = randomBytes.subarray(0, 8 * 1024);
    const encodedMid = encodeBlob(midRandom, { kind: "tool_result" });
    expect(encodedMid.codec).toBe("identity");
    expect(encodedMid.data).toEqual(midRandom);
  });

  test("round-trips user JSON literally containing $blob and $esc keys losslessly", () => {
    const blobs = new Map<string, { data: Uint8Array; codec: string; rawBytes: number }>();
    const put = (raw: Uint8Array) => {
      const encoded = encodeBlob(raw, { kind: "json" });
      blobs.set(encoded.hash, { data: encoded.data, codec: encoded.codec, rawBytes: encoded.rawBytes });
      return { hash: encoded.hash, codec: encoded.codec, rawBytes: encoded.rawBytes };
    };
    const get = (hash: string) => blobs.get(hash);

    const payload = {
      literalSmall: { $blob: "user-data" },
      literalShape: { $blob: "not-a-real-hash", bytes: 42, codec: "gzip" },
      literalLarge: { $blob: "Z".repeat(4096) },
      literalEsc: { $esc: "user-esc" },
      nested: [{ $blob: { inner: "ok", big: "Q".repeat(3000) } }],
    };

    const externalized = externalizeLargeValues(payload, put, { kind: "json" });
    const hydrated = hydrateBlobValues(externalized, get);
    expect(hydrated).toEqual(payload);
  });

  test("externalizes and round-trips Uint8Array binary payloads directly as blobs", () => {
    const blobs = new Map<string, { data: Uint8Array; codec: string; rawBytes: number }>();
    const put = (raw: Uint8Array) => {
      const encoded = encodeBlob(raw, { kind: "image" });
      blobs.set(encoded.hash, { data: encoded.data, codec: encoded.codec, rawBytes: encoded.rawBytes });
      return { hash: encoded.hash, codec: encoded.codec, rawBytes: encoded.rawBytes };
    };
    const get = (hash: string) => blobs.get(hash);

    const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const externalized = externalizeLargeValues({ image: binary }, put, { kind: "image" }) as { image: unknown };
    expect(isBlobRef(externalized.image)).toBe(true);
    expect((externalized.image as { encoding?: string }).encoding).toBe("bytes");

    const hydrated = hydrateBlobValues<{ image: Uint8Array }>(externalized, get);
    expect(hydrated.image).toBeInstanceOf(Uint8Array);
    expect(hydrated.image).toEqual(binary);
  });
});

describe("SqliteStore blob deduplication, ref-counting, and rollback safety", () => {
  test("deduplicates identical 64 KiB payloads across calls/messages and ref-counts on agent deletion", async () => {
    await withTempStore(async ({ store, dbPath }) => {
      const owner = await store.openOwner({ ownerId: "blob-owner", leaseMs: 30_000 });
      const repo = (store as unknown as { sqliteRepo: any }).sqliteRepo;
      const agentAId = "agt_blob_a" as any;
      const agentBId = "agt_blob_b" as any;
      const runAId = "run_blob_a" as RunId;
      const runBId = "run_blob_b" as RunId;
      const sharedText = "shared-tool-output-".repeat(3500); // ~66.5 KiB > 64 KiB
      const now = "2026-01-01T00:00:00.000Z";

      repo.withWrite(() => {
        const cfg = { definition: "test", model: { provider: "test", id: "model" } };
        repo.upsertAgent({ id: agentAId, currentConfig: cfg, metadata: { name: "a" }, createdAt: now, updatedAt: now }, 1);
        repo.upsertAgent({ id: agentBId, currentConfig: cfg, metadata: { name: "b" }, createdAt: now, updatedAt: now }, 1);
        repo.upsertRun({ id: runAId, agentId: agentAId, agentSequence: 1, state: "completed", revision: 1, createdAt: now, updatedAt: now }, 1);
        repo.upsertRun({ id: runBId, agentId: agentBId, agentSequence: 1, state: "completed", revision: 1, createdAt: now, updatedAt: now }, 1);
        repo.upsertMessage({
          id: "msg_a1" as MessageId,
          agentId: agentAId,
          runId: runAId,
          sequenceWithinRun: 0,
          role: "tool",
          content: [{ type: "text", text: sharedText }],
          createdAt: now,
        });
        repo.upsertMessage({
          id: "msg_a2" as MessageId,
          agentId: agentAId,
          runId: runAId,
          sequenceWithinRun: 1,
          role: "tool",
          content: [{ type: "text", text: sharedText }],
          createdAt: "2026-01-01T00:00:01.000Z",
        });
        repo.upsertToolCall({
          id: "tc_a1" as ToolCallId,
          agentId: agentAId,
          runId: runAId,
          executionId: "exec_a1",
          status: "completed",
          result: { text: sharedText },
        });
        repo.upsertMessage({
          id: "msg_b1" as MessageId,
          agentId: agentBId,
          runId: runBId,
          sequenceWithinRun: 0,
          role: "tool",
          content: [{ type: "text", text: sharedText }],
          createdAt: "2026-01-01T00:00:02.000Z",
        });
      });

      // Transparent hydration returns exact original text.
      expect(repo.getMessage("msg_a1").content[0].text).toBe(sharedText);
      expect(repo.getToolCall("tc_a1").result.text).toBe(sharedText);
      expect(repo.getMessage("msg_b1").content[0].text).toBe(sharedText);

      const db = new Database(dbPath, { readonly: true });
      try {
        expect((db.query("SELECT COUNT(*) AS cnt FROM blobs").get() as { cnt: number }).cnt).toBe(1);
        expect((db.query("SELECT COUNT(*) AS cnt FROM blob_refs").get() as { cnt: number }).cnt).toBe(4);
      } finally {
        db.close();
      }

      // Deleting agent A removes its 3 refs but preserves the shared blob referenced by agent B.
      await owner.deleteAgent({ agentId: agentAId, expectedRunIds: [runAId], confirmation: "agent-delete-v1" });
      const dbAfterA = new Database(dbPath, { readonly: true });
      try {
        expect((dbAfterA.query("SELECT COUNT(*) AS cnt FROM blobs").get() as { cnt: number }).cnt).toBe(1);
        expect((dbAfterA.query("SELECT COUNT(*) AS cnt FROM blob_refs").get() as { cnt: number }).cnt).toBe(1);
        expect((dbAfterA.query("SELECT COUNT(*) AS cnt FROM blob_refs WHERE agent_id = ?").get(agentAId) as { cnt: number }).cnt).toBe(0);
      } finally {
        dbAfterA.close();
      }

      // Deleting agent B removes the final ref and garbage-collects the blob.
      await owner.deleteAgent({ agentId: agentBId, expectedRunIds: [runBId], confirmation: "agent-delete-v1" });
      const dbAfterB = new Database(dbPath, { readonly: true });
      try {
        expect((dbAfterB.query("SELECT COUNT(*) AS cnt FROM blobs").get() as { cnt: number }).cnt).toBe(0);
        expect((dbAfterB.query("SELECT COUNT(*) AS cnt FROM blob_refs").get() as { cnt: number }).cnt).toBe(0);
      } finally {
        dbAfterB.close();
      }

      await owner.sealAndReleaseOwner();
    });
  });

  test("rolls back blob and blob_refs writes atomically when a write transaction throws", async () => {
    await withTempStore(async ({ store, dbPath }) => {
      const owner = await store.openOwner({ ownerId: "rollback-owner", leaseMs: 30_000 });
      const repo = (store as unknown as { sqliteRepo: any }).sqliteRepo;
      const agentId = "agt_rb" as any;
      const now = "2026-01-01T00:00:00.000Z";
      repo.withWrite(() => {
        repo.upsertAgent({ id: agentId, currentConfig: { definition: "test", model: { provider: "test", id: "model" } }, metadata: { name: "rb" }, createdAt: now, updatedAt: now }, 1);
      });
      const largePayload = "rollback-payload-".repeat(500);

      expect(() => {
        repo.withWrite(() => {
          repo.upsertMessage({
            id: "msg_rb" as MessageId,
            agentId,
            runId: "run_rb" as RunId,
            sequenceWithinRun: 0,
            role: "user",
            content: [{ type: "text", text: largePayload }],
            createdAt: now,
          });
          throw new Error("simulated write failure");
        });
      }).toThrow("simulated write failure");

      const db = new Database(dbPath, { readonly: true });
      try {
        expect((db.query("SELECT COUNT(*) AS cnt FROM blobs").get() as { cnt: number }).cnt).toBe(0);
        expect((db.query("SELECT COUNT(*) AS cnt FROM blob_refs").get() as { cnt: number }).cnt).toBe(0);
        expect((db.query("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number }).cnt).toBe(0);
      } finally {
        db.close();
      }

      await owner.sealAndReleaseOwner();
    });
  });
});
