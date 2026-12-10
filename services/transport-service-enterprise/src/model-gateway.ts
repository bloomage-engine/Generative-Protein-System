/**
 * The hosted model gateway: a loopback OpenAI-compatible relay.
 *
 * A user's dsh child is configured with `baseURL = <gateway>/v1` and a
 * short-lived per-environment token. The child never sees the company provider
 * credential. For each request the gateway:
 *
 *   1. verifies the token (HS256, `aud: "model"`, bound to user/project/worktree);
 *   2. maps the request's `model` to a provider and resolves the UPSTREAM
 *      baseURL + credential through the runtime's own `modelRoute` seam;
 *   3. streams the request/response straight through (SSE included).
 *
 * The gateway binds 127.0.0.1 only: it is reachable by sandboxed children and
 * the service, never by a browser. Point accounting (quota) hangs off the same
 * seam later; the token already carries the user.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

export interface ModelRoute {
  baseURL: string;
  apiKey?: string;
  /** The provider route the upstream belongs to (used for pricing). */
  provider?: string;
}

/** Token buckets normalized from either the dsh or OpenAI usage shapes. */
export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The quota engine behind the gateway (points/ledger). */
export interface ModelUsageMeter {
  /** Remaining pool points for the user today (0 = exhausted). */
  remaining(userId: string): Promise<number>;
  /** Remaining points for the whole company today. */
  companyRemaining(): Promise<number>;
  /** Charge one model call; returns the points charged. */
  charge(input: {
    userId: string;
    provider: string;
    model: string;
    usage: NormalizedUsage;
  }): Promise<number>;
}

export interface ModelGatewayOptions {
  secret: string;
  /** Resolve the upstream for a model id ("" when the request names none). */
  resolveRoute: (model: string) => Promise<ModelRoute | null>;
  /** Optional quota engine; absent = forward without admission/charging. */
  meter?: ModelUsageMeter;
  log?: (message: string) => void;
}

export interface ModelGateway {
  url: string;
  close(): Promise<void>;
}

export interface ModelTokenClaims {
  sub: string;
  pid: string;
  wid: string;
  exp: number;
}

const TOKEN_TTL_SECONDS = 24 * 60 * 60;

/** A model token is NOT a login token: it is bound to one environment. */
export function signModelToken(
  input: { sub: string; pid: string; wid: string },
  secret: string,
  ttlSeconds = TOKEN_TTL_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = {
    ...input,
    aud: "model",
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const body = `${header}.${base64url(JSON.stringify(claims))}`;
  return `${body}.${sign(body, secret)}`;
}

export function verifyModelToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ModelTokenClaims | null {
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
  const expected = Buffer.from(sign(`${header}.${payload}`, secret), "base64url");
  const given = Buffer.from(provided, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== "object") return null;
  const c = claims as Record<string, unknown>;
  if (c["aud"] !== "model") return null;
  if (
    typeof c["sub"] !== "string" ||
    typeof c["pid"] !== "string" ||
    typeof c["wid"] !== "string" ||
    typeof c["exp"] !== "number"
  ) {
    return null;
  }
  if (c["exp"] <= nowSeconds) return null;
  return { sub: c["sub"], pid: c["pid"], wid: c["wid"], exp: c["exp"] };
}

export async function startModelGateway(options: ModelGatewayOptions): Promise<ModelGateway> {
  const log = options.log ?? ((message: string) => console.warn(message));
  const server = createServer((req, res) => {
    void handle(req, res, options, log).catch((err: unknown) => {
      log(`[model-gateway] request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model gateway: internal error" } }));
      } else {
        res.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: ModelGatewayOptions,
  log: (message: string) => void,
): Promise<void> {
  const authorization = req.headers.authorization;
  const token =
    typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length).trim()
      : "";
  const claims = token ? verifyModelToken(token, options.secret) : null;
  if (!claims) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "model gateway: unauthorized" } }));
    return;
  }

  const body = await readBody(req);
  const model = modelOf(body);

  // Admission: the pool (per-user grant and company cap) is checked BEFORE the
  // call. The charge happens after the response's usage is seen.
  if (options.meter) {
    let remaining = 0;
    let company = 0;
    try {
      [remaining, company] = await Promise.all([
        options.meter.remaining(claims.sub),
        options.meter.companyRemaining(),
      ]);
    } catch (err) {
      log(`[model-gateway] quota check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (remaining <= 0) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "今日模型积分已用完，请等待明天重置或联系管理员。" },
        }),
      );
      return;
    }
    if (company <= 0) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "公司今日模型额度已用完。" } }));
      return;
    }
  }

  let route: ModelRoute | null = null;
  try {
    route = await options.resolveRoute(model);
  } catch (err) {
    log(`[model-gateway] route resolution failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!route) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message:
            "model gateway: no upstream configured for this model (Settings → Model on the server)",
        },
      }),
    );
    return;
  }

  const target = upstreamUrl(route.baseURL, req.url ?? "/");
  const headers = forwardedHeaders(req.headers, route.apiKey, body.length);
  const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
  const upstream = transport(target, { method: req.method, headers }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    if (!options.meter) {
      upstreamRes.pipe(res);
      return;
    }
    // Stream promptly, but keep a bounded tail so the usage (usually in the
    // final SSE chunk or the JSON body) can be charged after the response.
    let tail = "";
    upstreamRes.setEncoding("utf8");
    upstreamRes.pipe(res, { end: false });
    upstreamRes.on("data", (chunk: string) => {
      tail += chunk;
      if (tail.length > 512 * 1024) tail = tail.slice(-512 * 1024);
    });
    upstreamRes.on("end", () => {
      res.end();
      const usage = extractUsage(tail);
      if (!usage) return;
      void options
        .meter!.charge({
          userId: claims.sub,
          provider: route?.provider ?? "",
          model,
          usage,
        })
        .catch((err: unknown) =>
          log(
            `[model-gateway] usage charge failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    });
  });
  upstream.on("error", (err) => {
    log(`[model-gateway] upstream failed: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `model gateway: upstream failed: ${err.message}` } }));
    } else {
      res.end();
    }
  });
  upstream.end(body);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function modelOf(body: Buffer): string {
  if (body.length === 0) return "";
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
}

/**
 * The child's client appends `/chat/completions` to the gateway base. Strip its
 * `/v1` prefix and append the path to the upstream base; a base that already
 * ends in `/v1` therefore does not double it.
 */
function upstreamUrl(baseURL: string, requestPath: string): URL {
  const base = baseURL.replace(/\/+$/, "");
  const suffix = requestPath.startsWith("/v1") ? requestPath.slice(3) : requestPath;
  return new URL(`${base}${suffix.startsWith("/") ? suffix : `/${suffix}`}`);
}

function forwardedHeaders(
  incoming: IncomingHttpHeaders,
  apiKey: string | undefined,
  length: number,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "accept", "user-agent"] as const) {
    const value = incoming[name];
    if (typeof value === "string") headers[name] = value;
  }
  headers["content-length"] = String(length);
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function sign(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

/** The last usage seen in a JSON body or an SSE stream, normalized. */
function extractUsage(body: string): NormalizedUsage | null {
  const fromValue = (value: unknown): NormalizedUsage | null => {
    if (!value || typeof value !== "object") return null;
    const root = value as Record<string, unknown>;
    const usage =
      root["usage"] && typeof root["usage"] === "object"
        ? (root["usage"] as Record<string, unknown>)
        : root;
    const num = (raw: unknown): number =>
      typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
    const details =
      usage["prompt_tokens_details"] && typeof usage["prompt_tokens_details"] === "object"
        ? (usage["prompt_tokens_details"] as Record<string, unknown>)
        : {};
    const inputTokens = num(usage["inputTokens"]) || num(usage["prompt_tokens"]);
    const outputTokens = num(usage["outputTokens"]) || num(usage["completion_tokens"]);
    const cacheReadTokens = num(usage["cacheReadTokens"]) || num(details["cached_tokens"]);
    const cacheWriteTokens = num(usage["cacheWriteTokens"]);
    if (inputTokens === 0 && outputTokens === 0) return null;
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  };

  try {
    const parsed = JSON.parse(body) as unknown;
    const usage = fromValue(parsed);
    if (usage) return usage;
  } catch {
    /* not a JSON body: fall through to SSE */
  }
  let found: NormalizedUsage | null = null;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice("data:".length).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const usage = fromValue(JSON.parse(payload) as unknown);
      if (usage) found = usage;
    } catch {
      /* a partial/non-JSON data line */
    }
  }
  return found;
}

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
