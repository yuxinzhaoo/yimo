import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { url, local } from "./config";
import { owner } from "./drive";
import {
  unseal,
  seal,
  Changed,
  Reconnect,
} from "../../packages/storage/drive/client";
import { driveFiles } from "../../packages/storage/drive/files";
import {
  workspace,
  requireAccess,
  Denied,
  SyncRequired,
  name,
  type Grant,
  type Index,
  type Run,
  type Proposal,
} from "../../packages/file-core";

import { externalEdits } from "../../packages/storage/drive/document";
import {
  migrate,
  snapshot,
  type LegacyRow,
} from "../../packages/storage/drive/migration";
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({
    action: z.literal("share"),
    client: z.string().min(1),
    selections: z
      .array(
        z.object({ folder: z.string(), permission: z.enum(["read", "write"]) }),
      )
      .min(1),
  }),
  z.object({
    action: z.enum(["migration_status", "migrate", "sync", "compare"]),
  }),
  z.object({
    action: z.literal("resolve"),
    generation: z.number().int(),
    version: z.string().min(1),
  }),
  z.object({ action: z.literal("create"), name }),
  z.object({
    action: z.literal("grant"),
    client: z.string().min(1),
    folder: z.string(),
    permission: z.enum(["read", "write", "none"]),
  }),
  z.object({
    action: z.literal("mount"),
    folder: z.string(),
    enabled: z.boolean(),
  }),
  z.object({ action: z.literal("lock"), id: z.string(), enabled: z.boolean() }),
  z.object({ action: z.literal("restore"), id: z.string() }),
  z.object({
    action: z.literal("review"),
    id: z.string().uuid(),
    decision: z.enum(["preview", "accept", "reject"]),
    version: z.string().optional(),
  }),
]);
type Action = z.infer<typeof command>;
class Offline extends Error {}
class Busy extends Error {}
function service() {
  if (local || !url || !process.env.YIMO_SUPABASE_SECRET_KEY)
    throw new Offline();
  return createClient(url, process.env.YIMO_SUPABASE_SECRET_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}
type Principal = { uid: string; cid: string };
type Resolve = () => Promise<Principal>;
export function fileRunner(resolve: Resolve) {
  const document = async () => {
    const { uid, cid } = await resolve();
    requireAccess(uid && cid);
    const result = await manage(uid, { action: "sync" }, { resolve, cid });
    const doc = z.object({ content: z.string(), version: z.string() }).safeParse(result);
    if (!doc.success) throw new SyncRequired();
    return doc.data;
  };
  const run: Run = async (method, args) => {
    if (method === "read_file" && args.file_id === "memory")
      return { id: "memory", name: "MEMORY.md", ...(await document()) };
    const { uid, cid } = await resolve();
    requireAccess(uid && cid);
    return withWorkspace(uid, ({ engine }) => engine.run(method, args), {
      resolve,
      cid,
    });
  };
  return Object.assign(run, { document });
}
function empty(ids: Record<string, string>): Index {
  return {
    folders: [{ id: "memory", drive: ids.memory, name: "Memory" }],
    files: [
      {
        folder: "memory",
        name: "README.md",
        drive: ids.rules,
        id: randomUUID(),
      },
      {
        folder: "memory",
        name: "MEMORY.md",
        drive: ids.document,
        id: "memory",
      },
    ],
    requests: [],
    memory_locked: false,
  };
}
type Snapshot = {
  status: string;
  count?: number;
  version?: string;
  sealed?: string;
  generation?: number;
};
type Context = {
  lease: string;
  migration: { state: Snapshot | null; generation: number };
  index: Index;
  engine: ReturnType<typeof workspace>;
  grants: Grant[];
  port: ReturnType<typeof driveFiles>;
  root: string;
  db: ReturnType<typeof service>;
};
async function withWorkspace(
  uid: string,
  task: (c: Context) => Promise<unknown>,
  agent?: { resolve: Resolve; cid: string },
) {
  const db = service();
  const connection = async () => {
    const r = await db
      .from("drive_connections")
      .select("sealed_connection")
      .eq("user_id", uid)
      .maybeSingle();
    if (r.error) throw r.error;
    if (!r.data?.sealed_connection) throw new Reconnect();
    return r.data.sealed_connection as string;
  };
  const encrypted = await connection();
  const { refresh, ids } = unseal("drive:" + uid, encrypted);
  const root = ids.root as string;
  const table = () => db.from("workspace_index");
  const lease = randomUUID();
  const now = Date.now();
  const seed = await table().upsert(
    { user_id: uid, root_id: root, ...empty(ids) },
    { onConflict: "user_id", ignoreDuplicates: true },
  );
  if (seed.error) throw seed.error;
  const { data, error } = await table()
    .update({ lease, until_at: new Date(now + 120000).toISOString() })
    .eq("user_id", uid)
    .or("lease.is.null,until_at.lt." + new Date(now).toISOString())
    .select("*")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Busy();
  const locked = () =>
    table()
      .update({ lease: null, until_at: null })
      .eq("user_id", uid)
      .eq("lease", lease);
  let done = false;
  try {
    if (data.root_id !== root) throw new Changed();
    const { folders, files, requests, memory_locked } = data as Index;
    const index: Index = {
      folders,
      files,
      requests: requests.map((p) => ({
        ...p,
        content: p.content
          ? unseal("proposal:" + uid + ":" + p.id, p.content)
          : undefined,
      })),
      memory_locked,
    };
    let unified = false;
    const current = async () => {
      if (Date.now() - now > 105000 || (await connection()) !== encrypted)
        throw new Denied();
      if (agent) {
        const who = await agent.resolve();
        requireAccess(who.uid === uid && who.cid === agent.cid);
        const c = await db
          .from("agent_connections")
          .select("client_id,space")
          .eq("user_id", uid)
          .eq("client_id", agent.cid)
          .single();
        requireAccess(!c.error && c.data);
        unified = c.data.space === "both";
      }
    };
    await current();
    const g = await db
      .from("folder_grants")
      .select("client_id,folder_id,permission")
      .eq("user_id", uid)
      .eq("root_id", root);
    if (g.error) throw g.error;
    const grants = (g.data as Grant[]).filter(
      (x) => !agent || unified || x.folder_id !== "memory",
    );
    const port = driveFiles(refresh, root, current);
    const engine = workspace(index, grants, port, root, agent?.cid);
    const migration = {
      generation: data.generation as number,
      state: data.memory_snapshot as Snapshot | null,
    };
    const value = await task({
      lease,
      migration,
      index,
      engine,
      grants,
      port,
      root,
      db,
    });
    const updated = await table()
      .update({
        ...index,
        memory_snapshot: migration.state,
        requests: index.requests.map((p) => ({
          ...p,
          content:
            p.content === undefined
              ? undefined
              : seal("proposal:" + uid + ":" + p.id, p.content),
        })),
        lease: null,
        until_at: null,
      })
      .eq("user_id", uid)
      .eq("lease", lease)
      .select("user_id")
      .single();
    if (updated.error) throw updated.error;
    done = true;
    return value;
  } finally {
    if (!done) await locked();
  }
}
async function manage(
  uid: string,
  a: Action,
  agent?: { resolve: Resolve; cid: string },
) {
  return withWorkspace(
    uid,
    async ({ db, root, index, engine, port, grants, migration, lease }) => {
      switch (a.action) {
        case "sync":
        case "compare":
        case "resolve":
        case "migration_status":
        case "migrate": {
          if (agent) engine.entry("memory");
          const previous = migration.state;
          const context = "memory:" + uid + ":" + root;
          let generation = migration.generation;
          const baseline =
            previous?.sealed && previous.version
              ? {
                  content: unseal(context, previous.sealed) as string,
                  version: previous.version,
                }
              : undefined;
          const status =
            previous?.status === "copied" && previous.generation !== generation
              ? "dirty"
              : (previous?.status ?? "pending");
          if (
            a.action === "migration_status" ||
            (a.action === "sync" && (!baseline || status === "conflict"))
          )
            return { status, count: previous?.count };
          const file = engine.entry("memory"),
            parent = engine.folder("memory").drive;
          async function cache(edits: unknown[] = []): Promise<LegacyRow[]> {
            const { data, error } = await db.rpc("drive_cache", {
              actor: uid,
              ticket: lease,
              expected_generation: generation,
              edits,
            });
            if (error || !Array.isArray(data?.rows)) throw new Changed();
            generation = data.generation;
            return data.rows;
          }
          const read = () => port.read(parent, file);
          let first = await port.read(parent, file, baseline);
          if (
            a.action === "sync" &&
            status === "copied" &&
            baseline &&
            first.version === baseline.version &&
            first.content === baseline.content
          ) {
            if (agent) {
              await port.check();
              return { content: first.content, version: first.version };
            }
            return { status, count: previous?.count };
          }
          if (
            baseline &&
            first.content !== baseline.content &&
            a.action !== "resolve" &&
            a.action !== "compare"
          ) {
            const rows = await cache();
            const plan = snapshot(rows);
            if (plan.status !== "ready" || plan.content !== first.content) {
              const edits = first.ownerEdit
                ? externalEdits(baseline.content, first.content, rows)
                : null;
              if (!edits?.length) {
                migration.state = { ...previous, status: "conflict" };
                return { status: "conflict" };
              }
              await port.check();
              const verified = await read();
              if (
                !verified.ownerEdit ||
                verified.version !== first.version ||
                verified.content !== first.content
              )
                throw new Changed();
              try {
                await cache(edits);
              } catch {
                migration.state = { ...previous, status: "conflict" };
                return { status: "conflict" };
              }
              const again = await read();
              if (
                again.version !== first.version ||
                again.content !== first.content
              ) {
                migration.state = { ...previous, status: "conflict" };
                return { status: "conflict" };
              }
              first = again;
            }
          }
          let initial = true;
          const io = {
            source: () => cache(),
            read: async () => {
              if (initial) {
                initial = false;
                return first;
              }
              return read();
            },
            write: async (v: string, text: string) => {
              const live = await db
                .from("workspace_index")
                .select("generation")
                .eq("user_id", uid)
                .single();
              if (live.error || live.data?.generation !== generation)
                return { version: v, conflict: true };
              return port.write(parent, file, v, text);
            },
          };
          let base = baseline;
          if (a.action === "compare" || a.action === "resolve") {
            requireAccess(status === "conflict");
            const doc = first;
            const plan = snapshot(await io.source());
            if (plan.status !== "ready") return { status: plan.status };
            if (a.action === "compare")
              return {
                status,
                remote: doc.content,
                proposed: plan.content,
                version: doc.version,
                generation,
              };
            if (
              a.action !== "resolve" ||
              doc.version !== a.version ||
              generation !== a.generation
            )
              throw new Changed();
            base = doc;
          }
          const result = await migrate(io, base);
          if (result.status !== "copied") {
            migration.state = { ...previous, status: result.status };
            return { status: result.status };
          }
          const { content, ...summary } = result;
          migration.state = {
            ...summary,
            generation,
            sealed: seal("memory:" + uid + ":" + root, content),
          };
          if (agent) {
            await port.check();
            return { content, version: result.version };
          }
          return summary;
        }
        case "list":
          return {
            folders: index.folders.map(({ drive, ...f }) => f),
            files: index.files.map(({ drive, ...f }) => f),
            grants,
            requests: index.requests,
            memory_locked: index.memory_locked,
          };
        case "create":
          await engine.createProject(a.name);
          break;
        case "share": {
          const c = await db
            .from("agent_connections")
            .select("space")
            .eq("user_id", uid)
            .eq("client_id", a.client)
            .single();
          requireAccess(c.data?.space === "both");
          const rows = a.selections.map(({ folder, permission }) => {
            engine.folder(folder);
            return {
              user_id: uid,
              root_id: root,
              client_id: a.client,
              folder_id: folder,
              permission,
            };
          });
          const r = await db.from("folder_grants").insert(rows);
          if (r.error) throw r.error;
          break;
        }
        case "grant": {
          engine.folder(a.folder);
          if (a.folder === "memory" && a.permission !== "none") {
            const c = await db
              .from("agent_connections")
              .select("space")
              .eq("user_id", uid)
              .eq("client_id", a.client)
              .single();
            requireAccess(c.data?.space === "both");
          }
          const row = {
            user_id: uid,
            root_id: root,
            client_id: a.client,
            folder_id: a.folder,
          };
          const table = db.from("folder_grants");
          const r =
            a.permission === "none"
              ? await table.delete().match(row)
              : await table.upsert({ ...row, permission: a.permission });
          if (r.error) throw r.error;
          break;
        }
        case "mount": {
          requireAccess(a.folder !== "memory");
          engine.folder(a.folder).mounted = a.enabled;
          break;
        }
        case "lock": {
          engine.entry(a.id).locked = a.enabled;
          if (a.id === "memory") index.memory_locked = a.enabled;
          break;
        }
        case "restore": {
          const f = index.files.find((f) => f.id === a.id && f.trashed);
          requireAccess(f);
          await port.restore(engine.folder(f.folder).drive, f);
          f.trashed = false;
          break;
        }
        case "review": {
          const p = index.requests.find((r) => r.id === a.id);
          requireAccess(p);
          if (a.decision === "preview" && p.file) {
            const e = engine.entry(p.file);
            return port.read(engine.folder(e.folder).drive, e);
          }
          if (a.decision === "accept") await engine.approve(p, a.version);
          if (a.decision === "reject" || a.decision === "accept")
            index.requests = index.requests.filter((r) => r.id !== p.id);
          break;
        }
      }
      return { ok: true };
    },
    agent,
  );
}
export async function workspaceRequest(req: Request) {
  if (local) return new Response(null, { status: 404 });
  const session = await owner(
    /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "",
  ).catch(() => null);
  if (!session) return new Response(null, { status: 401 });
  try {
    return Response.json(
      await manage(session.uid, command.parse(await req.json())),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const error =
      e instanceof Offline
        ? "工作空间尚未配置服务端数据库密钥。"
        : e instanceof Reconnect
          ? "请先在设置中连接 Google Drive。"
          : e instanceof Busy
            ? "操作进行中，请稍后刷新。"
            : e instanceof Changed
              ? "文件位置或版本已变化，请重新核对。"
              : e instanceof Denied
                ? "请检查名称、权限或锁定状态。"
                : "操作未完成，请检查数据库迁移、网络或文件版本后刷新。";
    return Response.json({ error }, { status: 409 });
  }
}

// Only already migrated workspaces participate. All writes use the same lease
// and version checks as the owner's interactive sync.
export async function syncApproved(uid: string) {
  const db = service();
  const { data, error } = await db
    .from("workspace_index")
    .update({ sync_attempt_at: new Date().toISOString() })
    .eq("user_id", uid)
    .not("memory_snapshot->>sealed", "is", null)
    .select("user_id")
    .maybeSingle();
  if (error) throw error;
  if (!data) return "pending";
  const result = await manage(uid, { action: "sync" });
  return z.object({ status: z.string() }).parse(result).status;
}
export async function syncBatch() {
  const db = service();
  const { data, error } = await db
    .from("workspace_index")
    .select("user_id")
    .not("memory_snapshot->>sealed", "is", null)
    .order("sync_attempt_at", { ascending: true, nullsFirst: true })
    .limit(20);
  if (error || !data) throw Error("Queue unavailable");
  const summary = { synced: 0, paused: 0, retry: 0 };
  const start = Date.now();
  for (const row of data) {
    if (Date.now() - start > 42000) break;
    try {
      if ((await syncApproved(row.user_id)) === "copied") summary.synced++;
      else summary.paused++;
    } catch {
      summary.retry++;
    }
  }
  return summary;
}
