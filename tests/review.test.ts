import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

test("first impressions: combined cap, owner-only review, ongoing capture and conflicts", async () => {
  const db = new PGlite();
  try {
    const uid = "00000000-0000-4000-8000-000000000001";
    await db.exec(`create role anon; create role authenticated; create schema auth;
 create table auth.users(id uuid primary key); insert into auth.users values ('${uid}');
 grant usage on schema auth to authenticated;
 create function auth.uid() returns uuid language sql as $$ select current_setting('test.uid')::uuid $$;
 create function auth.jwt() returns jsonb language sql as $$ select current_setting('test.jwt')::jsonb $$;`);
    for (const file of readdirSync("supabase/migrations")
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    // Seed explicit memory grants for the legacy memory behavior tests.
    await db.exec(`insert into drive_connections(user_id,sealed_connection) values ('${uid}','fixture');
    insert into workspace_index(user_id,root_id) values ('${uid}','root');
    create function fixture_grant() returns trigger language plpgsql security definer as $$
    begin insert into folder_grants values(new.user_id,new.client_id,'root','memory','write'); return new; end $$;
    create trigger fixture_grant after insert on agent_connections for each row execute function fixture_grant();`);
    const owner = `set test.jwt='{}'`,
      agent = `set test.jwt='{"client_id":"Muse"}'`;
    await db.exec(`set role authenticated; set test.uid='${uid}'; ${owner};
 insert into agent_connections(client_id,space,allow_import) values('Muse','both',true); ${agent}`);
    const query = async (sql: string, args: unknown[] = []) =>
      (await db.query<{ v: unknown }>(sql, args)).rows[0]?.v;
    assert.equal(
      await query(
        "select public.is_sensitive_fact('【demo】健康管理软件支持收入分类') v",
      ),
      false,
    );
    assert.equal(
      await query(
        "select public.is_sensitive_fact('【demo】收入分类，用户月收入5000元') v",
      ),
      true,
    );
    const batch = (space: string, entries: unknown[]) =>
      query("select import_memories($1,$2) v", [
        space,
        JSON.stringify(entries),
      ]);
    assert.equal(await query("select touch_connection(false) v"), true);
    await db.exec(owner);
    assert.equal(await query("select touch_connection(true) v"), null);
    assert.equal(
      await query(
        "select last_tool_at is not null and identified_at is null v from agent_connections where client_id='Muse'",
      ),
      true,
    );
    await db.exec(agent);
    assert.equal(
      await query("select touch_connection(true)->>'connection_code' v"),
      "Muse",
    );
    const capture = (entry: unknown) =>
      query("select capture_fact($1) v", [JSON.stringify(entry)]);
    const fact = {
      title: "周报格式",
      content: "周五先列三项风险",
      space: "work",
    };
    assert.deepEqual(
      await batch("work", [
        fact,
        fact,
        { title: "工资", content: "财务记录" },
        { title: "password", content: "placeholder" },
      ]),
      { status: "submitted", queued: 2, remaining: 6 },
    );
    assert.equal(await query("select count(*) v from fact_reviews"), 0);
    assert.equal(
      await query("select count(*) v from search_memories('',30)"),
      0,
    );
    await assert.rejects(
      db.exec(
        "insert into memories(title,space,content) values('x','work','x')",
      ),
    );
    const more = Array.from({ length: 7 }, (_, i) => ({
      title: "习惯" + i,
      content: "事实" + i,
    }));
    await assert.rejects(batch("personal", more));
    await batch("personal", more.slice(0, 6));
    await db.exec(owner);
    assert.equal(await query("select count(*) v from fact_reviews"), 8);
    assert.equal(
      await query("select sensitive v from fact_reviews where title='工资'"),
      true,
    );
    const id = await query(
      "select id v from fact_reviews where title='周报格式'",
    );
    await db.exec(agent);
    await assert.rejects(
      query("select decide_fact($1,'keep',null,null,null) v", [id]),
    );
    await db.exec(owner);
    await query("select decide_fact($1,'keep','每周五先列风险',null,null) v", [
      id,
    ]);
    await query(
      "select decide_fact(id,'reject',null,null,null) v from fact_reviews where sensitive",
    );
    await db.exec(`insert into agent_connections(client_id,space) values ('Other','work');
      set test.jwt='{"client_id":"Other"}'`);
    assert.equal(await query("select count(*) v from fact_reviews"), 0);
    assert.deepEqual(await capture({ ...fact, content: "财务记录" }), {
      status: "blocked",
    });
    await assert.rejects(capture({ ...fact, space: "personal" }));
    await db.exec(agent);
    assert.equal(
      await query("select content v from search_profile('周五',10,'work')"),
      "每周五先列风险",
    );
    assert.deepEqual(await capture({ ...fact, content: "每周五先列风险" }), {
      status: "duplicate",
    });
    assert.deepEqual(
      await capture({ ...fact, title: "语言", content: "使用中文" }),
      { status: "pending_approval" },
    );
    assert.deepEqual(
      await capture({ ...fact, title: "健康", content: "检查情况" }),
      { status: "pending_approval" },
    );
    assert.deepEqual(
      await capture({ ...fact, title: "凭据", content: "API_KEY=placeholder" }),
      { status: "blocked" },
    );
    const accept = async (title: string) => {
      await db.exec(owner);
      assert.equal(
        await query(
          "select decide_fact(id,'keep',null,original,expected) v from fact_reviews where title=$1",
          [title],
        ),
        "kept",
      );
      await db.exec(agent);
    };
    await accept("语言");
    const existing = (
      await db.query<{ id: string; version: number }>(
        "select id,version from memories where title='语言'",
      )
    ).rows[0];
    assert.deepEqual(
      await capture({ ...existing, title: "语言", content: "使用英语" }),
      { status: "pending_approval" },
    );
    assert.equal(await query("select count(*) v from memories"), 2);
    await db.exec(owner);
    await query(
      "select decide_fact(id,'keep',null,original,expected) v from fact_reviews where title='语言'",
    );
    assert.equal(
      await query("select content v from memories where title='语言'"),
      "使用英语",
    );
    await db.exec(agent);
    assert.deepEqual(
      await query(
        "select request_forget(id,version) v from memories where title='语言'",
      ),
      { status: "pending_approval", id: existing.id },
    );
    await db.exec("delete from memories where title='语言'");
    assert.equal(
      await query("select content v from memories where title='语言'"),
      "使用英语",
    );
    await db.exec(owner);
    await db.exec("update memories set content='新版英语' where title='语言'");
    await assert.rejects(
      query(
        "select decide_fact(id,'delete',null,original,expected) v from fact_reviews where deletion",
      ),
    );
    assert.equal(
      await query("select content v from memories where title='语言'"),
      "新版英语",
    );
    await query(
      "select decide_fact(id,'reject',null,original,expected) v from fact_reviews where deletion",
    );
    await db.exec(agent);
    assert.equal(
      await query("select count(*) v from recall_facts('',null,10)"),
      0,
    );
    assert.equal(
      await query("select count(*) v from recall_facts('检查情况',null,10)"),
      0,
    );
    assert.equal(
      await query("select count(*) v from recall_facts('语言','personal',10)"),
      0,
    );
    assert.equal(
      await query("select content v from recall_facts('语言','work',10)"),
      "新版英语",
    );
    const state = {
      ...fact,
      title: "Yimo 进展",
      kind: "status",
      content: "正在测试 Muse",
    };
    await assert.rejects(capture(state));
    assert.deepEqual(await capture({ ...state, as_of: "2026-12-26" }), {
      status: "pending_approval",
    });
    await accept("Yimo 进展");
    assert.equal(
      await query("select content v from recall_facts('Yimo 进展','work',1)"),
      "截至 2026-12-26，正在测试 Muse",
    );
    const statusKey = (
      await db.query<{ id: string; version: number }>(
        "select id,version from memories where title='Yimo 进展'",
      )
    ).rows[0];
    const next = {
      ...state,
      ...statusKey,
      operation: "update",
      content: "正在测试 Today",
      as_of: "2026-12-27",
    };
    assert.deepEqual(await capture(next), { status: "pending_approval" });
    await accept("Yimo 进展");
    await assert.rejects(capture(next));
    assert.equal(
      await query("select version v from memories where title='Yimo 进展'"),
      2,
    );
    const portable = {
      ...fact,
      title: "文档格式",
      type: "procedural",
      tags: ["写作"],
      memory_key: "workflow.document",
      portable: true,
      content: "修改文档时新增内容放在文末",
    };
    await db.exec(`${owner}; insert into agent_connections(client_id,space) values('Today','personal');
      set test.jwt='{"client_id":"Other"}'`);
    assert.deepEqual(await capture(portable), { status: "pending_approval" });
    assert.equal(
      await query(
        "select count(*) v from memories where memory_key='workflow.document'",
      ),
      0,
    );
    await db.exec(owner);
    assert.equal(
      await query(
        "select decide_fact(id,'personal',null,null,null) v from fact_reviews where portable",
      ),
      "kept",
    );
    await db.exec(`set test.jwt='{"client_id":"Other"}'`);
    assert.equal(
      await query(
        "select count(*) v from memories where memory_key='workflow.document'",
      ),
      0,
    );
    await db.exec(`set test.jwt='{"client_id":"Today"}'`);
    assert.equal(
      await query(
        "select type v from memories where memory_key='workflow.document'",
      ),
      "procedural",
    );
    assert.deepEqual(
      await capture({
        ...portable,
        space: "personal",
        portable: false,
        title: "文档习惯",
      }),
      { status: "duplicate" },
    );
    assert.deepEqual(
      await capture({
        ...portable,
        space: "personal",
        portable: false,
        title: "另一项目",
        memory_key: "other.goal",
        content: "项目二",
      }),
      { status: "pending_approval" },
    );
    assert.deepEqual(
      await capture({
        ...portable,
        space: "personal",
        portable: false,
        title: "另一标题",
        content: "保留结构并在文末补充",
        operation: "merge",
        tags: ["结构"],
      }),
      { status: "pending_approval" },
    );
    await db.exec(owner);
    assert.equal(
      await query(
        "select count(*) v from memory_sources where memory_id=(select id from memories where memory_key='workflow.document')",
      ),
      2,
    );
    assert.equal(
      await query(
        "select decide_fact(id,'keep',null,original,expected) v from fact_reviews where operation='merge'",
      ),
      "kept",
    );
    assert.deepEqual(
      await query(
        "select tags v from memories where memory_key='workflow.document'",
      ),
      ["写作", "结构"],
    );

    const migrate = (items: unknown[]) =>
      query("select migrate_memories($1) v", [JSON.stringify(items)]);
    const items = Array.from({ length: 20 }, (_, i) => ({
      title: "目标" + i,
      content: "迁移测试" + i,
      memory_key: "project.test." + i,
    }));
    await assert.rejects(migrate(items));
    await db.exec(agent);
    const before = await query("select get_onboarding() v");
    await assert.rejects(migrate([...items, items[0]]));
    assert.deepEqual(await migrate(items), {
      status: "submitted",
      received: 20,
      queued: 20,
      new: 20,
      merge: 0,
      conflict: 0,
      duplicates: 0,
      blocked: 0,
    });
    assert.equal(
      ((await migrate(items)) as { duplicates: number }).duplicates,
      20,
    );
    assert.deepEqual(
      await migrate([
        {
          title: "旧习惯",
          content: "保留结构并在文末补充",
          memory_key: "different",
        },
        {
          title: "文档",
          content: "保留结构并在文末补充，标注日期",
          memory_key: "workflow.document",
        },
        { title: "文档", content: "完全重写", memory_key: "workflow.document" },
        { title: "password", content: "blocked" },
        null,
        { title: "体检", content: "健康情况需确认" },
      ]),
      {
        status: "submitted",
        received: 6,
        queued: 3,
        new: 1,
        merge: 1,
        conflict: 1,
        duplicates: 1,
        blocked: 2,
      },
    );
    assert.deepEqual(await query("select get_onboarding() v"), before);
    assert.equal(
      await query(
        "select count(*) v from memories where memory_key like 'project.test.%'",
      ),
      0,
    );
    await db.exec(owner);
    assert.equal(
      await query(
        "select count(*) v from fact_reviews where space='work' and memory_key like 'project.test.%'",
      ),
      20,
    );
    assert.equal(
      await query("select sensitive v from fact_reviews where title='体检'"),
      true,
    );
    await db.exec(
      "update agent_connections set allow_import=false where client_id='Muse';" +
        agent,
    );
    await assert.rejects(migrate(items));
    await db.exec(
      owner +
        "; insert into agent_connections(client_id,space,allow_import) values('Legacy','personal',true); set test.jwt='{\"client_id\":\"Legacy\"}'",
    );
    const start = await query("select get_onboarding() v");
    const scoped = (await migrate([items[0]])) as { queued: number };
    assert.equal(scoped.queued, 1);
    assert.deepEqual(await query("select get_onboarding() v"), start);
    await db.exec(owner);
    assert.equal(
      await query("select space v from fact_reviews where client_id='Legacy'"),
      "personal",
    );
    assert.equal(
      await query(
        "select last_migration->>'queued' v from agent_connections where client_id='Legacy'",
      ),
      "1",
    );
  } finally {
    await db.close();
  }
});
