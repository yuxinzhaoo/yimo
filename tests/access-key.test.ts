import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { keyClient } from "../apps/cloud/key-client";
import { handle } from "../apps/cloud/http";
import type { SupabaseClient } from "@supabase/supabase-js";

test("assistant keys enforce owner, expiry, scoped MCP access and revocation", async () => {
  const db = new PGlite();
  try {
    const a = "00000000-0000-4000-8000-000000000001",
      b = a.slice(0, -1) + "2";
    await db.exec(`create role anon; create role authenticated; create schema auth;
create table auth.users(id uuid primary key); insert into auth.users values ('${a}'),('${b}');
grant usage on schema auth to authenticated,anon;
create function auth.jwt() returns jsonb language sql as $$ select current_setting('request.jwt.claims')::jsonb $$;
create function auth.uid() returns uuid language sql as $$ select (auth.jwt()->>'sub')::uuid $$;`);
    for (const file of readdirSync("supabase/migrations")
      .filter((x) => x.endsWith(".sql"))
      .sort())
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    assert.doesNotMatch(
      readFileSync("supabase/migrations/008_access_keys.sql", "utf8"),
      /request[.]jwt|set_config/i,
    );
    for (const role of ["anon", "authenticated"]) {
      const helpers = await db.query<{ allowed: boolean }>(
        `select has_function_privilege($1, oid, 'EXECUTE') as allowed
        from pg_proc where pronamespace='public'::regnamespace
        and proname in ('submit_verified','verified_capture_fact','verified_import_memories','verified_migrate_memories')`,
        [role],
      );
      assert.equal(helpers.rows.length, 4);
      assert.ok(helpers.rows.every((r) => r.allowed === false));
    }
    const owner = (id: string) =>
      db.exec(
        `set role authenticated;set "request.jwt.claims"='{"sub":"${id}"}'`,
      );
    const anon = () => db.exec(`set role anon;set "request.jwt.claims"='{}'`);
    const q = async (sql: string, args: unknown[] = []) =>
      (await db.query<{ v: any }>(sql, args)).rows[0]?.v;
    await owner(a);
    await db.exec(
      "insert into memories(title,content,space) values ('private','hidden',null),('shared','example','work')",
    );
    const create = () => q("select create_assistant_key('Dot',30,false) v");
    const k = await create(),
      other = await create();
    await db.exec(`reset role;
    insert into drive_connections(user_id,sealed_connection) values ('${a}','fixture');
    insert into workspace_index(user_id,root_id) values ('${a}','root');`);
    const grantMemory = async () =>
      db.exec(`reset role;
      insert into folder_grants select user_id,client_id,'root','memory','write' from agent_connections;
      set role anon;`);
    await owner(a);
    assert.match(k.token, /^yimo_sk_[a-f0-9]{64}$/);
    await assert.rejects(q("select digest v from assistant_keys"));
    await owner(b);
    await db.exec(
      "insert into memories(title,content,space) values ('other','foreign','personal')",
    );
    assert.equal(await q("select count(client_id) v from assistant_keys"), 0);
    await db.exec(
      `set "request.jwt.claims"='{"sub":"${a}","client_id":"OAuth"}'`,
    );
    await assert.rejects(create());
    await anon();
    await assert.rejects(create());
    const rpc = async (secret: string, action: string, payload = {}) =>
      q("select assistant_key_call($1,$2,$3) v", [
        secret,
        action,
        JSON.stringify(payload),
      ]);
    assert.equal(await rpc(k.token + "x", "check"), null);
    assert.equal(await rpc(k.token, "read"), null);
    const identify = async (secret: string) =>
      q("select touch_connection(true,$1) v", [secret]);
    assert.equal(await identify(k.token + "x"), null);
    assert.equal(
      (await identify(k.token)).connection_code,
      k.client_id.slice(4, 12),
    );
    await owner(a);
    assert.equal(
      await q(
        "select count(*)::int v from agent_connections where identified_at is not null",
      ),
      1,
    );
    await db.query(
      "update agent_connections set nickname='Desk' where client_id=$1",
      [k.client_id],
    );
    await anon();
    assert.equal((await identify(k.token)).nickname, "Desk");
    await grantMemory();
    await assert.rejects(q("select * from folder_grants"));
    await db.exec(
      "reset role; update folder_grants set permission='read'; set role anon",
    );
    assert.equal((await rpc(k.token, "read")).length, 1);
    assert.equal(await rpc(k.token, "remove", {}), null);
    await db.exec(
      "reset role; update workspace_index set memory_locked=true; set role anon",
    );
    assert.equal(await rpc(k.token, "read"), null);
    await db.exec(
      "reset role; update workspace_index set memory_locked=false; delete from folder_grants; set role anon",
    );
    assert.equal(await rpc(k.token, "read"), null);
    await grantMemory();
    assert.equal((await rpc(k.token, "status")).import_allowed, false);
    await assert.rejects(
      rpc(k.token, "migration", { entries: [{ title: "A", content: "test" }] }),
    );
    assert.equal((await rpc(k.token, "read")).length, 1);
    const [manual] = await rpc(k.token, "read");
    assert.equal(manual.title, "shared");
    assert.equal(
      (await rpc(k.token, "remove", { id: manual.id, version: 1 })).status,
      "pending_approval",
    );
    assert.equal(
      (
        await rpc(k.token, "capture", {
          title: "method",
          content: "use short lists",
        })
      ).status,
      "pending_approval",
    );
    assert.equal((await rpc(k.token, "read")).length, 1);
    await owner(a);
    await q(
      "select decide_fact(id,'reject',null,original,expected) v from fact_reviews where deletion",
    );
    await q(
      "select decide_fact(id,'keep',null,original,expected) v from fact_reviews where title='method'",
    );
    await anon();
    const client = {
      rpc: async (name: string, p: any) => {
        if (name === "touch_connection")
          return {
            data: await q("select touch_connection($1,$2) v", [
              p.identify,
              p.secret,
            ]),
          };
        assert.equal(name, "assistant_key_call");
        return { data: await rpc(p.secret, p.action, p.payload) };
      },
    } as unknown as SupabaseClient;
    const access = keyClient(client, k.token);
    const response = await handle(
      new Request("https://yimo.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "recall", arguments: { query: "lists" } },
        }),
      }),
      client,
      access,
    );
    const [row] = JSON.parse((await response.json()).result.content[0].text);
    assert.equal(row.source, "Yimo");
    assert.equal(
      (await rpc(k.token, "remove", { id: row.id, version: 1 })).id,
      row.id,
    );
    assert.equal((await rpc(k.token, "read")).length, 2);
    await owner(a);
    assert.equal(
      await q(
        "select decide_fact(id,'delete',null,original,expected) v from fact_reviews where deletion",
      ),
      "deleted",
    );
    await anon();
    assert.equal((await rpc(k.token, "read")).length, 1);
    assert.equal(
      (
        await rpc(k.token, "capture", {
          title: "method",
          content: "use short lists",
        })
      ).status,
      "blocked",
    );
    await owner(a);
    assert.equal(await q("select has_credential($1) v", [other.token]), true);
    await db.query(
      "update agent_connections set allow_import=true where client_id=$1",
      [other.client_id],
    );
    await anon();
    assert.equal(
      (
        await rpc(other.token, "migration", {
          entries: [{ title: "daily", content: "early lunch" }],
        })
      ).queued,
      1,
    );
    assert.equal((await rpc(other.token, "read")).length, 1);
    await owner(a);
    assert.equal(await q("select count(*) v from fact_reviews"), 1);
    await db.query("delete from agent_connections where client_id=$1", [
      k.client_id,
    ]);
    await anon();
    assert.equal(await rpc(k.token, "read"), null);
    assert.equal(await rpc(other.token, "check"), true);
    await db.exec(
      "reset role;update assistant_keys set expires_at=now()-interval '1 day'",
    );
    await anon();
    assert.equal(await rpc(other.token, "check"), null);
  } finally {
    await db.close();
  }
});
