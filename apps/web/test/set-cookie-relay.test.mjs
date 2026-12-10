/**
 * The `/api` relay must forward `Set-Cookie` VERBATIM (docs/adr/0021).
 *
 * Node hands `set-cookie` over as an ARRAY even when there is a single cookie
 * (it is the one header that cannot be comma joined). The relay used to keep
 * only string-valued headers, so the session cookie was dropped here and every
 * hosted login bounced straight back to /login. This pins the list, including
 * the multi-cookie case that a plain object would stringify into one malformed
 * header.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { requestStream } from "../lib/stream-proxy.ts";

async function withUpstream(cookies, fn) {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    if (cookies.length > 0) response.setHeader("set-cookie", cookies);
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

test("a single Set-Cookie reaches the caller as a list", async () => {
  const cookie = "gps_token=abc.def.ghi; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200";
  await withUpstream([cookie], async (base) => {
    const upstream = await requestStream(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      forward: ["content-type", "cache-control", "set-cookie"],
    });
    assert.equal(upstream.status, 200);
    assert.deepEqual(upstream.setCookies, [cookie]);
    // The array form must not leak into the plain header map (a stringified
    // array is not a valid Set-Cookie).
    assert.equal(upstream.headers["set-cookie"], undefined);
    assert.equal(upstream.headers["content-type"], "application/json");
    assert.equal(upstream.headers["cache-control"], "no-store");
    await upstream.body?.cancel();
  });
});

test("multiple Set-Cookie headers are all preserved, in order", async () => {
  const cookies = ["a=1; Path=/; HttpOnly", "b=2; Path=/; SameSite=Lax"];
  await withUpstream(cookies, async (base) => {
    const upstream = await requestStream(`${base}/api/auth/login`, {
      forward: ["set-cookie"],
    });
    assert.deepEqual(upstream.setCookies, cookies);
    await upstream.body?.cancel();
  });
});

test("Set-Cookie is only relayed when the hop asks for it", async () => {
  await withUpstream(["a=1; Path=/"], async (base) => {
    const upstream = await requestStream(`${base}/api/workspace/entries`, {
      forward: ["content-type"],
    });
    assert.deepEqual(upstream.setCookies, []);
    await upstream.body?.cancel();
  });
});
