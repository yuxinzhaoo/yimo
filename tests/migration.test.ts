import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { template } from "../packages/storage/drive/client";
import { migrate, snapshot } from "../packages/storage/drive/migration";
const row = {
  id: randomUUID(),
  space: "personal",
  category: "工作方法",
  title: "格式",
  content: "先写结论",
  version: 1,
  type: null,
};
function fixture() {
  let doc = { content: template, version: "1" };
  const io = {
    read: async () => doc,
    source: async () => [row],
    write: async (version: string, content: string) => {
      assert.equal(version, "1");
      doc = { version: "2", content };
      return { version: "2" };
    },
  };
  return io;
}
test("migration copies shared records under five headings, excludes private, retries without duplicate", async () => {
  assert.equal(snapshot([]).content, template);
  const io = fixture();
  io.source = async () =>
    [row, { ...row, space: null, content: "private" }] as (typeof row)[];
  const first = await migrate(io);
  assert.equal(first.status, "copied");
  assert.equal(first.count, 1);
  assert.equal(first.content?.match(/^## /gm)?.length, 5);
  assert.ok(first.content?.includes("## 你的习惯\n<!-- yimo:id=" + row.id));
  assert.ok(!first.content?.includes("private"));
  assert.deepEqual(await migrate(io), first);
});
test("external edit, DB edit, stale revision and credentials stop migration", async () => {
  const io = fixture();
  const fail = async () => {
    throw Error("unexpected write");
  };
  assert.equal(
    (
      await migrate({
        ...io,
        read: async () => ({ version: "3", content: "mine" }),
        write: fail,
      })
    ).status,
    "conflict",
  );
  let n = 0;
  assert.equal(
    (
      await migrate({
        ...io,
        source: async () => [{ ...row, content: String(n++) }],
        write: fail,
      })
    ).status,
    "conflict",
  );
  assert.equal(
    (
      await migrate({
        ...io,
        write: async () => ({ version: "2", conflict: true }),
      })
    ).status,
    "conflict",
  );
  assert.equal(
    (
      await migrate({
        ...io,
        source: async () => [{ ...row, content: "密码" }],
        write: fail,
      })
    ).status,
    "blocked",
  );
});
test("read-back mismatch never marks a migration successful", async () => {
  const io = fixture();
  assert.equal(
    (await migrate({ ...io, write: async () => ({ version: "2" }) })).status,
    "conflict",
  );
});
test("post-upload revision drift requires stable identical bytes and never rewrites", async () => {
  for (const changed of ["none", "version", "content"]) {
    const io = fixture();
    let reads = 0, writes = 0;
    const result = await migrate({
      ...io,
      async read() {
        const doc = await io.read();
        if (++reads === 1) return doc;
        return {
          version: reads === 3 && changed === "version" ? "6" : "5",
          content: reads === 3 && changed === "content" ? "external" : doc.content,
        };
      },
      async write(v, content) {
        writes++;
        return io.write(v, content);
      },
    });
    assert.equal(writes, 1);
    assert.equal(result.status, changed === "none" ? "copied" : "conflict");
    if (result.status === "copied") assert.equal(result.version, "5");
  }
});
test("ongoing sync uses the sealed baseline and detects external edits", async () => {
  const base = { version: "1", content: "previous" };
  const io = fixture();
  const read = io.read;
  io.read = async () => {
    const doc = await read();
    return doc.version === "1" ? base : doc;
  };
  const result = await migrate(io, base);
  assert.equal(result.status, "copied");
  assert.equal((await migrate(io, base)).status, "copied");
  const changed = {
    ...io,
    read: async () => ({ version: "3", content: "changed externally" }),
    write: async () => {
      throw Error("unexpected write");
    },
  };
  assert.equal((await migrate(changed, base)).status, "conflict");
});
