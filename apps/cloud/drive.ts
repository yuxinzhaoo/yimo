import { createClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { url, key, local, site } from "./config";
import {
  Changed,
  Reconnect,
  exchange,
  scope,
  seal,
  unseal,
  initializeDrive,
} from "../../packages/storage/drive/client";

const cookie = "yimo_drive_flow";
const path = "/api/drive/callback";
const origin = process.env.YIMO_DRIVE_ORIGIN || site;
const redirect = origin + path;
const options = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: origin.startsWith("https:"),
  path,
};
const json = (status: string, extra = {}) =>
  NextResponse.json(
    { status, ...extra },
    { headers: { "Cache-Control": "no-store" } },
  );
const enabled = () =>
  !local &&
  url &&
  key &&
  process.env.YIMO_DRIVE_CLIENT_ID &&
  process.env.YIMO_DRIVE_CLIENT_SECRET &&
  /^[a-f0-9]{64}$/i.test(process.env.YIMO_DRIVE_KEY ?? "") &&
  (origin.startsWith("https://") || origin === "http://localhost:3000");

export async function owner(token: string) {
  if (!token || !url || !key) throw Error();
  const db = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const claims = (await db.auth.getClaims(token)).data?.claims;
  if (
    !claims?.sub ||
    claims.client_id ||
    claims.role !== "authenticated" ||
    claims.iss !== url + "/auth/v1" ||
    claims.aud !== "authenticated"
  )
    throw Error();
  return { db, uid: claims.sub };
}

export async function driveRequest(req: NextRequest) {
  if (local) return new Response(null, { status: 404 });
  if (req.headers.get("origin") !== origin) return json("origin");
  const token =
    /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  const session = await owner(token).catch(() => null);
  if (!session) return json("login");
  const { db, uid } = session;
  try {
    const { action } = await req.json();
    if (action === "disconnect") {
      const { error } = await db
        .from("drive_connections")
        .delete()
        .eq("user_id", uid);
      return json(error ? "failed" : "disconnected");
    }
    if (!enabled()) return json("disabled");
    if (action === "connect") {
      const attempt = randomUUID();
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const flow = seal("drive-flow", {
        uid,
        attempt,
        state,
        verifier,
        token,
        expires: Date.now() + 600000,
      });
      if (flow.length > 3800) return json("login");
      const { data, error } = await db.rpc("begin_drive_connect", {
        nonce: attempt,
      });
      if (error) return json("database");
      if (!data) return json("busy");
      const params = new URLSearchParams({
        client_id: process.env.YIMO_DRIVE_CLIENT_ID!,
        redirect_uri: redirect,
        response_type: "code",
        access_type: "offline",
        prompt: "consent select_account",
        scope,
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      });
      const response = json("redirect", {
        url: "https://accounts.google.com/o/oauth2/v2/auth?" + params,
      });
      response.cookies.set(cookie, flow, { ...options, maxAge: 600 });
      return response;
    }
    if (action !== "status") return json("failed");
    const { data, error } = await db
      .from("drive_connections")
      .select("sealed_connection")
      .eq("user_id", uid)
      .maybeSingle();
    if (error) return json("database");
    if (!data?.sealed_connection) return json("disconnected");
    const saved = unseal("drive:" + uid, data.sealed_connection);
    await exchange({
      grant_type: "refresh_token",
      refresh_token: saved.refresh,
    });
    return json("connected", { root: saved.ids.root });
  } catch (e) {
    return json(e instanceof Reconnect ? "reconnect" : "failed");
  }
}

// Repeated navigation to one callback must not spend the same Google code twice.
// Only share the outcome for identical state, code and encrypted browser cookie.
const callbacks = new Map<string, Promise<string>>();
export async function callback(req: NextRequest) {
  if (!enabled()) return new Response(null, { status: 404 });
  const raw = req.cookies.get(cookie)?.value;
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  if (!raw || !state || !code) return processCallback(req);
  const id = createHash("sha256")
    .update(JSON.stringify([raw, state, code]))
    .digest("hex");
  const existing = callbacks.get(id);
  if (existing) {
    const res = NextResponse.redirect(await existing, 303);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  const result = processCallback(req);
  if (callbacks.size < 256) {
    callbacks.set(
      id,
      result.then(
        (r) => r.headers.get("location")!,
        () => origin + "/?drive=failed",
      ),
    );
    setTimeout(() => callbacks.delete(id), 120000).unref();
  }
  return result;
}
async function processCallback(req: NextRequest) {
  if (!enabled()) return new Response(null, { status: 404 });
  function finish(result: string, clear = true) {
    if (result !== "connected") console.warn("Drive callback:", result);
    const response = NextResponse.redirect(origin + "/?drive=" + result, 303);
    response.headers.set("Cache-Control", "no-store");
    if (clear) response.cookies.set(cookie, "", { ...options, maxAge: 0 });
    return response;
  }
  function dbFailure(
    stage: "claim" | "save",
    error: { code: string },
    status: number,
  ) {
    console.warn(
      "Drive database stage:",
      stage,
      status,
      /^[A-Z0-9]{5,10}$/.test(error.code) ? error.code : "unknown",
    );
    if (error.code === "PGRST116") return finish("superseded");
    if (status === 401) return finish("login");
    return finish(stage);
  }
  let stage = "failed";
  let release: (() => Promise<void>) | undefined;
  try {
    const raw = req.cookies.get(cookie)?.value;
    if (!raw) return finish("missing", false);
    let flow;
    try {
      flow = unseal("drive-flow", raw);
    } catch {
      return finish("missing", false);
    }
    const q = req.nextUrl.searchParams;
    if (flow.state !== q.get("state")) return finish("superseded", false);
    if (flow.expires < Date.now()) return finish("expired");
    if (!q.get("code")) return finish("cancelled");
    const session = await owner(flow.token).catch(() => null);
    if (!session) return finish("login");
    const { db, uid } = session;
    if (uid !== flow.uid) return finish("login");
    const ticket = randomUUID();
    const claim = await db
      .from("drive_connections")
      .update({
        attempt: ticket,
        initializing_until: new Date(Date.now() + 120000).toISOString(),
      })
      .eq("user_id", uid)
      .eq("attempt", flow.attempt)
      .select("user_id")
      .single();
    if (claim.error) return dbFailure("claim", claim.error, claim.status);
    release = async () => {
      await db
        .from("drive_connections")
        .update({ attempt: null, initializing_until: null })
        .eq("user_id", uid)
        .eq("attempt", ticket);
    };
    stage = "exchange";
    const auth = await exchange({
      grant_type: "authorization_code",
      code: q.get("code")!,
      redirect_uri: redirect,
      code_verifier: flow.verifier,
    });
    if (!auth.refresh_token || auth.scope !== scope) return finish("reconnect");
    stage = "initialize";
    const ids = await initializeDrive(uid, auth.access_token);
    stage = "save";
    const saved = await db
      .from("drive_connections")
      .update({
        sealed_connection: seal("drive:" + uid, {
          refresh: auth.refresh_token,
          ids,
        }),
        attempt: null,
        initializing_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", uid)
      .eq("attempt", ticket)
      .select("user_id")
      .single();
    if (!saved.error) release = undefined;
    return saved.error
      ? dbFailure("save", saved.error, saved.status)
      : finish("connected");
  } catch (e) {
    return finish(
      e instanceof Changed
        ? "changed"
        : e instanceof Reconnect
          ? "reconnect"
          : stage,
    );
  } finally {
    await release?.().catch(() => {});
  }
}
