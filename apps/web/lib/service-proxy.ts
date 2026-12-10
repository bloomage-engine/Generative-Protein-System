/**
 * The relay every `/api` proxy hop runs on.
 *
 * The browser must never talk to the transport-service directly, and every hop
 * shares one policy: the service base URL, the caller's `Authorization` header
 * forwarded upstream, and the upstream's status and body relayed verbatim.
 * Written out per route that was five copies of the same ten lines with the same
 * four-line comment — adding a forwarded header meant editing five files, and a
 * hop that was missing simply did not exist.
 *
 * The relay runs on `lib/stream-proxy.ts` (`node:http`), NOT `fetch`: undici
 * aborts a response body after 300 s of silence, and several of these streams are
 * idle BY DESIGN (the standing watch only pushes when a remote run settles), so
 * every idle watch died at the five-minute mark. A short JSON hop pays nothing
 * for the same treatment — one relay, no "which one does this route use?".
 *
 * `runtime`/`dynamic` stay literal in each route file: Next requires route
 * segment config to be statically analyzable, so it cannot be re-exported from
 * here.
 */
import { NextResponse } from "next/server";
import { requestStream } from "@/lib/stream-proxy";

/** The transport-service origin — one place, so a deployment moves it once. */
export const SERVICE_URL = process.env.TRANSPORT_SERVICE_URL ?? "http://localhost:3001";

export interface ServiceHop {
  /** The upstream path AND its query, e.g. `/api/transport/watch?threadId=s1`. */
  path: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  /** The request body: text for the small JSON hops, or raw bytes / a web stream for an upload. */
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
  /** Request headers for the upstream call (`accept`, `content-type`). */
  headers?: Record<string, string>;
  /** Response headers to relay, by name. Defaults to {@link DEFAULT_FORWARD}. */
  forward?: readonly string[];
  /**
   * Tie the upstream's lifetime to the client's. Only hops that outlive a
   * vanished client by design opt in (the standing WATCH) — a run or an upload
   * must keep going server-side after the client goes.
   */
  signal?: AbortSignal;
}

/** What a proxied answer needs: its type, length, name, freshness and session cookie. */
const DEFAULT_FORWARD = [
  "content-type",
  "content-length",
  "content-disposition",
  "cache-control",
  "set-cookie",
] as const;

/** The upstream URL for a path. */
export function serviceUrl(path: string): string {
  return `${SERVICE_URL}${path}`;
}

/** The session cookie the hosted login sets (httpOnly; never read by client JS). */
export const SESSION_COOKIE = "gps_token";

/**
 * The caller's credential for the upstream service.
 *
 * Hosted mode keeps the JWT in an httpOnly cookie, so the server-side hop is
 * the ONLY place that can turn it into the `Authorization: Bearer` the service
 * accepts. An explicit header still wins (a future CLI/token client), and a
 * single-user install sends neither — there is no login there.
 */
export function serviceAuth(request: Request): Record<string, string> {
  const explicit = request.headers.get("authorization");
  if (explicit) return { authorization: explicit };
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** One cookie from a `Cookie` header; first match wins. */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return undefined;
}

/**
 * Relay one hop. The upstream's status and body pass through VERBATIM — a proxy
 * that re-shapes an error only hides the service's own diagnosis, and no client
 * here reads those bodies (a failed run is a failure by status).
 */
export async function proxyToService(
  request: Request,
  hop: ServiceHop,
): Promise<NextResponse> {
  const upstream = await requestStream(serviceUrl(hop.path), {
    method: hop.method ?? "GET",
    headers: { ...serviceAuth(request), ...hop.headers },
    forward: hop.forward ?? DEFAULT_FORWARD,
    ...(hop.signal !== undefined ? { signal: hop.signal } : {}),
    ...(hop.body !== undefined ? { body: hop.body } : {}),
  });

  const headers: Record<string, string> = { ...upstream.headers };
  // Nothing behind this hop is cacheable — it serves live session state — so an
  // answer that does not say otherwise gets `no-store`.
  if (headers["cache-control"] === undefined) headers["cache-control"] = "no-store";

  const response = new NextResponse(upstream.body ?? upstream.errorText, {
    status: upstream.status,
    headers,
  });
  // `Set-Cookie` is appended ONE BY ONE: a multi-cookie answer put through a
  // plain object would be stringified into one malformed header, and the
  // session cookie is exactly the header that must survive this hop verbatim.
  for (const value of upstream.setCookies) response.headers.append("set-cookie", value);
  return response;
}
