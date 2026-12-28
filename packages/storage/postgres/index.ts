import { ranked } from "../../memory-core/engine";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Store } from "../../memory-core";

const fields =
  "id,title,content,category,space,source,version,updated_at,memory_key,type,tags,sensitive,core_override";

// Always use the caller's Supabase session. RLS scopes the rows and the
// database trigger assigns source, timestamps and versions.
export function postgres(db: SupabaseClient): Store {
  const table = () => db.from("memories");
  return {
    async byId(id) {
      const { data, error } = await table()
        .select(fields)
        .eq("id", id)
        .single();
      if (error || !data) throw error || Error();
      return data;
    },
    async read(query, limit, space) {
      const rows = [];
      for (;;) {
        let request = table()
          .select(fields)
          .order("updated_at", { ascending: false })
          .order("id");
        if (space) request = request.eq("space", space);
        const { data, error } = await request.range(
          rows.length,
          rows.length + 499,
        );
        if (error || !Array.isArray(data)) throw error || Error();
        rows.push(...data);
        if (data.length < 500) break;
      }
      return query
        ? ranked(rows, { query, space }).slice(0, limit ?? 30)
        : rows;
    },
    async create(entry) {
      const { data, error } = await table()
        .insert(entry)
        .select(fields)
        .single();
      if (error) throw error;
      return data;
    },
    async replace({ id, version }, entry) {
      const { data, error } = await table()
        .update(entry)
        .eq("id", id)
        .eq("version", version)
        .select(fields)
        .single();
      if (error) throw error;
      return data;
    },
    async remove({ id, version }) {
      const { data, error } = await table()
        .delete()
        .eq("id", id)
        .eq("version", version)
        .select("id")
        .single();
      if (error) throw error;
      return data;
    },
  };
}

export function transferStore(client: SupabaseClient, owner: string) {
  const load = async () => {
    const rows = [];
    for (;;) {
      const { data, error } = await client
        .from("memories")
        .select(
          "title,content,category,space,type,tags,memory_key,core_override,sensitive",
        )
        .eq("user_id", owner)
        .order("id")
        .range(rows.length, rows.length + 499);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 500) return rows;
    }
  };
  const insert = async (rows: Record<string, unknown>[]) => {
    if ((await client.auth.getUser()).data.user?.id !== owner) throw Error();
    const { error } = await client
      .from("memories")
      .insert(rows, { defaultToNull: false });
    if (error) throw error;
  };
  return { load, insert };
}

export function onboarding(db: SupabaseClient) {
  async function rpc(name: string, args = {}) {
    const { data, error } = await db.rpc(name, args);
    if (error || data == null) throw error || Error("Missing connection");
    return data;
  }
  return {
    status: () => rpc("get_onboarding"),
    capture: (fact: unknown) => rpc("capture_fact", { fact }),
    migrateBatch: (entries: unknown[]) => rpc("migrate_memories", { entries }),
    importBatch: (target: string, entries: unknown[]) =>
      rpc("import_memories", { target, entries }),
  };
}
