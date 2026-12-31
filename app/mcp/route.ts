import { fileRunner } from "../../apps/cloud/workspace";
import { withCors } from "../../apps/cloud/cors";
import { keyClient } from "../../apps/cloud/key-client";
import { createClient } from "@supabase/supabase-js";
import { local, url, key, site } from "../../apps/cloud/config";
import { handle } from "../../apps/cloud/http";
async function dispatch(req: Request) {
  if (local) return new Response(null, { status: 404 });
  const token = /^Bearer ([^ ]+)$/i.exec(
    req.headers.get("authorization") || "",
  )?.[1];
  const denied = () =>
    new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate":
          'Bearer resource_metadata="' +
          site +
          '/.well-known/oauth-protected-resource/mcp"',
      },
    });
  if (!token) return denied();
  if (!url || !key) return new Response(null, { status: 503 });
  if (token.startsWith("yimo_sk_")) {
    if (!/^yimo_sk_[0-9a-f]{64}$/.test(token)) return denied();
    const client = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const access = keyClient(client, token);
    if (!(await access.valid().catch(() => false))) return denied();
    if (req.method === "GET")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    return handle(req, client, access, fileRunner(access.identity));
  }
  const db = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data } = await db.auth.getClaims(token).catch(() => ({ data: null }));
  const claims = data?.claims;
  if (
    !claims?.sub ||
    !claims.client_id ||
    claims.iss !== url + "/auth/v1" ||
    claims.role !== "authenticated" ||
    claims.aud !== "authenticated"
  )
    return denied();
  // The stateless JSON endpoint does not provide a standalone SSE stream.
  if (req.method === "GET") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const { data: space, error } = await db.rpc("agent_space");
  if (error || !["personal", "work", "both"].includes(space))
    return Response.json(
      { error: "请在 Yimo 的「连接助手」中分配角色" },
      { status: 403 },
    );
  return handle(
    req,
    db,
    undefined,
    fileRunner(async () => ({
      uid: claims.sub,
      cid: String(claims.client_id),
    })),
  );
}

export const GET = withCors("mcp", dispatch);
export const POST = GET;
export const OPTIONS = GET;
