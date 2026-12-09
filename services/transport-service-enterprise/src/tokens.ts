/**
 * The login token: a compact HS256 JWT signed with the deployment's
 * `GPS_AUTH_SECRET`.
 *
 * The service verifies it on every request and compares its `ver` claim with
 * the user's `token_version`, so a password change, a role change, or a
 * disable invalidates every outstanding token without a blocklist. The token
 * never reaches browser JavaScript (the web proxy reads the httpOnly cookie
 * and forwards it as a Bearer header).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface TokenClaims {
  /** User id. */
  sub: string;
  name: string;
  roles: string[];
  /** The user's `token_version` at issue time. */
  ver: number;
  /** Issued-at, seconds since the epoch. */
  iat: number;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

export interface IssueOptions {
  secret: string;
  ttlSeconds: number;
  /** Injectable clock (seconds); tests use it for expiry. */
  nowSeconds?: number;
}

const HEADER = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
/** Tolerated clock skew for `iat` only; expiry is strict. */
const IAT_SKEW_SECONDS = 60;

export function signToken(
  input: Pick<TokenClaims, "sub" | "name" | "roles" | "ver">,
  options: IssueOptions,
): string {
  const issuedAt = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const claims: TokenClaims = {
    ...input,
    iat: issuedAt,
    exp: issuedAt + options.ttlSeconds,
  };
  const body = `${HEADER}.${base64url(JSON.stringify(claims))}`;
  return `${body}.${signature(body, options.secret)}`;
}

/** The verified claims, or null for anything malformed, tampered, or expired. */
export function verifyToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): TokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, provided] = parts as [string, string, string];
  let decodedHeader: unknown;
  try {
    decodedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !decodedHeader ||
    typeof decodedHeader !== "object" ||
    (decodedHeader as { alg?: unknown }).alg !== "HS256"
  ) {
    return null;
  }
  const expected = signature(`${header}.${payload}`, secret);
  const providedBuffer = Buffer.from(provided, "base64url");
  const expectedBuffer = Buffer.from(expected, "base64url");
  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return null;
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isClaims(claims)) return null;
  if (claims.exp <= nowSeconds) return null;
  if (claims.iat > nowSeconds + IAT_SKEW_SECONDS) return null;
  return claims;
}

function isClaims(value: unknown): value is TokenClaims {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c["sub"] === "string" &&
    c["sub"].length > 0 &&
    typeof c["name"] === "string" &&
    Array.isArray(c["roles"]) &&
    c["roles"].every((role) => typeof role === "string") &&
    typeof c["ver"] === "number" &&
    Number.isSafeInteger(c["ver"]) &&
    typeof c["iat"] === "number" &&
    Number.isSafeInteger(c["iat"]) &&
    typeof c["exp"] === "number" &&
    Number.isSafeInteger(c["exp"])
  );
}

function signature(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
