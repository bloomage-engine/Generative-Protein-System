/**
 * Password hashing with Argon2id, using Node's BUILT-IN `crypto.argon2`
 * (Node 24; no native dependency). The encoded form is self-describing, so the
 * cost parameters can be raised later without a migration:
 *
 *   argon2id$<memoryKiB>$<passes>$<parallelism>$<nonce-b64url>$<tag-b64url>
 *
 * Verification recomputes the tag with the stored nonce and parameters and
 * compares in constant time. A malformed hash is a failed verification, never a
 * throw — the caller answers the same generic "invalid credentials".
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as nodeCrypto from "node:crypto";

/** `@types/node` 20 predates the built-in Argon2 API; the runtime is Node 24. */
type Argon2Callback = (error: Error | null, tag: Buffer) => void;
const argon2 = (
  nodeCrypto as unknown as {
    argon2: (
      algorithm: "argon2id",
      parameters: {
        message: Buffer;
        nonce: Buffer;
        parallelism: number;
        tagLength: number;
        memory: number;
        passes: number;
      },
      callback: Argon2Callback,
    ) => void;
  }
).argon2;

const ALGORITHM = "argon2id";
/** OWASP's Argon2id baseline: 19 MiB, 2 passes, 1 lane. */
const MEMORY_KIB = 19_456;
const PASSES = 2;
const PARALLELISM = 1;
const TAG_BYTES = 32;
const NONCE_BYTES = 16;

export async function hashPassword(password: string): Promise<string> {
  if (password.length === 0) throw new Error("password must not be empty");
  const nonce = randomBytes(NONCE_BYTES);
  const tag = await argon2Tag(password, nonce, MEMORY_KIB, PASSES, PARALLELISM, TAG_BYTES);
  return [
    ALGORITHM,
    MEMORY_KIB,
    PASSES,
    PARALLELISM,
    nonce.toString("base64url"),
    tag.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseEncoded(encoded);
  if (!parsed) return false;
  try {
    const tag = await argon2Tag(
      password,
      parsed.nonce,
      parsed.memory,
      parsed.passes,
      parsed.parallelism,
      parsed.tag.length,
    );
    return tag.length === parsed.tag.length && timingSafeEqual(tag, parsed.tag);
  } catch {
    return false;
  }
}

interface ParsedHash {
  memory: number;
  passes: number;
  parallelism: number;
  nonce: Buffer;
  tag: Buffer;
}

function parseEncoded(encoded: string): ParsedHash | null {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== ALGORITHM) return null;
  const memory = integer(parts[1], 8, 1_048_576);
  const passes = integer(parts[2], 1, 16);
  const parallelism = integer(parts[3], 1, 16);
  if (memory === null || passes === null || parallelism === null) return null;
  try {
    const nonce = Buffer.from(parts[4]!, "base64url");
    const tag = Buffer.from(parts[5]!, "base64url");
    if (nonce.length < 8 || tag.length < 16) return null;
    return { memory, passes, parallelism, nonce, tag };
  } catch {
    return null;
  }
}

function integer(raw: string | undefined, min: number, max: number): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function argon2Tag(
  message: string,
  nonce: Buffer,
  memory: number,
  passes: number,
  parallelism: number,
  tagLength: number,
): Promise<Buffer> {
  if (typeof argon2 !== "function") {
    return Promise.reject(
      new Error("Argon2id requires Node 24+ (crypto.argon2); upgrade the service runtime"),
    );
  }
  return new Promise((resolve, reject) => {
    argon2(
      ALGORITHM,
      {
        message: Buffer.from(message, "utf8"),
        nonce,
        parallelism,
        tagLength,
        memory,
        passes,
      },
      (error, tag) => (error ? reject(error) : resolve(tag)),
    );
  });
}
