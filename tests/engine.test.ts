import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { context, ranked } from "../packages/memory-core/engine";
import type { Memory } from "../packages/memory-core";
import { createServer } from "../packages/mcp-server";
import { sqlite } from "../packages/storage/sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("bounded context, task matching and sensitive exclusions", () => {
  const row: Memory = {
    id: 1,
    space: "personal",
    title: "文档修改",
    type: "procedural",
    category: "偏好",
    content: "保留原有结构，把新增问题放在文末",
    version: 1,
    source: "MCP",
    updated_at: "2026-12-28",
    tags: ["文档"],
  };
  const data: Memory[] = [
    row,
    {
      ...row,
      id: 2,
      content: "不主动加载的个人偏好",
      core_override: "excluded",
    },
    { ...row, id: 3, content: "私密信息", sensitive: true },
    { ...row, id: 4, content: "password=example" },
    { ...row, id: 5, space: "work", content: "内部流程" },
  ];
  const ctx = context(data, {
    space: "personal",
    query: "帮我整理一下这个文档",
  });
  assert.deepEqual(
    ctx.facts.map((x) => x.id),
    [1],
  );
  assert.deepEqual(ctx.topics, [{ topic: "文档", count: 1 }]);
  assert.equal(ranked(data, { query: "不主动" }).length, 1);
  assert.equal(ranked(data, { query: "password" }).length, 0);
  const lots = Array.from({ length: 40 }, (_, i) => ({
    ...row,
    id: i + 20,
    content: String(i) + "文".repeat(240),
  }));
  const budget = context(
    [...lots, { ...row, core_override: "pinned" }],
    {},
    300,
  );
  assert.ok(budget.estimated_tokens <= 300);
  assert.equal(budget.facts[0].id, 1);
  assert.ok(budget.omitted > 0);
});

test("two independent MCP clients reuse one fact, review a merge and respect revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yimo-engine-"));
  const path = join(dir, "test.db");
  const owner = sqlite(path);
  const stores = [owner];
  const clients: Client[] = [];
  async function connect(name: string, space: string) {
    const token = owner.connections({ action: "create", name, space }).token!;
    const store = sqlite(path, token);
    stores.push(store);
    const client = new Client({ name, version: "1" });
    clients.push(client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(store, true, store.agent).connect(a);
    await client.connect(b);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      if (res.isError) throw Error("tool rejected");
      return JSON.parse((res.content as { text: string }[])[0].text);
    };
  }
  try {
    const muse = await connect("Muse", "personal"),
      today = await connect("Today", "personal"),
      work = await connect("Work", "work");
    const method = {
      title: "文档修改",
      memory_key: "workflow.document.structure",
      type: "procedural",
      tags: ["文档"],
      content: "保留已有结构",
    };
    await assert.rejects(
      muse("import_memories", { space: "personal", memories: [method] }),
    );
    owner.connections({ action: "consent", id: 1, allow: true });
    assert.equal(
      (await muse("import_memories", { space: "personal", memories: [method] }))
        .queued,
      1,
    );
    assert.deepEqual((await today("get_context")).facts, []);
    const [review] = owner.reviews();
    owner.decide({
      review_id: review.id,
      decision: "keep",
      edited: null,
      seen_id: null,
      seen_version: null,
    });
    assert.equal(
      (await today("get_context", { topic: "整理我的文档" })).facts[0].summary,
      method.content,
    );
    assert.equal(
      (await today("remember", { ...method, title: "修改习惯" })).status,
      "duplicate",
    );
    const [first] = await today("recall", {
      tags: ["文档"],
      type: "procedural",
    });
    assert.equal((await today("get_memory", { id: first.id })).version, 1);
    await assert.rejects(work("get_memory", { id: first.id }));
    const merged = {
      ...method,
      id: first.id,
      version: 1,
      operation: "merge",
      tags: ["协作"],
      content: "保留已有结构，问题放在文末",
    };
    assert.equal(
      (await today("update_memory", merged)).status,
      "pending_approval",
    );
    assert.equal(
      (await muse("get_memory", { id: first.id })).content,
      method.content,
    );
    owner.decide({
      review_id: owner.reviews()[0].id,
      decision: "keep",
      edited: null,
      seen_id: String(first.id),
      seen_version: 1,
    });
    const [saved] = await muse("recall", { query: "文末" });
    assert.equal(saved.content, merged.content);
    assert.deepEqual(saved.tags, ["文档", "协作"]);
    await assert.rejects(today("update_memory", merged));
    assert.equal((await owner.read("")).length, 1);
    const skill = {
      ...method,
      memory_key: "workflow.feedback",
      title: "反馈",
      content: "先指出关键问题再给方案",
      portable: true,
    };
    assert.equal((await work("remember", skill)).status, "pending_approval");
    assert.deepEqual(await today("recall", { query: "关键问题" }), []);
    owner.decide({
      review_id: owner.reviews()[0].id,
      decision: "personal",
      edited: null,
      seen_id: null,
      seen_version: null,
    });
    assert.equal(
      (await today("recall", { query: "关键问题" }))[0].space,
      "personal",
    );
    assert.deepEqual(await work("recall", { query: "关键问题" }), []);
    const migrate = (memories: unknown[]) =>
      muse("import_memories", { mode: "migration", memories });
    const batch = Array.from({ length: 20 }, (_, i) => ({
      title: "主题" + i,
      content: "内容" + i,
    }));
    const before = await muse("get_onboarding");
    await assert.rejects(migrate([...batch, method]));
    await assert.rejects(
      muse("import_memories", { memories: batch, space: "personal" }),
    );
    assert.equal((await migrate(batch)).queued, 20);
    assert.equal((await migrate(batch)).duplicates, 20);
    assert.deepEqual(
      await migrate([
        { ...method, content: saved.content + "，注明日期" },
        { ...method, content: "重新组织" },
        { title: "password", content: "blocked" },
        { title: "习惯", content: saved.content, memory_key: "other" },
      ]),
      {
        status: "submitted",
        received: 4,
        queued: 2,
        new: 0,
        merge: 1,
        conflict: 1,
        duplicates: 1,
        blocked: 1,
      },
    );
    assert.equal(owner.reviews().length, 22);
    assert.deepEqual(await muse("get_onboarding"), before);
    assert.deepEqual(await muse("recall", { query: "内容19" }), []);
    owner.connections({ action: "consent", id: 1, allow: false });
    await assert.rejects(migrate(batch));
    owner.connections({ action: "consent", id: 3, allow: true });
    const constraints = ["alpha", "beta"].map(slug => ({
      title: "项目约束", memory_key: "project." + slug + ".constraints", content: "禁止联网",
    }));
    const submitProjects = (memories: unknown[]) =>
      work("import_memories", { mode: "migration", memories });
    assert.equal((await submitProjects([...constraints, constraints[0]])).status, "not_submitted");
    assert.equal((await submitProjects(constraints)).queued, 2);
    assert.equal((await submitProjects(constraints)).duplicates, 2);
    owner.connections({ action: "remove", id: 2 });
    assert.deepEqual((await today("get_context")).facts, []);
    await assert.rejects(today("get_memory", { id: first.id }));
  } finally {
    for (const client of clients) await client.close();
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { sectionFor, sections } from "../packages/memory-core/sections";
import { sharedRules } from "../packages/mcp-server/capture";

test("resume headings match MCP guidance and cover legacy categories", () => {
  assert.ok(sharedRules.includes(sections.join("、")));
  for (const category of sections)
    assert.equal(sectionFor({ category }), category);
  for (const [index, category] of [
    "职业背景",
    "工作偏好",
    "工作方法",
    "当前项目",
    "重要经历与决策",
  ].entries())
    assert.equal(sectionFor({ category }), sections[index]);
  assert.equal(sectionFor({ category: "兴趣爱好" }), "你的偏好");
  assert.equal(sectionFor({ category: "项目经历" }), "重要经历");
  assert.equal(
    sectionFor({ category: "项目经历", type: "working" }),
    "正在做的事",
  );
});

import { repeatedConstraints } from "../packages/memory-core/projects";
import { sensitiveText } from "../packages/memory-core/engine";

test("project constraints stay scoped and only suggest repeated preferences", () => {
  const rows: Memory[] = ["alpha", "beta"].map((slug, id) => ({
    id, title: slug, space: "work", source: "MCP", version: 1,
    updated_at: "2026-12-26", category: "正在做的事",
    content: "【" + slug + "】禁止联网；仅限" + slug,
    memory_key: "project." + slug + ".constraints",
  }));
  assert.deepEqual(repeatedConstraints([rows[0], rows[0]]), []);
  assert.deepEqual(repeatedConstraints(rows).map(([rule]) => rule), ["禁止联网"]);
  assert.deepEqual(repeatedConstraints([...rows, { content: "禁止联网" }]), []);
  assert.equal(context(rows).facts.length, 0);
  assert.equal(ranked(rows, {query:"禁止联网"}).length, 0);
  assert.equal(ranked(rows, {query:"alpha"}).length, 1);
  assert.equal(sensitiveText("【demo】健康管理软件支持收入分类"), false);
  assert.equal(sensitiveText("【demo】收入分类，用户月收入5000元"), true);
});
