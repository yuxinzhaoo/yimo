import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { GET, POST } from "../app/mcp/route";
import { handle } from "../apps/cloud/http";
const endpoint = "http://localhost:3000/mcp";
test("challenge and origin checks", async () => {
  const res = await POST(new Request(endpoint, { method: "POST" }));
  assert.equal(res.status, 401);
  assert.equal((await GET(new Request(endpoint))).status, 401);
  assert.match(
    res.headers.get("www-authenticate")!,
    /oauth-protected-resource\/mcp/,
  );
  assert.equal(
    (
      await POST(
        new Request(endpoint, {
          headers: { Origin: "https://invalid.example" },
        }),
      )
    ).status,
    403,
  );
});
test("MCP tools/list over HTTP", async () => {
  const req = new Request(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const response = await handle(
    req,
    createClient("http://localhost:54321", "mock"),
  );
  const json = await response.json();
  assert.deepEqual(
    json.result.tools.map((t: { name: string }) => t.name),
    [
      "get_context",
      "recall",
      "remember",
      "update_memory",
      "forget",
      "get_onboarding",
      "import_memories",
      "identify_connection",
      "list_files",
      "read_file",
      "write_file",
      "trash_file",
    ],
  );
});

test("cloud onboarding and pending edits through MCP", async () => {
  const db = createClient("http://localhost:54321", "mock", {
    global: {
      fetch: async (url, init) => {
        const name = String(url).split("/").pop();
        const args = JSON.parse(String(init?.body));
        if (name === "get_onboarding")
          return Response.json({ spaces: ["work"], import_allowed: true });
        if (name === "migrate_memories") {
          assert.equal(args.entries.length, 2);
          assert.equal(args.entries[0].content, "Example");
          assert.equal(args.entries[1], null);
          return Response.json({ queued: 1, blocked: 1 });
        }
        if (name === "import_memories") {
          assert.equal(args.target, "work");
          assert.equal(args.entries[0].content, "Example");
          return Response.json({ queued: 1 });
        }
        assert.equal(name, "capture_fact");
        return Response.json({ status: "pending_approval" });
      },
    },
  });
  async function call(name: string, args = {}) {
    const response = await handle(
      new Request(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      db,
    );
    const { result } = await response.json();
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  assert.deepEqual((await call("get_onboarding")).spaces, ["work"]);
  const entry = { title: "Project", content: "Example" };
  assert.deepEqual(
    await call("import_memories", {
      mode: "migration",
      memories: [entry, { title: "password", content: "placeholder" }],
    }),
    { queued: 1, blocked: 1 },
  );
  assert.equal(
    (await call("import_memories", { space: "work", memories: [entry] }))
      .queued,
    1,
  );
  assert.equal(
    (
      await call("update_memory", {
        id: crypto.randomUUID(),
        version: 1,
        ...entry,
      })
    ).status,
    "pending_approval",
  );
});

test("identify_connection only marks the calling connection and does not query memories", async () => {
  const calls: string[] = [];
  const db = createClient("http://localhost:54321", "mock", {
    global: {
      fetch: async (url, init) => {
        calls.push(String(url).split("/").pop()!);
        assert.deepEqual(JSON.parse(String(init?.body)), { identify: true });
        return Response.json({ connection_code: "abc12345" });
      },
    },
  });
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
        params: { name: "identify_connection", arguments: {} },
      }),
    }),
    db,
  );
  const out = await response.json();
  assert.deepEqual(calls, ["touch_connection"]);
  assert.equal(
    JSON.parse(out.result.content[0].text).connection_code,
    "abc12345",
  );
});
