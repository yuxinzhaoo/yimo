import { migrate, agent, reviews, decide, transaction, exclude } from "./agent";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Memory, Store } from "../../memory-core";

function row(value?: Record<string, unknown>) {
  if (!value) throw Error("记录已变更或不可访问，请刷新后重试");
  return {
    ...value,
    type: value.type ?? undefined,
    memory_key: value.memory_key ?? undefined,
    tags: JSON.parse(String(value.tags ?? "[]")),
    sensitive: !!value.sensitive,
    updated_at: new Date(Number(value.updated)).toISOString(),
  } as Memory;
}

const role = z.enum(["personal", "work"]);
const change = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(64),
    space: role,
  }),
  z.object({ action: z.literal("change"), id: z.number().int(), space: role }),
  z.object({
    action: z.literal("consent"),
    id: z.number().int(),
    allow: z.boolean(),
    reset: z.boolean().optional(),
  }),
  z.object({ action: z.literal("remove"), id: z.number().int() }),
]);

// Only the local web API calls without a connection. Unconfigured stdio passes "".
export function sqlite(path: string, connection?: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS memories(
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, content TEXT,
        category TEXT, source TEXT, updated INTEGER, version INTEGER);
      CREATE TABLE IF NOT EXISTS connections(
        id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL, space TEXT NOT NULL CHECK(space IN ('personal','work')));`);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('memories') WHERE name='space'",
        )
        .get()
    )
      db.exec(
        "ALTER TABLE memories ADD COLUMN space TEXT CHECK(space IN ('personal','work'))",
      );
    migrate(db);
    db.exec("COMMIT");
  } catch (error) {
    db.close();
    throw error;
  }
  const owner = connection === undefined;
  const scope = owner
    ? "1"
    : "space=(SELECT space FROM connections WHERE token=?)";
  const args = owner ? [] : [connection!];
  const store: Store = {
    async byId(id) {
      return row(
        db
          .prepare("select * from memories where id=? and " + scope)
          .get(id, ...args),
      );
    },
    async read(query, limit = -1, space) {
      return db
        .prepare(
          `SELECT * FROM memories WHERE ${scope} AND (? is null or space=?) AND
        instr(lower(title||' '||content||' '||category), lower(?))
        ORDER BY updated DESC,id DESC LIMIT ?`,
        )
        .all(...args, space ?? null, space ?? null, query, limit)
        .map(row);
    },
    async create(
      {
        title,
        content,
        category,
        space,
        memory_key,
        type,
        tags,
        core_override,
        sensitive,
      },
      source,
    ) {
      if (!owner) throw Error();

      return row(
        db
          .prepare(
            `INSERT INTO memories(title,content,category,source,updated,version,memory_key,type,tags,core_override,sensitive,space)
        VALUES (?,?,?,?,?,1,?,?,?,?,?,?) RETURNING *`,
          )
          .get(
            title,
            content,
            category,
            source,
            Date.now(),
            memory_key ?? null,
            type ?? null,
            JSON.stringify(tags ?? []),
            core_override ?? "auto",
            Number(sensitive ?? false),
            space ?? null,
          ),
      );
    },
    async replace(
      { id, version },
      { title, content, category, space, type, tags, core_override },
      source,
    ) {
      if (!owner) throw Error();
      const move = owner && space !== undefined;
      return row(
        db
          .prepare(
            `UPDATE memories SET title=?,content=?,category=?,
        type=coalesce(?,type),tags=coalesce(?,tags),core_override=coalesce(?,core_override),source=?,updated=?,version=version+1${move ? ",space=?" : ""}
        WHERE id=? AND version=? AND ${scope} RETURNING *`,
          )
          .get(
            title,
            content,
            category,
            type ?? null,
            tags ? JSON.stringify(tags) : null,
            core_override ?? null,
            source,
            Date.now(),
            ...(move ? [space!] : []),
            id,
            version,
            ...args,
          ),
      );
    },
    async remove({ id, version }) {
      return transaction(db, () => {
        const deleted = row(
          db
            .prepare(
              "delete from memories where id=? and version=? and " +
                (owner ? "" : "source='MCP' and ") +
                scope +
                " returning *",
            )
            .get(id, version, ...args),
        );
        exclude(db, deleted.content);
        return true;
      });
    },
  };
  return {
    ...store,
    agent: agent(db, connection),
    reviews() {
      if (!owner) throw Error();
      return reviews(db);
    },
    decide(input: unknown) {
      if (!owner) throw Error();
      return decide(db, input);
    },
    close: () => db.close(),
    clearAll() {
      if (!owner) throw Error("Owner access required");
      return transaction(db, () => {
        for (const r of db.prepare("select content from memories").all())
          exclude(db, String(r.content));
        db.exec("delete from drafts");
        return db.prepare("DELETE FROM memories").run().changes;
      });
    },
    connections(input?: unknown) {
      if (!owner) throw Error();
      let token;
      if (input !== undefined) {
        const op = change.parse(input);
        if (op.action === "create") {
          token = randomUUID();
          db.prepare(
            "INSERT INTO connections(token,name,space) VALUES(?,?,?)",
          ).run(token, op.name, op.space);
        } else if (op.action === "consent") {
          db.prepare(
            "update connections set allow_import=?,completed=case when ? then 0 else completed end where id=?",
          ).run(Number(op.allow), Number(op.reset ?? false), op.id);
        } else if (op.action === "remove") {
          db.prepare("DELETE FROM connections WHERE id=?").run(op.id);
        } else {
          db.prepare(
            "UPDATE connections SET space=?,completed=0,allow_import=0,last_migration=null WHERE id=?",
          ).run(op.space, op.id);
        }
      }
      return {
        token,
        items: db
          .prepare(
            "SELECT id,name,space,allow_import,completed,last_migration FROM connections ORDER BY id",
          )
          .all()
          .map((r) => ({
            id: r.id,
            name: r.name,
            space: r.space,
            allowImport: !!r.allow_import,
            migration: r.last_migration
              ? JSON.parse(String(r.last_migration))
              : undefined,
            completed: r.completed ? [r.space] : [],
          })),
      };
    },
  };
}
