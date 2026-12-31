import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import {
  Changed,
  Reconnect,
  seal,
  unseal,
  exchange,
  initializeDrive,
} from "../packages/storage/drive/client";
import { sections } from "../packages/memory-core/sections";

test("Drive tokens are bound to the owner and fail closed on tampering", () => {
  process.env.YIMO_DRIVE_KEY = "12".repeat(32);
  const value = seal("drive:a", { refresh: "synthetic" });
  assert.ok(!value.includes("synthetic"));
  assert.equal(unseal("drive:a", value).refresh, "synthetic");
  assert.throws(() => unseal("drive:b", value));
  assert.throws(() =>
    unseal("drive:a", (value[0] === "A" ? "B" : "A") + value.slice(1)),
  );
  delete process.env.YIMO_DRIVE_KEY;
  assert.throws(() => unseal("drive:a", value));
});

test("Drive bootstrap resumes after partial setup, leaves edits untouched, rejects moved files", async (t) => {
  const all: { id: string; name: string; parents: string[]; body: string }[] =
    [];
  let interrupt = true;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.includes("oauth2.googleapis.com"))
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    assert.equal(
      (init.headers as Record<string, string>).Authorization,
      "Bearer mock",
    );
    assert.ok(!url.includes("/root?"));
    if (!init.method) return Response.json({ files: all });
    assert.equal(init.method, "POST");
    if (interrupt && all.length === 2) {
      interrupt = false;
      return new Response(null, { status: 503 });
    }
    const body = String(init.body);
    const meta = JSON.parse(
      body.startsWith("--") ? body.split("\r\n")[3] : body,
    );
    const file = { ...meta, body, id: "file" + all.length };
    all.push(file);
    return Response.json(file);
  });
  await assert.rejects(exchange({}), Reconnect);
  await assert.rejects(initializeDrive("owner", "mock"));
  const ids = await initializeDrive("owner", "mock");
  assert.deepEqual(
    all.map((f) => f.name),
    ["Yimo", "README.md", "Memory", "README.md", "MEMORY.md"],
  );
  assert.deepEqual(all[4].parents, [ids.memory]);
  for (const section of sections)
    assert.ok(all[4].body.includes("## " + section));
  all[4].body = "Edited by owner";
  assert.deepEqual(await initializeDrive("owner", "mock"), ids);
  assert.equal(all.length, 5);
  assert.equal(all[4].body, "Edited by owner");
  all[4].parents = ["outside"];
  await assert.rejects(initializeDrive("owner", "mock"), Changed);
});

test("Drive connection is owner only; attempts serialize and disconnect clears credentials", async () => {
  const db = new PGlite();
  const a = "11111111-1111-4111-8111-111111111111",
    b = a.replace(/^1/, "2");
  try {
    await db.exec(`create role anon;create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${a}'),('${b}');
    grant usage on schema auth to authenticated;
    create function auth.uid() returns uuid language sql as $$ select current_setting('test.uid')::uuid $$;
    create function auth.jwt() returns jsonb language sql as $$ select current_setting('test.jwt')::jsonb $$;`);
    await db.exec(readFileSync("supabase/migrations/010_drive.sql", "utf8"));
    await db.exec(`set role authenticated; set test.uid='${a}';set test.jwt='{}';
      select begin_drive_connect('${a}');
      update drive_connections set sealed_connection='ciphertext', initializing_until=now()+interval '1 minute';`);
    const start = async () =>
      (await db.query<{ ok: boolean }>(`select begin_drive_connect('${b}') ok`))
        .rows[0].ok;
    assert.equal(await start(), false);
    await db.exec("update drive_connections set initializing_until=null");
    assert.equal(await start(), true);
    await db.exec(`set test.jwt='{"client_id":"agent"}'`);
    assert.equal(
      (await db.query("select * from drive_connections")).rows.length,
      0,
    );
    await assert.rejects(start());
    await db.exec(`set test.jwt='{}';set test.uid='${b}'`);
    assert.equal(
      (await db.query("delete from drive_connections")).affectedRows,
      0,
    );
    await db.exec(`set test.uid='${a}'`);
    assert.deepEqual(
      (
        await db.query(
          "delete from drive_connections returning sealed_connection",
        )
      ).rows,
      [{ sealed_connection: "ciphertext" }],
    );
  } finally {
    await db.close();
  }
});

test("Drive OAuth validates state, isolates assistant sessions and persists only a sealed refresh token", async (t) => {
  const { NextRequest } = await import("next/server");
  const origin = "http://localhost:3000";
  const base = "https://example.supabase.co";
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: base,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "fake",
    YIMO_DRIVE_ORIGIN: origin,
    YIMO_DRIVE_CLIENT_ID: "client",
    YIMO_DRIVE_CLIENT_SECRET: "fake",
    YIMO_DRIVE_KEY: "ab".repeat(32),
  });
  const { driveRequest, callback } = await import("../apps/cloud/drive");
  const uid = "11111111-1111-4111-8111-111111111111";
  const encode = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const jwt = (client_id?: string) =>
    [
      encode({ alg: "HS256", typ: "JWT" }),
      encode({
        iss: base + "/auth/v1",
        sub: uid,
        role: "authenticated",
        aud: "authenticated",
        exp: Math.floor(Date.now() / 1000) + 300,
        client_id,
      }),
      "YWJj",
    ].join(".");
  let sealed = "",
    attempt = "",
    calls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | Request, init: RequestInit) => {
      const u = new URL(String(input));
      const payload = String(init?.body);
      if (u.pathname === "/auth/v1/user") return Response.json({ id: uid });
      if (u.pathname.endsWith("begin_drive_connect")) {
        attempt = JSON.parse(payload).nonce;
        return Response.json(true);
      }
      if (u.pathname.endsWith("/drive_connections")) {
        if (u.searchParams.get("attempt") !== "eq." + attempt)
          return Response.json(
            { code: "PGRST116", message: "no rows" },
            { status: 406 },
          );
        const next = JSON.parse(payload);
        attempt = next.attempt;
        if (next.sealed_connection) sealed = next.sealed_connection;
        return Response.json({ user_id: uid });
      }
      if (u.hostname === "oauth2.googleapis.com") {
        calls++;
        return Response.json({
          access_token: "fake",
          refresh_token: "refresh-value",
          scope: "https://www.googleapis.com/auth/drive.file",
        });
      }
      if (u.pathname.endsWith("/root")) return Response.json({ id: "home" });
      if (init?.method === "POST") {
        const meta = JSON.parse(
          payload.startsWith("--") ? payload.split("\r\n")[3] : payload,
        );
        return Response.json({ ...meta, id: meta.appProperties.yimoRole });
      }
      return Response.json({ files: [] });
    },
  );
  const start = (agent?: string) =>
    driveRequest(
      new NextRequest(origin + "/api/drive", {
        method: "POST",
        headers: { origin, authorization: "Bearer " + jwt(agent) },
        body: JSON.stringify({ action: "connect" }),
      }),
    );
  assert.equal((await (await start("agent")).json()).status, "login");
  const response = await start();
  const data = await response.json();
  assert.equal(data.status, "redirect");
  const state = new URL(data.url).searchParams.get("state");
  const cookie = response.headers.get("set-cookie")!.split(";")[0];
  const finish = (value: string) =>
    callback(
      new NextRequest(
        origin + "/api/drive/callback?code=sample&state=" + value,
        { headers: { cookie } },
      ),
    );
  const mismatch = await finish("invalid");
  assert.match(mismatch.headers.get("location")!, /superseded/);
  assert.equal(mismatch.headers.has("set-cookie"), false);
  assert.match(
    (
      await callback(new NextRequest(origin + "/api/drive/callback"))
    ).headers.get("location")!,
    /missing/,
  );
  assert.equal(calls, 0);
  assert.match((await finish(state!)).headers.get("location")!, /connected/);
  assert.equal(unseal("drive:" + uid, sealed).refresh, "refresh-value");
  assert.match((await finish(state!)).headers.get("location")!, /connected/);
  assert.equal(calls, 1);
});
