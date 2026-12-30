import { createHash } from "node:crypto";
import * as zlib from "node:zlib";

export type BlobCodec = "zstd" | "gzip" | "identity";

export type BlobKind =
  | "tool_result"
  | "diff"
  | "image"
  | "checkpoint"
  | "message_content"
  | "config_resource"
  | "json";

export interface BlobRef {
  $blob: string;
  bytes: number;
  codec: BlobCodec;
  encoding?: "bytes";
}

export interface EncodedBlob {
  hash: string;
  codec: BlobCodec;
  rawBytes: number;
  data: Uint8Array;
}

export interface BlobPutResult {
  hash: string;
  codec: BlobCodec;
  rawBytes: number;
}

export const BLOB_INLINE_MAX_BYTES = 2 * 1024;
export const BLOB_MANDATORY_COMPRESS_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

type SyncCodecFn = (input: Uint8Array) => Uint8Array;

interface ZstdBinding {
  compress: SyncCodecFn;
  decompress: SyncCodecFn;
}

function resolveZstdBinding(): ZstdBinding | undefined {
  const bunGlobal = (globalThis as { Bun?: { zstdCompressSync?: unknown; zstdDecompressSync?: unknown } }).Bun;
  if (typeof bunGlobal?.zstdCompressSync === "function" && typeof bunGlobal?.zstdDecompressSync === "function") {
    const compress = bunGlobal.zstdCompressSync as (input: Uint8Array) => Uint8Array;
    const decompress = bunGlobal.zstdDecompressSync as (input: Uint8Array) => Uint8Array;
    return {
      compress: (input) => new Uint8Array(compress(input)),
      decompress: (input) => new Uint8Array(decompress(input)),
    };
  }
  const nodeZlib = zlib as unknown as { zstdCompressSync?: unknown; zstdDecompressSync?: unknown };
  if (typeof nodeZlib.zstdCompressSync === "function" && typeof nodeZlib.zstdDecompressSync === "function") {
    const compress = nodeZlib.zstdCompressSync as (input: Uint8Array) => Buffer;
    const decompress = nodeZlib.zstdDecompressSync as (input: Uint8Array) => Buffer;
    return {
      compress: (input) => new Uint8Array(compress(input)),
      decompress: (input) => new Uint8Array(decompress(input)),
    };
  }
  return undefined;
}

export function preferredBlobCodec(): BlobCodec {
  if (resolveZstdBinding()) return "zstd";
  if (typeof zlib.gzipSync === "function" && typeof zlib.gunzipSync === "function") return "gzip";
  return "identity";
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function compressWithCodec(raw: Uint8Array, codec: BlobCodec): Uint8Array {
  if (codec === "identity") return raw;
  if (codec === "zstd") {
    const zstd = resolveZstdBinding();
    if (!zstd) throw new Error("zstd compression is not supported in this runtime");
    return zstd.compress(raw);
  }
  if (codec === "gzip") {
    return new Uint8Array(zlib.gzipSync(raw));
  }
  throw new Error(`Unsupported blob codec: ${String(codec)}`);
}

function decompressWithCodec(data: Uint8Array, codec: BlobCodec): Uint8Array {
  if (codec === "identity") return data;
  if (codec === "zstd") {
    const zstd = resolveZstdBinding();
    if (!zstd) throw new Error("zstd decompression is not supported in this runtime");
    try {
      return zstd.decompress(data);
    } catch (error) {
      throw new Error(`Failed to decompress zstd blob: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (codec === "gzip") {
    try {
      return new Uint8Array(zlib.gunzipSync(data));
    } catch (error) {
      throw new Error(`Failed to decompress gzip blob: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Unknown blob codec: ${String(codec)}`);
}

export function encodeBlob(
  raw: Uint8Array,
  options: { kind?: BlobKind; forceCodec?: BlobCodec } = {},
): EncodedBlob {
  const rawBytes = raw.byteLength;
  const hash = sha256Hex(raw);

  if (options.forceCodec !== undefined) {
    const data = compressWithCodec(raw, options.forceCodec);
    return { hash, codec: options.forceCodec, rawBytes, data };
  }

  const candidateCodec = preferredBlobCodec();
  if (candidateCodec === "identity") {
    return { hash, codec: "identity", rawBytes, data: raw };
  }

  const compressed = compressWithCodec(raw, candidateCodec);
  if (rawBytes > BLOB_MANDATORY_COMPRESS_BYTES || compressed.byteLength < rawBytes) {
    return { hash, codec: candidateCodec, rawBytes, data: compressed };
  }
  return { hash, codec: "identity", rawBytes, data: raw };
}

export function decodeBlob(data: Uint8Array, codec: string, expectedRawBytes?: number): Uint8Array {
  if (codec !== "zstd" && codec !== "gzip" && codec !== "identity") {
    throw new Error(`Unknown blob codec: ${String(codec)}`);
  }
  const raw = decompressWithCodec(data, codec);
  if (expectedRawBytes !== undefined && raw.byteLength !== expectedRawBytes) {
    throw new Error(`Corrupt blob payload: expected ${expectedRawBytes} raw bytes, got ${raw.byteLength}`);
  }
  return raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isBlobRef(value: unknown): value is BlobRef {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 && keys.length !== 4) return false;
  if (typeof value.$blob !== "string" || typeof value.bytes !== "number") return false;
  if (value.codec !== "zstd" && value.codec !== "gzip" && value.codec !== "identity") return false;
  if (keys.length === 4 && value.encoding !== "bytes") return false;
  return true;
}

const hasOwn = Object.prototype.hasOwnProperty;

export function externalizeLargeValues(
  value: unknown,
  putBlob: (raw: Uint8Array, kind: BlobKind) => BlobPutResult,
  options: { kind?: BlobKind } = {},
): unknown {
  const kind = options.kind ?? "json";

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node.length * 3 <= BLOB_INLINE_MAX_BYTES) return node;
      const bytes = textEncoder.encode(node);
      if (bytes.byteLength <= BLOB_INLINE_MAX_BYTES) return node;
      const stored = putBlob(bytes, kind);
      return { $blob: stored.hash, bytes: stored.rawBytes, codec: stored.codec } satisfies BlobRef;
    }

    if (node instanceof Uint8Array) {
      const stored = putBlob(node, kind === "json" ? "image" : kind);
      return {
        $blob: stored.hash,
        bytes: stored.rawBytes,
        codec: stored.codec,
        encoding: "bytes",
      } satisfies BlobRef;
    }

    if (Array.isArray(node)) {
      let changed = false;
      const out = new Array<unknown>(node.length);
      for (let i = 0; i < node.length; i++) {
        const next = walk(node[i]);
        if (next !== node[i]) changed = true;
        out[i] = next;
      }
      return changed ? out : node;
    }

    if (isPlainObject(node)) {
      const needsEscape = hasOwn.call(node, "$blob") || hasOwn.call(node, "$esc");
      let changed = needsEscape;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        const next = walk(v);
        if (next !== v) changed = true;
        out[k] = next;
      }
      if (needsEscape) {
        return { $esc: out };
      }
      return changed ? out : node;
    }

    return node;
  };

  return walk(value);
}

export function hydrateBlobValues<T = unknown>(
  value: unknown,
  getBlob: (hash: string) => { data: Uint8Array; codec: string; rawBytes: number } | undefined,
): T {
  const walkObjectProperties = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = walk(v);
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }

    if (isPlainObject(node)) {
      const keys = Object.keys(node);
      if (keys.length === 1 && keys[0] === "$esc" && isPlainObject(node.$esc)) {
        return walkObjectProperties(node.$esc);
      }
      if (isBlobRef(node)) {
        const row = getBlob(node.$blob);
        if (!row) {
          throw new Error(`Missing blob payload for hash ${node.$blob}`);
        }
        const raw = decodeBlob(row.data, row.codec, node.bytes);
        if (node.encoding === "bytes") return raw;
        return textDecoder.decode(raw);
      }
      return walkObjectProperties(node);
    }

    return node;
  };

  return walk(value) as T;
}
