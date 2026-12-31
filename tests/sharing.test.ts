import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { handle } from "../apps/cloud/http";

test("two MCP clients share a record and reject stale updates", async () => {
  const endpoint = new URL("http://localhost:3000/mcp");
  const records = new Map<string, Record<string, unknown>>();
  let approve: () => void = () => {
    throw Error("Missing review");
  };
  // Simulate PostgREST for one owner. The SQL tests exercise RLS separately.
  async function connect(name: string) {
    const db = createClient("http://localhost:54321", "mock", {
      global: {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/rpc/touch_connection"))
            return Response.json(true);
          if (url.pathname.endsWith("/rpc/recall_facts")) {
            const { needle } = JSON.parse(String(init?.body));
            return Response.json(
              [...records.values()].filter((row) => row.title === needle),
            );
          }
          if (url.pathname.endsWith("/rpc/request_forget")) {
            const { entry, revision } = JSON.parse(String(init?.body));
            assert.equal(records.get(entry)?.version, revision);
            approve = () => {
              records.delete(entry);
            };
            return Response.json({ status: "pending_approval" });
          }
          const params = url.searchParams;
          const fact = url.pathname.endsWith("/rpc/capture_fact")
            ? JSON.parse(String(init?.body)).fact
            : undefined;
          const method = fact?.id ? "PATCH" : init?.method;
          if (method === "GET") return Response.json([...records.values()]);
          const id =
            fact?.id ?? params.get("id")?.slice(3) ?? crypto.randomUUID();
          const row = records.get(id);
          if (
            method !== "POST" &&
            (!row ||
              String(row.version) !==
                (fact ? String(fact.version) : params.get("version")?.slice(3)))
          ) {
            return Response.json({ message: "conflict" }, { status: 406 });
          }
          if (method === "DELETE") {
            records.delete(id);
            return Response.json({ id });
          }
          const updated = {
            ...fact,
            id,
            version: Number(row?.version ?? 0) + 1,
          };
          approve = () => {
            records.set(id, updated);
          };
          return Response.json({ status: "pending_approval" });
        },
      },
    });
    const client = new Client({ name, version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        fetch: async (input, init) => handle(new Request(input, init), db),
      }),
    );
    return client;
  }
  const a = await connect("first"),
    b = await connect("second");
  try {
    const fact = { title: "偏好", content: "简短" };
    await a.callTool({ name: "remember", arguments: fact });
    const recall = async (client: Client) => {
      const result = await client.callTool({
        name: "recall",
        arguments: { query: "偏好" },
      });
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    assert.deepEqual(await recall(b), []);
    approve();
    const [row] = await recall(b);
    assert.equal(row.content, fact.content);
    const args = { ...fact, id: row.id, version: row.version, content: "详细" };
    await b.callTool({ name: "update_memory", arguments: args });
    assert.equal((await recall(a))[0].content, "简短");
    approve();
    assert.equal((await recall(a))[0].content, "详细");
    assert.ok(
      (await a.callTool({ name: "update_memory", arguments: args })).isError,
    );
    await a.callTool({ name: "forget", arguments: { id: row.id, version: 2 } });
    assert.equal((await recall(b))[0].content, "详细");
    approve();
    assert.deepEqual(await recall(b), []);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
