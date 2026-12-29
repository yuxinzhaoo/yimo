import test from "node:test";
import assert from "node:assert/strict";
import { POST, OPTIONS } from "../app/mcp/route";
import { OPTIONS as discovery } from "../app/.well-known/oauth-protected-resource/mcp/route";
import { withCors } from "../apps/cloud/cors";
import { site } from "../apps/cloud/config";

const request = (
  origin: string,
  method = "POST",
  headers = "authorization,content-type,mcp-protocol-version",
) =>
  new Request("https://yimo.dev/mcp", {
    method: "OPTIONS",
    headers: {
      origin,
      "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": headers,
    },
  });
test("trusted preflight is explicit and scoped to the endpoint", async () => {
  for (const origin of [new URL(site).origin, "app://today"]) {
    const res = await OPTIONS(request(origin));
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
    assert.match(res.headers.get("vary")!, /Origin/);
    assert.match(
      res.headers.get("access-control-allow-headers")!,
      /Authorization/,
    );
    assert.equal(res.headers.has("access-control-allow-credentials"), false);
  }
  assert.equal((await discovery(request("app://today", "GET"))).status, 204);
  assert.equal((await discovery(request("app://today"))).status, 403);
  assert.equal((await OPTIONS(request("app://today", "DELETE"))).status, 403);
  assert.equal(
    (await OPTIONS(request("app://today", "POST", "X-Unknown"))).status,
    403,
  );
});
test("CORS preserves bearer challenge and rejects opaque or spoofed origins", async () => {
  for (const origin of ["null", "app://today.example", "https://example.org"]) {
    for (const r of [
      await OPTIONS(request(origin)),
      await POST(
        new Request(site + "/mcp", { method: "POST", headers: { origin } }),
      ),
    ]) {
      assert.equal(r.status, 403);
      assert.equal(r.headers.has("access-control-allow-origin"), false);
    }
  }
  const plain = await POST(new Request(site + "/mcp", { method: "POST" }));
  assert.equal(plain.status, 401);
  assert.equal(plain.headers.has("access-control-allow-origin"), false);
  const req = new Request(site + "/mcp", {
    method: "POST",
    headers: { origin: "app://today" },
  });
  const res = await POST(req);
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate")!, /resource_metadata/);
  assert.match(
    res.headers.get("access-control-expose-headers")!,
    /WWW-Authenticate/,
  );
  const ok = await withCors("mcp", () => Response.json({ ok: true }))(req);
  assert.equal(ok.headers.get("access-control-allow-origin"), "app://today");
  assert.deepEqual(await ok.json(), { ok: true });
});
