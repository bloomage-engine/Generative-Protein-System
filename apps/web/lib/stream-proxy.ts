/**
 * The pass-through used by every STREAMING `/api` proxy.
 *
 * `fetch()` cannot serve these hops: its undici body deadline is 300 s of
 * silence (`UND_ERR_BODY_TIMEOUT`), and a stream that is idle BY DESIGN — the
 * standing watch only pushes when a remote run settles — therefore died at the
 * 5-minute mark with "failed to pipe response" and a 500 for the browser. A
 * relay must impose NO idle deadline: both peers decide when a stream is over.
 *
 * `node:http`/`node:https` have no idle timeout by default, so the upstream
 * request is issued there and its body is handed over as a web `ReadableStream`
 * — the shape `NextResponse` accepts. Cancelling that stream (a browser tab
 * that goes away, a `useTransport` re-render that abandons the watch) destroys
 * the upstream socket, so nothing is left streaming to nobody.
 *
 * `agent: false` is deliberate: Node ≥ 19's GLOBAL agent keeps connections
 * alive, so a hop that idles past the service's `keepAliveTimeout` (Fastify's
 * default is 72 s) can pick a socket the service is closing at that instant and
 * fail the whole request with `Error: aborted` / `code: ECONNRESET` — a send
 * that never reaches the adapter leaves no Run and no log, just a dead click.
 * A fresh loopback connection costs milliseconds and removes the race.
 */
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** One upstream answer to a streaming request. */
export interface StreamUpstream {
  /** The upstream status, forwarded verbatim. */
  status: number;
  /** The named response headers the upstream actually sent (string-valued). */
  headers: Record<string, string>;
  /**
   * `Set-Cookie` values, kept as a LIST. Node represents this header as an
   * array even when it appears once (it is the one header that cannot be comma
   * joined — cookie values may contain commas), so a string-only forward
   * silently drops the session cookie and every login loops back to /login.
   * The caller must append them one by one.
   */
  setCookies: string[];
  /** The live body of a 2xx answer. `null` for any other status (see `errorText`). */
  body: ReadableStream<Uint8Array> | null;
  /** The buffered body of a non-2xx answer (always small: an error payload). */
  errorText: string;
}

export interface StreamUpstreamOptions {
  method?: string;
  headers?: Record<string, string>;
  /**
   * The request body to send. Text for the small JSON hops; `Uint8Array` or a
   * web `ReadableStream` for a raw binary upload, relayed verbatim (the bytes
   * the browser sent become the exact bytes the service receives). A STREAM is
   * piped through without buffering — its length must already be in `headers`
   * (the client's own `content-length`), so the service's cap can answer 413
   * before the whole upload is held anywhere.
   */
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
  /** Response headers to forward, by name (only those the upstream sent). */
  forward?: readonly string[];
  /**
   * The inbound client's liveness (the route handler's `request.signal`).
   * Aborting it destroys the upstream request/answer at once. A browser that
   * abandons a fetch (Chrome pools its socket instead of resetting it) gives
   * NO socket-level signal — this is the only cancellation the relay can see,
   * and without it EVERY abandoned watch leaks one upstream connection.
   */
  signal?: AbortSignal;
}

/** A client that went away before the relay ever produced its answer. */
const CANCELED: StreamUpstream = {
  status: 499,
  headers: {},
  setCookies: [],
  body: null,
  errorText: "",
};

/** Issue `target` and resolve with its answer, streaming a 2xx body. */
export async function requestStream(
  target: string,
  options: StreamUpstreamOptions = {},
): Promise<StreamUpstream> {
  const url = new URL(target);
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { ...options.headers };
  // Only a buffered body has a length we can compute; a streamed upload keeps
  // the caller's `content-length` header (when the client sent one).
  if (typeof options.body === "string") {
    headers["content-length"] = String(Buffer.byteLength(options.body));
  } else if (options.body instanceof Uint8Array) {
    headers["content-length"] = String(options.body.byteLength);
  }

  return await new Promise<StreamUpstream>((resolve, reject) => {
    const { signal } = options;

    // The client is already gone — do not even open the upstream.
    if (signal?.aborted) {
      resolve(CANCELED);
      return;
    }

    let req: ClientRequest | null = null;
    let answer: IncomingMessage | null = null;
    /** The piped request body, when the caller passed a stream. */
    let source: Readable | null = null;
    const onAbort = (): void => {
      source?.destroy();
      req?.destroy();
      answer?.destroy();
    };
    const releaseAbort = (): void => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const onResponse = (res: IncomingMessage): void => {
      answer = res;
      const status = res.statusCode ?? 502;
      const forwarded: Record<string, string> = {};
      const setCookies: string[] = [];
      for (const name of options.forward ?? []) {
        const value = res.headers[name.toLowerCase()];
        if (typeof value === "string") {
          forwarded[name] = value;
        } else if (Array.isArray(value)) {
          // `set-cookie` is the only header Node hands over as an array (it is
          // not comma-joinable); keep every cookie for the caller to re-emit.
          if (name.toLowerCase() === "set-cookie") setCookies.push(...value);
          else forwarded[name] = value.join(", ");
        }
      }
      if (status >= 200 && status < 300) {
        if (signal?.aborted) {
          // Aborted between the response and this handler — release everything.
          releaseAbort();
          res.destroy();
          resolve(CANCELED);
          return;
        }
        // The abort listener stays armed: if the client vanishes mid-stream it
        // destroys the upstream body directly (not relying on the host
        // cancelling the response pipe — pooled-socket clients never
        // reset, so that is the relay's own duty).
        resolve({
          status,
          headers: forwarded,
          setCookies,
          body: Readable.toWeb(res) as ReadableStream<Uint8Array>,
          errorText: "",
        });
        return;
      }
      // An error answer is small and is re-shaped by the caller. The service
      // may answer before taking the whole upload (a 413 cap, a bad body):
      // stop copying the browser's stream instead of draining a huge file.
      source?.destroy();
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        releaseAbort();
        // The upload was cut short: close this request/socket too (the
        // response is complete, so nothing else is reading it).
        req?.destroy();
        resolve({
          status,
          headers: forwarded,
          setCookies,
          body: null,
          errorText: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.on("error", (err) => {
        releaseAbort();
        reject(err);
      });
    };

    req =
      url.protocol === "https:"
        ? httpsRequest(url, { method, headers, agent: false }, onResponse)
        : httpRequest(url, { method, headers, agent: false }, onResponse);
    req.on("error", (err) => {
      releaseAbort();
      reject(err);
    });
    req.on("close", () => {
      // Aborted before any response landed: the socket was destroyed by
      // `onAbort`, which is a CANCELLATION, not a failure — and without this
      // check the relay's promise would dangle forever on a dead request.
      if (signal?.aborted) {
        releaseAbort();
        resolve(CANCELED);
      }
    });
    if (options.body === undefined) {
      req.end();
    } else if (typeof options.body === "string" || options.body instanceof Uint8Array) {
      req.end(options.body);
    } else {
      source = Readable.fromWeb(options.body as Parameters<typeof Readable.fromWeb>[0]);
      source.on("error", (err) => {
        req?.destroy();
        reject(err);
      });
      source.pipe(req);
    }
  });
}
