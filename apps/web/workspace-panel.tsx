"use client";
import { useState, useEffect } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Index, Grant } from "../../packages/file-core";

type Data = Index & { grants: Grant[] };
export function WorkspacePanel({
  db,
  agents,
}: {
  db: SupabaseClient;
  agents: { id: string | number; name: string; active?: boolean }[];
}) {
  const [data, set] = useState<Data>();
  const [message, notify] = useState("");
  const [busy, wait] = useState(false);
  const [preview, compare] = useState<{
    id: string;
    version: string;
    content: string;
  }>();
  async function call(body: Record<string, unknown>) {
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
  async function run(body?: Record<string, unknown>) {
    wait(true);
    notify("");
    try {
      if (body) {
        const value = await call(body);
        if (body.decision === "preview") {
          compare({ ...value, id: body.id });
          return;
        }
      }
      compare(undefined);
      set(await call({ action: "list" }));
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
      <p>新助手默认没有文件夹权限。挂载只提供入口，仍需单独授权 Memory。</p>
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
          {data.folders.map((folder) => (
            <details key={folder.id}>
              <summary>
                {folder.name} ·{" "}
                {data.grants.filter((g) => g.folder_id === folder.id).length}{" "}
                个助手
              </summary>
              {folder.id !== "memory" && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!folder.mounted}
                    onChange={(e) =>
                      run({
                        action: "mount",
                        folder: folder.id,
                        enabled: e.target.checked,
                      })
                    }
                  />
                  挂载我的记忆
                </label>
              )}
              {agents.map((agent) => (
                <label
                  key={agent.id}
                  className={agent.active ? "connection-hit" : undefined}
                >
                  <span>
                    {agent.name}
                    {agent.active && (
                      <strong className="identified">最近使用</strong>
                    )}
                  </span>
                  <select
                    value={
                      data.grants.find(
                        (g) =>
                          g.client_id === agent.id && g.folder_id === folder.id,
                      )?.permission ?? "none"
                    }
                    onChange={(e) =>
                      run({
                        action: "grant",
                        client: agent.id,
                        folder: folder.id,
                        permission: e.target.value,
                      })
                    }
                  >
                    <option value="none">无权限</option>
                    <option value="read">只读</option>
                    <option value="write">读写</option>
                  </select>
                </label>
              ))}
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
                    {f.name} · 仅自己可见
                  </label>
                ))}
            </details>
          ))}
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
