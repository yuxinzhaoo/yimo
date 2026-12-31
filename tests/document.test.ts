import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { snapshot } from "../packages/storage/drive/migration";
import {
  parseDocument,
  externalEdits,
  recallDocument,
} from "../packages/storage/drive/document";
import { GET } from "../app/api/drive/cron/route";
import { handle } from "../apps/cloud/http";
import { createClient } from "@supabase/supabase-js";

const rows = ["关于你", "你的偏好", "你的习惯", "正在做的事", "重要经历"]
  .map((category, i) => ({
    id: randomUUID(),
    space: "personal" as const,
    version: 1,
    title: "测试" + i,
    content: "正文" + i + " <>& * [markdown]\n第二行",
    type: "profile" as const,
    category,
    source: "Yimo",
    updated_at: new Date().toISOString(),
  }))
  .sort((a, b) => a.id.localeCompare(b.id));
const base = snapshot(rows).content!;
test("Drive Markdown roundtrip, hidden ids and protected changes", () => {
  assert.deepEqual(parseDocument(base, rows), rows);
  assert.deepEqual(recallDocument(base, [...rows].reverse()), rows);
  const edit = base.replace("正文0", "新正文");
  assert.equal(externalEdits(base, edit, rows)?.length, 1);
  assert.throws(() => recallDocument(edit, rows));
  assert.equal(
    externalEdits(
      base,
      edit,
      rows.map((r) => ({ ...r, version: 2, content: "other" })),
    ),
    null,
  );
  for (const remote of [
    base.replace("正文0", "银行卡号"),
    base.replace("正文0", "财务"),
    base.replace(rows[0].id, rows[1].id),
    base + "\nextra",
    base.replace("<!-- yimo:id=", ""),
  ]) {
    assert.equal(externalEdits(base, remote, rows), null);
  }
});
test("cron rejects missing or incorrect credentials", async () => {
  for (const token of ["", "Bearer invalid"]) {
    assert.equal(
      (
        await GET(
          new Request("http://localhost", {
            headers: { authorization: token },
          }),
        )
      ).status,
      401,
    );
  }
});
test("get_context and recall require Drive and never return stale cached text", async () => {
  const db = createClient("http://localhost:54321", "mock", {
    global: {
      fetch: async (url) =>
        Response.json(String(url).includes("touch_connection") ? true : rows),
    },
  });
  let text = base;
  const runner = Object.assign(async () => null, {
    document: async () => ({ content: text }),
  });
  async function call(name: string) {
    const response = await handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: name === "recall" ? { query: "正文0" } : {},
          },
        }),
      }),
      db,
      undefined,
      runner,
    );
    return (await response.json()).result;
  }
  for (const name of ["get_context", "recall"]) {
    text = base;
    const ok = await call(name);
    assert.ok(!ok.isError);
    assert.match(ok.content[0].text, /正文/);
    text = base.replace("正文0", "不匹配");
    assert.ok((await call(name)).isError);
  }
});
test("service cache checks lease and row versions, excludes private data and rolls back partial changes", async () => {
  const db = new PGlite();
  const uid = randomUUID(),
    lease = randomUUID();
  try {
    await db.exec(`create role authenticated;create role anon;create role service_role;create schema auth;
 create table auth.users(id uuid primary key);insert into auth.users values('${uid}');
 create function auth.uid() returns uuid language sql as $$select null::uuid$$;
 create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;`);
    for (const file of readdirSync("supabase/migrations")
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    await db.exec(`insert into memories(user_id,title,content,space) values ('${uid}','标题','原文','personal'),('${uid}','私有','不共享',null);
 insert into workspace_index(user_id,root_id,lease,until_at) values('${uid}','root','${lease}',now()+interval '2 minutes');`);
    const read = async (
      edits: unknown[] = [],
      generation = 0,
      ticket = lease,
    ) =>
      (
        await db.query<{ v: any }>("select drive_cache($1,$2,$3,$4) v", [
          uid,
          ticket,
          generation,
          JSON.stringify(edits),
        ])
      ).rows[0].v;
    for (const role of ["anon", "authenticated"]) {
      await db.exec("set role " + role);
      await assert.rejects(read());
      await db.exec("reset role");
    }
    await db.exec("set role service_role");
    await assert.rejects(read([], 0, randomUUID()));
    const start = await read();
    assert.equal(start.rows.length, 1);
    const update = { ...start.rows[0], content: "新内容" };
    await assert.rejects(read([update, update]));
    assert.equal((await read()).rows[0].content, "原文");
    await assert.rejects(read([{ ...update, content: "密码" }]));
    const next = await read([update]);
    assert.equal(next.generation, 1);
    assert.equal(next.rows[0].version, 2);
    assert.equal(next.rows[0].content, "新内容");
    await assert.rejects(read());
  } finally {
    await db.close();
  }
});

test("cache hit verifies Drive metadata, changed file fetches its actual bytes", async (t) => {
  const { driveFiles } = await import("../packages/storage/drive/files");
  let version = "1",
    changes = 0,
    downloads = 0;
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.host === "oauth2.googleapis.com")
      return Response.json({ access_token: "test" });
    const id = url.pathname.split("/").at(-1);
    if (id === "root" || id === "folder")
      return Response.json({
        name: id === "root" ? "Yimo" : "Memory",
        mimeType: "application/vnd.google-apps.folder",
        parents: ["root"],
      });
    if (url.searchParams.has("alt")) {
      downloads++;
      if (changes > 0) {
        changes--;
        version = String(Number(version) + 1);
        return new Response("unstable");
      }
      return new Response("updated");
    }
    return Response.json({
      version,
      name: "MEMORY.md",
      mimeType: "text/markdown",
      parents: ["folder"],
      ownedByMe: true,
      shared: false,
      lastModifyingUser: { me: true },
    });
  });
  const api = driveFiles("mock", "root", async () => {});
  const file = {
    name: "MEMORY.md",
    folder: "memory",
    drive: "doc",
    id: "memory",
  };
  const cached = { version, content: "old" };
  assert.deepEqual(await api.read("folder", file, cached), cached);
  assert.equal(downloads, 0);
  version = "2";
  assert.deepEqual(await api.read("folder", file, cached), {
    content: "updated",
    version: "2",
    ownerEdit: true,
  });
  assert.equal(downloads, 1);
  changes = 1;
  const stable = await api.read("folder", file);
  assert.equal(stable.content, "updated");
  assert.equal(stable.version, "3");
  changes = 2;
  await assert.rejects(api.read("folder", file));
  assert.equal(downloads, 5);
});
