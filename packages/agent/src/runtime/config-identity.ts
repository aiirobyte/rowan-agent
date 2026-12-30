import { assertUtf8ByteLimit } from "./json";

export const CONFIG_IDENTITY_BYTES = 256;

export function assertConfigIdentity(identity: unknown): asserts identity is string {
  if (typeof identity !== "string" || identity.length === 0) {
    throw new TypeError("config.identity must be non-empty");
  }
  assertUtf8ByteLimit(identity, CONFIG_IDENTITY_BYTES, "config.identity");
}
