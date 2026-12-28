import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { fields } from "../../memory-core";
import {
  metadata,
  credential,
  normalized,
  textOf,
  sensitiveText,
} from "../../memory-core/engine";

const factSchema = z.object({
  ...fields,
  ...metadata,
  portable: z.boolean().optional(),
  space: z.enum(["personal", "work"]).optional(),
  sensitive: z.boolean().optional(),
  kind: z.enum(["fact", "status"]).optional(),
  as_of: z.string().date().optional(),
  id: z.number().int().optional(),
  version: z.number().int().optional(),
  operation: z.enum(["merge", "update", "conflict"]).optional(),
});
const fingerprint = (s: string) =>
  createHash("sha256").update(normalized(s)).digest("hex");
export function migrate(db: DatabaseSync) {
  for (const [table, columns] of Object.entries({
    memories: {
      memory_key: "text",
      type: "text",
      tags: "text default '[]'",
      sensitive: "integer default 0",
      core_override: "text default 'auto'",
    },
    connections: {
      allow_import: "integer default 0",
      completed: "integer default 0",
      last_migration: "text",
    },
  })) {
    const current = db
      .prepare("pragma table_info(" + table + ")")
      .all()
      .map((r) => r.name);
    for (const [key, sql] of Object.entries(columns))
      if (!current.includes(key))
        db.exec("alter table " + table + " add column " + key + " " + sql);
  }
  db.exec(`
  create unique index if not exists topic_idx on memories(space,lower(memory_key)) where memory_key is not null;
  create table if not exists drafts(id text primary key,client_id text,space text,title text,content text,category text,
    sensitive integer,original integer,operation text,memory_key text,type text,tags text,portable integer default 0);
  create table if not exists exclusions(key text primary key);
  create table if not exists observations(memory_id integer,client_id integer, primary key(memory_id,client_id));
  create trigger if not exists clean_drafts after delete on memories begin
    delete from drafts where original=old.id;
    delete from observations where memory_id=old.id;
  end;`);
}
export function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec("begin immediate");
  try {
    const result = run();
    db.exec("commit");
    return result;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}
export function exclude(db: DatabaseSync, content: string) {
  db.prepare("insert or ignore into exclusions values(?)").run(
    fingerprint(content),
  );
}
export function agent(db: DatabaseSync, token?: string) {
  function connection() {
    const row = db
      .prepare("select * from connections where token=?")
      .get(token ?? "");
    if (!row) throw Error("Unauthorized");
    return {
      space: String(row.space),
      id: Number(row.id),
      name: String(row.name),
      allow: !!row.allow_import,
      completed: !!row.completed,
    };
  }
  function submit(raw: unknown, initial = false, migration = false) {
    const c = connection();
    const f = factSchema.parse(raw);
    const portable = c.space === "work" && f.portable === true;
    if (portable && f.id != null) throw Error("New suggestions only");
    if ((f.space && f.space !== c.space) || (initial && f.id != null))
      throw Error("Unauthorized");
    if (f.kind === "status") {
      if (!f.as_of) throw Error("Missing date");
      f.content = "截至 " + f.as_of + "，" + f.content;
    }
    if (
      credential(textOf(f)) ||
      db
        .prepare("select 1 from exclusions where key=?")
        .get(fingerprint(f.content))
    )
      return "blocked";
    const list = db
      .prepare("select * from memories where space=? order by updated desc")
      .all(c.space);
    const prior =
      f.id == null
        ? list.find((r) =>
            f.memory_key && r.memory_key
              ? r.memory_key === f.memory_key
              : String(r.title).toLowerCase() === f.title.toLowerCase(),
          )
        : list.find((r) => r.id === f.id);
    if (f.id != null && (!prior || prior.version !== f.version))
      throw Error("Stale");
    const topic = prior?.memory_key ?? f.memory_key ?? null;
    const title = String(prior?.title ?? f.title);
    const type =
      f.type ?? prior?.type ?? (f.kind === "status" ? "working" : null);
    if (migration && prior)
      f.operation =
        f.kind !== "status" && f.content.includes(String(prior.content))
          ? "merge"
          : "conflict";
    const tags =
      f.operation === "merge"
        ? JSON.stringify(
            [
              ...new Set([
                ...JSON.parse(String(prior?.tags ?? "[]")),
                ...(f.tags ?? []),
              ]),
            ].slice(0, 12),
          )
        : f.tags
          ? JSON.stringify(f.tags)
          : (prior?.tags ?? "[]");
    const sameTopic = (r: (typeof list)[number]) =>
      !topic || !r.memory_key || r.memory_key === topic;
    const same = (r: (typeof list)[number]) =>
      (migration || sameTopic(r)) &&
      normalized(String(r.content)) === normalized(f.content);
    const duplicate = list.find(same);
    const drafts = db
      .prepare("select * from drafts where space=?")
      .all(c.space);
    if (duplicate)
      db.prepare("insert or ignore into observations values(?,?)").run(
        duplicate.id,
        c.id,
      );
    if (duplicate || drafts.some(same)) return "duplicate";
    const marked =
      !!f.sensitive || sensitiveText(textOf(f)) || !!prior?.sensitive;
    const date = String(prior?.content).match(
      /^截至 (\d{4}-\d{2}-\d{2})，/u,
    )?.[1];
    if (
      !initial &&
      !marked &&
      f.id != null &&
      f.operation === "update" &&
      prior?.source === "MCP" &&
      prior.type === "working" &&
      f.kind === "status" &&
      date &&
      f.as_of &&
      date < f.as_of &&
      !drafts.some((d) => d.original === prior.id)
    ) {
      db.prepare(
        "update memories set content=?,tags=?,updated=?,version=version+1 where id=?",
      ).run(f.content, tags, Date.now(), prior.id);
      db.prepare("insert or ignore into observations values(?,?)").run(
        prior.id,
        c.id,
      );
      return "updated";
    }
    if (
      initial ||
      portable ||
      marked ||
      prior ||
      drafts.some(
        (r) =>
          sameTopic(r) &&
          ((topic && r.memory_key === topic) || r.title === title),
      )
    ) {
      db.prepare("insert into drafts values(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        randomUUID(),
        String(c.id),
        c.space,
        title,
        f.content,
        f.category,
        Number(marked),
        prior?.id ?? null,
        prior ? (f.operation ?? "conflict") : "add",
        topic,
        type,
        tags,
        Number(portable && !prior),
      );
      if (migration) {
        if (prior) return f.operation === "merge" ? "merge" : "conflict";
        return drafts.some((r) =>
          topic && r.memory_key
            ? r.memory_key === topic
            : String(r.title).toLowerCase() === title.toLowerCase(),
        )
          ? "conflict"
          : "new";
      }
      return "pending_approval";
    }
    const added = db
      .prepare(
        "insert into memories(title,content,category,source,updated,version,space,memory_key,type,tags) values(?,?,?,?,?,1,?,?,?,?)",
      )
      .run(
        title,
        f.content,
        f.category,
        "MCP",
        Date.now(),
        c.space,
        topic,
        type,
        tags,
      );
    db.prepare("insert into observations values(?,?)").run(
      added.lastInsertRowid,
      c.id,
    );
    return "saved";
  }
  return {
    async status() {
      const c = connection();
      return {
        spaces: [c.space],
        import_allowed: c.allow,
        completed_spaces: c.completed ? [c.space] : [],
        remaining: c.completed ? 0 : 8,
        review_required: true,
      };
    },
    async capture(raw: unknown) {
      return transaction(db, () => ({ status: submit(raw) }));
    },
    async migrateBatch(entries: unknown[]) {
      return transaction(db, () => {
        const c = connection();
        if (!c.allow || !entries.length || entries.length > 20)
          throw Error("Denied");
        const summary = {
          status: "submitted",
          received: entries.length,
          duplicates: 0,
          blocked: 0,
          new: 0,
          merge: 0,
          conflict: 0,
          queued: 0,
        };
        for (const entry of entries) {
          const outcome =
            entry === null ? "blocked" : submit(entry, true, true);
          if (outcome === "duplicate") summary.duplicates++;
          else if (outcome === "blocked") summary.blocked++;
          else if (
            outcome === "new" ||
            outcome === "merge" ||
            outcome === "conflict"
          ) {
            summary[outcome]++;
            summary.queued++;
          } else throw Error("Review required");
        }
        db.prepare("update connections set last_migration=? where id=?").run(
          JSON.stringify(summary),
          c.id,
        );
        return summary;
      });
    },
    async importBatch(target: string, entries: unknown[]) {
      return transaction(db, () => {
        const c = connection();
        if (
          !c.allow ||
          target !== c.space ||
          !entries.length ||
          entries.length > 8
        )
          throw Error("Denied");
        if (c.completed) return { status: "already_submitted", queued: 0 };
        const queued = entries.filter(
          (e) => submit(e, true) === "pending_approval",
        ).length;
        db.prepare("update connections set completed=1 where id=?").run(c.id);
        return { status: "submitted", queued, remaining: 0 };
      });
    },
  };
}
export function reviews(db: DatabaseSync) {
  return db
    .prepare("select * from drafts order by sensitive,rowid")
    .all()
    .map((d) => ({
      ...d,
      tags: JSON.parse(String(d.tags ?? "[]")),
      id: String(d.id),
      original: d.original == null ? null : String(d.original),
      sensitive: !!d.sensitive,
    }));
}
export function decide(db: DatabaseSync, input: unknown) {
  const args = z
    .object({
      review_id: z.string().uuid(),
      decision: z.enum(["keep", "reject", "personal"]),
      edited: z.string().trim().min(1).max(12000).nullable(),
      seen_id: z.string().nullable(),
      seen_version: z.number().nullable(),
    })
    .parse(input);
  return transaction(db, () => {
    const d = db.prepare("select * from drafts where id=?").get(args.review_id);
    if (!d) throw Error();
    if (args.decision === "reject") exclude(db, String(d.content));
    else {
      const body = args.edited ?? String(d.content);
      if (credential(body)) throw Error();
      if (args.decision === "personal") {
        if (!d.portable || d.original != null || d.space !== "work")
          throw Error();
        d.space = "personal";
        if (
          db
            .prepare("select content from memories where space='personal'")
            .all()
            .some((row) => normalized(String(row.content)) === normalized(body))
        ) {
          db.prepare("delete from drafts where id=?").run(d.id);
          return true;
        }
      }
      const existing =
        d.original != null
          ? db
              .prepare("select * from memories where space=? and id=?")
              .get(d.space, d.original)
          : db
              .prepare(
                "select * from memories where space=? and case when ? is not null and memory_key is not null then memory_key=? else lower(title)=lower(?) end order by updated desc limit 1",
              )
              .get(d.space, d.memory_key, d.memory_key, d.title);
      if (
        (existing ? String(existing.id) : null) !== args.seen_id ||
        (existing?.version ?? null) !== args.seen_version ||
        (!existing && d.original != null)
      )
        throw Error("Stale");
      const params = [
        d.title,
        body,
        d.category,
        "手动编辑",
        Date.now(),
        d.space,
        d.memory_key,
        d.type,
        d.tags,
        Number(!!d.sensitive || sensitiveText(body)),
      ];
      const saved = existing
        ? db
            .prepare(
              "update memories set title=?,content=?,category=?,source=?,updated=?,space=?,memory_key=?,type=?,tags=?,sensitive=?,version=version+1 where id=? returning id",
            )
            .get(...params, existing.id)
        : db
            .prepare(
              "insert into memories(title,content,category,source,updated,space,memory_key,type,tags,sensitive,version) values(?,?,?,?,?,?,?,?,?,?,1) returning id",
            )
            .get(...params);
      db.prepare("insert or ignore into observations values(?,?)").run(
        saved!.id,
        d.client_id,
      );
    }
    db.prepare("delete from drafts where id=?").run(d.id);
    return true;
  });
}
