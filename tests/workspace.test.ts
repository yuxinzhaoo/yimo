import { test } from "node:test";
import assert from "node:assert/strict";
import {
  workspace,
  Denied,
  type Grant,
  type Index,
  type Port,
} from "../packages/file-core";
test("Shared project handoff, review, isolation and revocation", async () => {
  const index: Index = {
    folders: [{ id: "memory", drive: "private", name: "Memory" }],
    files: [
      { id: "memory", folder: "memory", drive: "secret", name: "MEMORY.md" },
    ],
    requests: [],
    memory_locked: false,
  };
  const grants: Grant[] = [];
  const files = new Map<string, { content: string; version: string }>();
  const port: Port = {
    check: async () => {},
    create: async (_, name, content = "") => {
      files.set(name, { content, version: "1" });
      return name;
    },
    read: async (_, e) => files.get(e.drive)!,
    write: async (_, e, v, content) => {
      const old = files.get(e.drive)!;
      if (old.version !== v) return { version: old.version, conflict: true };
      const version = String(Number(v) + 1);
      files.set(e.drive, { version, content: content ?? old.content });
      return { version };
    },
    restore: async () => {},
  };
  const engine = (client?: string) =>
    workspace(index, grants, port, "root", client);
  const owner = engine(),
    a = engine("codex").run,
    b = engine("claude").run;
  await a("write_file", { request_folder: true, name: "Demo" });
  assert.equal(index.folders.length, 1);
  const folder_id = (await owner.approve(index.requests.shift()!))!;
  owner.folder(folder_id).mounted = true;
  const empty = (await b("list_files", {})) as {
    folders: unknown[];
    hint: string;
  };
  assert.deepEqual(empty.folders, []);
  assert.match(empty.hint, /分享给助手/);
  assert.ok(!JSON.stringify(empty).includes("Demo"));
  grants.push(
    { folder_id, client_id: "codex", permission: "write" },
    { folder_id, client_id: "claude", permission: "read" },
  );
  await assert.rejects(a("read_file", { file_id: "memory" }), Denied);
  await assert.rejects(a("list_files", { folder_id: "memory" }), Denied);
  await a("write_file", { folder_id, name: "notes.md", content: "a" });
  const file = index.files.at(-1)!;
  const file_id = file.id;
  assert.deepEqual(await b("read_file", { file_id }), {
    id: file_id,
    name: file.name,
    content: "a",
    version: "1",
  });
  const edit = { file_id, version: "1", content: "b" };
  await assert.rejects(b("write_file", edit), Denied);
  grants[1].permission = "write";
  await b("write_file", edit);
  await a("write_file", { ...edit, content: "old" });
  assert.equal(index.requests.shift()?.kind, "conflict");
  assert.equal(files.get(file.name)?.content, "b");
  file.locked = true;
  await assert.rejects(b("read_file", { file_id }), Denied);
  file.locked = false;
  const guide = index.files[1];
  await b("write_file", { ...edit, file_id: guide.id });
  assert.notEqual(files.get(guide.name)?.content, "b");
  await owner.approve(index.requests.shift()!, "1");
  assert.equal(files.get(guide.name)?.content, "b");
  grants.pop();
  await assert.rejects(b("read_file", { file_id }), Denied);
  await a("trash_file", { file_id, version: "2" });
  assert.ok(file.trashed);
  await assert.rejects(a("read_file", { file_id }), Denied);
  grants.push({ folder_id: "memory", client_id: "codex", permission: "write" });
  await assert.rejects(a("write_file", { ...edit, file_id: "memory" }), Denied);
  index.memory_locked = true;
  await assert.rejects(a("read_file", { file_id: "memory" }), Denied);
});

test("connection picker sends only checked folders in one request, never grants by default", async (t) => {
  const { shareSelection } = await import("../apps/web/workspace-panel");
  const calls: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, options: RequestInit) => {
      calls.push(JSON.parse(String(options.body)));
      return Response.json({ ok: true });
    },
  );
  const db = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: "mock" } } }),
    },
  } as unknown as Parameters<typeof shareSelection>[0];
  const form = new FormData();
  form.set("access-memory", "write");
  await shareSelection(db, "client", form);
  assert.equal(calls.length, 0);
  form.append("share", "demo");
  form.set("access-demo", "read");
  await shareSelection(db, "client", form);
  assert.deepEqual(calls, [
    {
      action: "share",
      client: "client",
      selections: [{ folder: "demo", permission: "read" }],
    },
  ]);
  form.append("share", "memory");
  await shareSelection(db, "client", form);
  assert.deepEqual(calls[1], {
    action: "share",
    client: "client",
    selections: [
      { folder: "demo", permission: "read" },
      { folder: "memory", permission: "write" },
    ],
  });
});
