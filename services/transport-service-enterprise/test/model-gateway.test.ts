import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  signModelToken,
  startModelGateway,
  verifyModelToken,
} from "../src/model-gateway.js";

const SECRET = "gateway-test-secret-0123456789";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

test("model tokens verify, expire, and reject tampering", () => {
  const token = signModelToken({ sub: "u1", pid: "p1", wid: "main" }, SECRET, 60, 1000);
  const claims = verifyModelToken(token, SECRET, 1001);
  assert.equal(claims?.sub, "u1");
  assert.equal(claims?.pid, "p1");
  assert.equal(claims?.wid, "main");
  assert.equal(verifyModelToken(token, SECRET, 1061), null);
  assert.equal(verifyModelToken(token, "other-secret-0000", 1001), null);
  const [header, payload, signature] = token.split(".") as [string, string, string];
  const tampered = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  assert.equal(verifyModelToken(`${header}.${payload}.${tampered}`, SECRET, 1001), null);
  assert.equal(verifyModelToken("not.a.jwt", SECRET, 1001), null);
});

test("the gateway authenticates, injects the upstream key, and streams the response", async () => {
  let upstreamAuth: string | undefined;
  const upstream = createServer((req, res) => {
    if (req.url !== "/chat/completions") {
      res.writeHead(404);
      res.end("wrong path");
      return;
    }
    upstreamAuth = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, model: "m1" }));
  });
  const upstreamUrl = await listen(upstream);
  const gateway = await startModelGateway({
    secret: SECRET,
    resolveRoute: async (model) =>
      model === "m1" ? { baseURL: upstreamUrl, apiKey: "real-company-key" } : null,
  });
  try {
    const token = signModelToken({ sub: "u1", pid: "p1", wid: "main" }, SECRET);
    const response = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", messages: [] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, model: "m1" });
    assert.equal(upstreamAuth, "Bearer real-company-key");

    const unauth = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", messages: [] }),
    });
    assert.equal(unauth.status, 401);

    const unmapped = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "unknown", messages: [] }),
    });
    assert.equal(unmapped.status, 502);
  } finally {
    await gateway.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
