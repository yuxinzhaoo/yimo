"use client";
import { useState, useEffect } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Index, Grant } from "../../packages/file-core";

type Data = Index & { grants: Grant[] };
async function request(db: SupabaseClient, body: Record<string, unknown>) {
  const user = (await db.auth.getSession()).data.session;
  if (!user) throw Error("请重新登录");
  const r = await fetch("/api/workspace", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + user.access_token,
    },
    body: JSON.stringify(body),
  });
  const result = await r.json();
  if (!r.ok) throw Error(result.error || "请重新登录");
  return result;
}

export async function shareSelection(
  db: SupabaseClient,
  client: string,
  form: FormData,
) {
  const selections = form
    .getAll("share")
    .map((id) => ({
      folder: String(id),
      permission: form.get("access-" + id),
    }));
  if (selections.length)
    await request(db, { action: "share", client, selections });
}

export function FolderPicker({
  db,
  client,
}: {
  db: SupabaseClient;
  client?: string;
}) {
  const [folders, set] = useState<Data>();
  const [error, notify] = useState("");
  const [selected, choose] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    request(db, { action: "list" })
      .then((value) => {
        if (live) set(value);
      })
      .catch((e) => {
        if (live) notify(e.message);
      });
    return () => {
      live = false;
    };
  }, [db, client]);
  const existing = folders?.grants.filter((g) => g.client_id === client) ?? [];
  return (
    <fieldset className="share-picker">
      <legend>共享哪些文件夹？</legend>
      {folders?.folders.map((f) => {
        const current = existing.find((g) => g.folder_id === f.id);
        const title = f.id === "memory" ? "我的记忆" : f.name;
        const checked = selected.includes(f.id);
        return (
          <div className="share-row" key={f.id}>
            <label>
              <input
                type="checkbox"
                name="share"
                value={f.id}
                disabled={!!current}
                checked={!!current || checked}
                onChange={(e) =>
                  choose(
                    e.target.checked
                      ? [...selected, f.id]
                      : selected.filter((id) => id !== f.id),
                  )
                }
              />
              {title}
            </label>
            {current ? (
              <small>
                已共享 · {current.permission === "write" ? "可读写" : "仅查看"}
              </small>
            ) : (
              checked && (
                <select
                  name={"access-" + f.id}
                  aria-label={title + "访问权限"}
                  defaultValue="read"
                >
                  <option value="read">仅查看</option>
                  <option value="write">可读写</option>
                </select>
              )
            )}
          </div>
        );
      })}
      <small role="status">
        {error
          ? error + " 可先连接，稍后在工作空间分享。"
          : !folders
            ? "正在读取文件夹…"
            : existing.length
              ? "已有权限保持不变，可在工作空间调整。"
              : !selected.length
                ? "不选择也能连接，助手暂时看不到任何文件。"
                : "可读写允许修改普通文件和移入回收站。记忆变更仍需你审核。"}
      </small>
    </fieldset>
  );
}

export function WorkspacePanel({
  db,
  agents,
}: {
  db: SupabaseClient;
  agents: {
    id: string | number;
    name: string;
    active?: boolean;
    unified?: boolean;
  }[];
}) {
  const [data, set] = useState<Data>();
  const [message, notify] = useState("");
  const [busy, wait] = useState(false);
  const [preview, compare] = useState<{
    id: string;
    version: string;
    content: string;
  }>();
  async function run(body?: Record<string, unknown>) {
    wait(true);
    notify("");
    try {
      if (body) {
        const value = await request(db, body);
        if (body.decision === "preview") {
          compare({ ...value, id: body.id });
          return;
        }
      }
      compare(undefined);
      set(await request(db, { action: "list" }));
    } catch (e) {
      notify(e instanceof Error ? e.message : "加载失败，请刷新");
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    void run();
  }, []);
  return (
    <section className="workspace">
      <h2>工作空间</h2>
      <p>选择文件夹，添加可以访问它的助手。项目和我的记忆分别共享。</p>
      <button disabled={busy} onClick={() => run()}>
        刷新
      </button>
      {message && <p role="alert">{message}</p>}
      {data && (
        <fieldset disabled={busy}>
          <form
            onSubmit={(ev) => {
              ev.preventDefault();
              const name = new FormData(ev.currentTarget).get("name");
              void run({ action: "create", name });
            }}
          >
            <input
              name="name"
              required
              maxLength={120}
              placeholder="项目名称"
              aria-label="项目名称"
            />
            <button className="on">创建项目</button>
          </form>
          {data.folders.map((folder) => {
            const title = folder.id === "memory" ? "我的记忆" : folder.name;
            const grants = data.grants.filter((g) => g.folder_id === folder.id);
            const available = agents.filter(
              (a) => !grants.some((g) => g.client_id === a.id),
            );
            const grant = (client: string, permission: string) =>
              run({ action: "grant", folder: folder.id, client, permission });
            const locks = data.files.filter(
              (f) => f.folder === folder.id && !f.trashed && f.locked,
            ).length;
            return (
              <details key={folder.id} open>
                <summary>
                  {title} ·{" "}
                  {grants.length
                    ? grants.length + " 个助手可访问"
                    : "仅你自己可以访问"}
                  {locks > 0 && " · " + locks + " 个文件已锁定"}
                </summary>
                {grants.map((g) => {
                  const agent = agents.find((a) => a.id === g.client_id);
                  return (
                    <label
                      key={g.client_id}
                      className={agent?.active ? "connection-hit" : undefined}
                    >
                      <span>
                        {agent?.name ?? "连接 " + g.client_id.slice(0, 8)}{" "}
                        {agent?.active && <small>最近使用</small>}
                      </span>
                      <select
                        value={g.permission}
                        onChange={(e) => grant(g.client_id, e.target.value)}
                      >
                        <option value="read">仅查看</option>
                        <option value="write">可读写</option>
                        <option value="none">移除访问权限</option>
                      </select>
                    </label>
                  );
                })}
                {available.length > 0 ? (
                  <details key={grants.length}>
                    <summary>
                      ＋ {grants.length ? "添加助手" : "分享给助手"}
                    </summary>
                    <form
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        const form = new FormData(ev.currentTarget);
                        void grant(
                          String(form.get("client")),
                          String(form.get("permission")),
                        );
                      }}
                    >
                      <select
                        required
                        name="client"
                        aria-label={"分享" + title + "给"}
                        defaultValue=""
                      >
                        <option value="" disabled>
                          选择助手
                        </option>
                        {available.map((a) => {
                          const legacy = folder.id === "memory" && !a.unified;
                          return (
                            <option key={a.id} disabled={legacy} value={a.id}>
                              {a.name}
                              {legacy ? "（需重新连接）" : ""}
                            </option>
                          );
                        })}
                      </select>
                      <select name="permission" aria-label="访问权限">
                        <option value="read">仅查看</option>
                        <option value="write">可读写</option>
                      </select>
                      <button className="on">确认分享</button>
                    </form>
                  </details>
                ) : (
                  !agents.length && <p>请先在上方连接新助手。</p>
                )}
                <details>
                  <summary>高级设置 · 文件锁定</summary>
                  <small>
                    锁定后，所有助手都无法通过 Yimo
                    访问该文件。解锁后恢复文件夹的共享权限。
                  </small>
                  {data.files
                    .filter((f) => f.folder === folder.id && !f.trashed)
                    .map((f) => (
                      <label key={f.id}>
                        <input
                          type="checkbox"
                          checked={!!f.locked}
                          onChange={(e) =>
                            run({
                              action: "lock",
                              id: f.id,
                              enabled: e.target.checked,
                            })
                          }
                        />
                        {f.locked ? "已锁定" : "锁定文件"} · {f.name}
                      </label>
                    ))}
                </details>
              </details>
            );
          })}
          <h3>待审核 · {data.requests.length}</h3>
          {data.requests.map((p) => {
            const f = data.files.find((f) => f.id === p.file);
            const folder = data.folders.find((d) => d.id === f?.folder);
            const review = (decision: string) =>
              run({
                action: "review",
                id: p.id,
                decision,
                version: preview?.id === p.id ? preview.version : undefined,
              });
            return (
              <article key={p.id}>
                <strong>
                  {agents.find((a) => a.id === p.client)?.name ?? "助手"} ·{" "}
                  {
                    {
                      folder: "申请创建项目",
                      readme: "申请修改规则",
                      conflict: "写入冲突",
                      trash: "删除冲突",
                    }[p.kind]
                  }{" "}
                  · {folder?.name} {p.name}
                </strong>
                {p.file && (
                  <button onClick={() => review("preview")}>
                    查看当前版本
                  </button>
                )}
                {preview?.id === p.id && (
                  <>
                    <p>当前版本 {preview.version}</p>
                    <pre>{preview.content}</pre>
                  </>
                )}
                {p.content !== undefined && (
                  <>
                    <p>助手提议 · 基于版本 {p.version}</p>
                    <pre>{p.content}</pre>
                  </>
                )}
                <button
                  className="on"
                  disabled={!!p.file && preview?.id !== p.id}
                  onClick={() => review("accept")}
                >
                  {p.kind === "folder"
                    ? "创建（不自动授权）"
                    : p.kind === "trash"
                      ? "移入回收站"
                      : "采用提议"}
                </button>
                <button onClick={() => review("reject")}>拒绝</button>
              </article>
            );
          })}
          <details>
            <summary>回收站</summary>
            {data.files
              .filter((f) => f.trashed)
              .map((f) => (
                <p key={f.id}>
                  {data.folders.find((d) => d.id === f.folder)?.name} / {f.name}{" "}
                  <button onClick={() => run({ action: "restore", id: f.id })}>
                    恢复
                  </button>
                </p>
              ))}
          </details>
        </fieldset>
      )}
    </section>
  );
}
