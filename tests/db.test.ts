import { PGlite } from "@electric-sql/pglite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("two owners: reads, writes, deletion and versioning", async () => {
  const db = new PGlite();
  const a = "00000000-0000-4000-8000-000000000001",
    b = a.slice(0, -1) + "2";
  await db.exec(`create role anon; create role authenticated; create schema auth;
 create table auth.users(id uuid primary key); insert into auth.users values ('${a}'),('${b}');
 grant usage on schema auth to authenticated;
 create function auth.uid() returns uuid language sql as $$ select current_setting('test.uid')::uuid $$;
 create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;`);
  await db.exec(readFileSync("supabase/migrations/001_memories.sql", "utf8"));
  await db.exec(`set role authenticated; set test.uid='${a}';
 insert into memories(title,content) values('A','private');
 update memories set title='edited' where version=1;`);
  assert.deepEqual((await db.query("select version from memories")).rows, [
    { version: 2 },
  ]);
  await db.exec(`set test.uid='${b}'`);
  assert.equal(
    (await db.query("select * from search_memories('private',10)")).rows.length,
    0,
  );
  assert.equal((await db.query("select * from memories")).rows.length, 0);
  assert.equal(
    (await db.query("update memories set title='B'")).affectedRows,
    0,
  );
  assert.equal((await db.query("delete from memories")).affectedRows, 0);
  await assert.rejects(
    db.exec(
      `insert into memories(user_id,title,content) values('${a}','fake','fake')`,
    ),
  );
  await db.exec("insert into memories(title,content) values('B','mine')");
  assert.deepEqual((await db.query("select title from memories")).rows, [
    { title: "B" },
  ]);
  await db.exec("reset role");
  await db.exec(
    readFileSync("supabase/migrations/003_agent_spaces.sql", "utf8"),
  );
  await db.exec(`create or replace function auth.jwt() returns jsonb language sql as $$
    select current_setting('test.jwt')::jsonb $$;
    set role authenticated; set test.jwt='{}';
    insert into memories(title,content,space) values ('personal','hidden','personal');
    set test.jwt='{"client_id":"codex"}'`);
  const titles = async () =>
    (await db.query("select title from memories")).rows;
  assert.deepEqual(await titles(), []);
  await assert.rejects(
    db.exec("insert into memories(title,content) values('bad','bad')"),
  );
  await db.exec(`set test.jwt='{}';
    insert into agent_connections(client_id,space) values('codex','work');
    set test.jwt='{"client_id":"codex"}';
    insert into memories(title,content) values('work','mine')`);
  assert.deepEqual(await titles(), [{ title: "work" }]);
  assert.equal(
    (await db.query("select * from search_memories('hidden',10)")).rows.length,
    0,
  );
  await assert.rejects(db.exec("update memories set space='personal'"));
  await assert.rejects(
    db.exec(
      "insert into memories(title,content,space) values('bad','bad','personal')",
    ),
  );
  assert.equal(
    (await db.query("delete from memories where space='personal'"))
      .affectedRows,
    0,
  );
  assert.equal(
    (await db.query("update agent_connections set space='personal'"))
      .affectedRows,
    0,
  );
  await db.exec(`set test.uid='${a}'`);
  assert.deepEqual(await titles(), []);
  await db.exec(`set test.uid='${b}';set test.jwt='{}'; update agent_connections set space='personal';
    set test.jwt='{"client_id":"codex"}'`);
  assert.deepEqual(await titles(), [{ title: "personal" }]);
  await db.exec(
    `set test.jwt='{}'; delete from agent_connections; set test.jwt='{"client_id":"codex"}'`,
  );
  assert.deepEqual(await titles(), []);
  await db.exec("reset role");
  for (const name of ["002_yimo_source", "004_profiles"])
    await db.exec(readFileSync("supabase/migrations/" + name + ".sql", "utf8"));
  await db.exec(`set role authenticated; set test.jwt='{}';
    insert into agent_connections(client_id,space) values ('codex','both');
    insert into memories(title,content,space) values ('job','Manual job','work');
    delete from memories where title='personal';
    set test.jwt='{"client_id":"codex"}'`);
  const batch = `select import_memories('personal','[{"title":"old","content":"HIDDEN !"},{"title":"new","content":"Cycling"}]') as result`;
  await assert.rejects(db.exec(batch));
  await db.exec(`set test.jwt='{}'; update agent_connections set allow_import=true;
    set test.jwt='{"client_id":"codex"}'`);
  assert.deepEqual((await db.query(batch)).rows, [
    { result: { status: "completed", imported: 1, skipped: 1, conflicts: 0 } },
  ]);
  assert.deepEqual((await db.query(batch)).rows, [
    { result: { status: "completed", imported: 0 } },
  ]);
  assert.deepEqual((await db.query("select get_onboarding() as result")).rows, [
    {
      result: {
        spaces: ["personal", "work"],
        completed_spaces: ["personal"],
        import_allowed: true,
      },
    },
  ]);
  await assert.rejects(
    db.exec("update memories set title='bad' where title='job'"),
  );
  assert.equal(
    (await db.query("delete from memories where title='job'")).affectedRows,
    0,
  );
  await assert.rejects(
    db.exec(
      "insert into memories(title,content,space) values('x','hidden','work')",
    ),
  );
  await assert.rejects(
    db.exec("insert into memories(title,content) values('x','unspecified')"),
  );
  assert.equal(
    (await db.query("select * from memories where space is null")).rows.length,
    0,
  );
  assert.equal(
    (await db.query("select * from search_profile('Cycling',10,'work')")).rows
      .length,
    0,
  );
  assert.equal(
    (await db.query("select * from search_profile('Cycling',10,'personal')"))
      .rows.length,
    1,
  );
  await db.exec(`set test.jwt='{}'; update agent_connections set space='work';
    set test.jwt='{"client_id":"codex"}'`);
  await assert.rejects(db.exec(batch));
  assert.equal(
    (await db.query("select * from memories where space='personal'")).rows
      .length,
    0,
  );
  const suggest = `select suggest_profile_edit(id,version,
    '{"title":"Role","content":"New role","category":"Work"}') as pending
    from memories where title='job'`;
  assert.deepEqual((await db.query(suggest)).rows, [{ pending: true }]);
  assert.equal(
    (await db.query("select * from profile_suggestions")).rows.length,
    0,
  );
  await db.exec("set test.jwt='{}'");
  assert.equal(
    (await db.query("select * from profile_suggestions")).rows.length,
    1,
  );
  await db.exec("update memories set content='New role' where title='job'");
  assert.equal(
    (await db.query("select * from profile_suggestions")).rows.length,
    0,
  );
  await db.exec(`set test.jwt='{"client_id":"codex"}';
    insert into memories(title,content) values ('task','Today')`);
  assert.deepEqual(
    (await db.query(suggest.replace("title='job'", "title='task'"))).rows,
    [{ pending: false }],
  );
  await assert.rejects(
    db.exec("update memories set content='Hidden' where title='task'"),
  );
  await db.exec("update memories set content='Next' where title='task'");
  const daily = (day: string) => `insert into memories(title,content,category)
    values ('2026-12-${day} | Yimo','progress','每日进展')`;
  await db.exec(daily("27"));
  await assert.rejects(db.exec(daily("27")));
  await db.exec(daily("28"));
  await db.exec(`set test.jwt='{}'; insert into memories(title,content,space)
    values ('private','clear private',null),('personal','clear personal','personal');
    delete from memories where user_id=auth.uid()`);
  assert.deepEqual(await titles(), []);
  await db.exec(`set test.jwt='{"client_id":"codex"}'`);
  await assert.rejects(
    db.exec(
      "insert into memories(title,content) values ('blocked','clear personal')",
    ),
  );
  await db.exec(`set test.jwt='{}';set test.uid='${a}'`);
  assert.deepEqual(await titles(), [{ title: "edited" }]);
  await db.close();
});
