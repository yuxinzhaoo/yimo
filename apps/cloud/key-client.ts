import type { SupabaseClient } from "@supabase/supabase-js";
import type { Memory, Store } from "../../packages/memory-core";
import type { AgentOperations } from "../../packages/mcp-server";

export function keyClient(db: SupabaseClient, secret: string) {
  async function call(action: string, payload: unknown = {}) {
    const { data, error } = await db.rpc("assistant_key_call", {
      secret,
      action,
      payload,
    });
    if (error || data == null) throw Error("Access denied");
    return data;
  }
  const store: Pick<Store, "read" | "byId" | "remove"> = {
    async read(_query, _limit, space) {
      const rows: Memory[] = [];
      for (;;) {
        const page = await call("read", { space, offset: rows.length });
        if (!Array.isArray(page)) throw Error();
        rows.push(...page);
        if (page.length < 100) return rows;
      }
    },
    async byId(id) {
      const [row] = await call("read", { id });
      if (!row) throw Error();
      return row;
    },
    remove: (key) => call("remove", key),
  };
  const operations: AgentOperations = {
    status: () => call("status"),
    capture: (fact) => call("capture", fact),
    importBatch: (target, entries) => call("import", { target, entries }),
    migrateBatch: (entries) => call("migration", { entries }),
  };
  return {
    store,
    operations,
    activity: async (identify: boolean) => {
      const { data, error } = await db.rpc("touch_connection", {
        identify,
        secret,
      });
      if (error || !data) throw Error("Unknown connection");
      return data;
    },
    identity: async () => call("workspace_identity"),
    valid: async () => (await call("check")) === true,
  };
}
