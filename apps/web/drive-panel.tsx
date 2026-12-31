"use client";
import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

const messages: Record<string, string> = {
  busy: "已有连接正在初始化，请稍后刷新。",
  loading: "正在检查连接…",
  disconnected:
    "连接后将在你的云端硬盘创建 Yimo 文件夹，并将已生效的共享记忆复制到 MEMORY.md。仅自己可见和待审核的内容不会复制。",
  connected: "已连接。首次同步后，助手从 MEMORY.md 读取记忆。你可以在未共享的原文件中修改普通条目的文字，请保留标题格式和隐藏编号。",
  missing:
    "浏览器没有带回本次授权信息。请在同一浏览器中重新连接，并在 10 分钟内完成。",
  superseded: "这次请求已处理或被新请求替换，请使用最新打开的授权页。",
  claim: "Yimo 未能在数据库中确认连接请求，尚未开始创建文件。",
  save: "Drive 文件已初始化，但未能确认连接记录是否保存。请刷新查看连接状态。",
  exchange: "Yimo 未能向 Google 换取访问令牌，请检查网络后重新连接。",
  initialize:
    "已获得 Google 授权，但未能初始化 Drive 文件夹。请重新连接，已有文件会保留。",
  expired: "授权请求已过期，请重新连接。",
  cancelled: "已取消授权。",
  reconnect: "Google 授权已失效或不完整，请重新连接。",
  changed: "检测到 Yimo 文件被移动、重命名或移入回收站。请恢复原文件后重试。",
  failed: "暂时无法连接 Google Drive，请检查网络后重试。",
  login: "登录已过期，请重新登录 Yimo。",
  disabled: "此环境尚未启用 Google Drive。",
  database: "连接记录暂不可用，请检查数据库配置。",
  origin: "请在已配置的 Yimo 网址打开设置。",
};
export function DrivePanel({ db }: { db: SupabaseClient }) {
  const [state, set] = useState({ status: "loading", root: "" });
  const [busy, wait] = useState(false);
  const [confirm, ask] = useState(false);
  const [notice, notify] = useState("");
  const [migration, describe] = useState("");
  const [copied, complete] = useState(false);
  const [conflict, flag] = useState(false);
  const [diff, compare] = useState<{
    version: string;
    generation: number;
    remote: string;
    proposed: string;
  }>();
  async function copy(
    start: boolean,
    signal?: AbortSignal,
    action = start ? "migrate" : "migration_status",
  ) {
    wait(true);
    describe(start ? "正在核对记忆和 Drive 文档…" : "正在检查迁移状态…");
    try {
      const session = (await db.auth.getSession()).data.session;
      if (!session) throw Error("请重新登录。");
      const r = await fetch("/api/workspace", {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + session.access_token,
        },
        body: JSON.stringify({
          action,
          ...(action === "resolve"
            ? { version: diff?.version, generation: diff?.generation }
            : {}),
        }),
      });
      const result = await r.json();
      if (signal?.aborted) return;
      if (!r.ok) throw Error(result.error || "请重新登录。");
      complete(result.status === "copied");
      flag(result.status === "conflict");
      compare(
        action === "compare" && result.remote !== undefined
          ? result
          : undefined,
      );
      const notes: Record<string, string> = {
        dirty: "有已确认的记忆等待同步。",
        pending: "首次复制仅包含已生效的共享记忆，保留数据库原件。",
        copied:
          "上次同步成功，共 " + result.count + " 条。可点击下方按钮重新检查。",
        conflict:
          "检测到内容冲突，同步已暂停。请对照两个版本，将想保留的 Drive 内容先补入 Yimo 记忆库。",
        blocked: "有记录可能包含凭证或标识异常，已暂停复制。请先核对记忆库。",
        large: "记忆超出单文件容量，未复制。",
      };
      describe(notes[result.status] || "请稍后重试。");
    } catch (e) {
      if (!signal?.aborted)
        describe(e instanceof Error ? e.message : "迁移状态未知，请稍后重试。");
    } finally {
      if (!signal?.aborted) wait(false);
    }
  }
  async function request(action: string, signal?: AbortSignal) {
    const session = (await db.auth.getSession()).data.session;
    if (!session) return { status: "login" };
    const r = await fetch("/api/drive", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + session.access_token,
      },
      body: JSON.stringify({ action }),
    });
    if (!r.ok) throw Error();
    return r.json();
  }
  useEffect(() => {
    const ctrl = new AbortController();
    const address = new URL(location.href);
    const result = address.searchParams.get("drive");
    if (result && result !== "connected")
      notify(messages[result] || messages.failed);
    if (result) {
      address.searchParams.delete("drive");
      history.replaceState(history.state, "", address);
    }
    request("status", ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) {
          set(data);
          if (data.status === "connected") {
            const start =
              sessionStorage.getItem("yimo-drive-copy") === "requested" &&
              result === "connected";
            sessionStorage.removeItem("yimo-drive-copy");
            void copy(start, ctrl.signal);
          }
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) set({ status: "failed", root: "" });
      });
    return () => ctrl.abort();
  }, [db]);
  async function run(action: string) {
    wait(true);
    notify("");
    ask(false);
    try {
      const data = await request(action);
      if (data.status === "redirect") {
        sessionStorage.setItem("yimo-drive-copy", "requested");
        return location.assign(data.url);
      }
      if (data.status === "failed") notify(messages.failed);
      else set(data);
    } catch {
      notify(messages.failed);
    } finally {
      wait(false);
    }
  }
  const linked = state.status === "connected";
  return (
    <section aria-label="Google Drive">
      <h3>Google Drive</h3>
      <p role="status">{messages[state.status] || messages.failed}</p>
      {linked && (
        <div>
          <p role="status">{migration}</p>
          <button disabled={busy} onClick={() => copy(true)}>
            {copied
              ? "检查并同步"
              : conflict
                ? "重新检查"
                : "同步共享记忆到 Drive"}
          </button>
          {conflict && (
            <button
              disabled={busy}
              onClick={() => copy(false, undefined, "compare")}
            >
              核对两个版本
            </button>
          )}
          {diff && (
            <section>
              <h4>Drive 当前版本</h4>
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {diff.remote}
              </pre>
              <h4>Yimo 将写入的版本</h4>
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {diff.proposed}
              </pre>
              <button disabled={busy} onClick={() => compare(undefined)}>
                暂不处理
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      "确认用上方 Yimo 版本替换 Drive 中的 MEMORY.md？仅在 Drive 里的修改将从当前文档移除。",
                    )
                  )
                    void copy(false, undefined, "resolve");
                }}
              >
                用 Yimo 版本替换 Drive 文档
              </button>
            </section>
          )}
        </div>
      )}
      {notice && <p role="alert">{notice}</p>}
      {linked && (
        <p>
          <a
            href={
              "https://drive.google.com/drive/folders/" +
              encodeURIComponent(state.root)
            }
            target="_blank"
            rel="noreferrer"
          >
            打开 Yimo 文件夹 ↗
          </a>
        </p>
      )}
      {!linked &&
        !["disabled", "database", "origin", "login", "loading"].includes(
          state.status,
        ) && (
          <button className="on" disabled={busy} onClick={() => run("connect")}>
            {state.status === "disconnected" ? "连接 Google Drive" : "重新连接"}
          </button>
        )}
      {(linked || ["reconnect", "failed"].includes(state.status)) &&
        (confirm ? (
          <>
            <p>
              断开后，Yimo 将删除已保存的 Drive 令牌。云端文件会保留，Google
              账号里的应用授权需另行撤销。
            </p>
            <button disabled={busy} onClick={() => run("disconnect")}>
              确认断开
            </button>
            <button onClick={() => ask(false)}>取消</button>
          </>
        ) : (
          <button disabled={busy} onClick={() => ask(true)}>
            断开连接
          </button>
        ))}
    </section>
  );
}

// The durable generation counter survives closed tabs and interrupted requests.
export function DriveSync({
  db,
  revision,
}: {
  db: SupabaseClient;
  revision: string;
}) {
  const [message, tell] = useState("");
  useEffect(() => {
    let stopped = false,
      timer: ReturnType<typeof setTimeout>,
      attempt = 0;
    async function run() {
      if (stopped) return;
      let delay = 120000;
      try {
        const session = (await db.auth.getSession()).data.session;
        if (!session || stopped) return;
        const { data, error } = await db.rpc("memory_sync_ready");
        if (error) throw error;
        if (!data || stopped) return;
        const response = await fetch("/api/workspace", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + session.access_token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "sync" }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "暂时无法同步");
        if (!stopped)
          tell(
            result.status === "copied"
              ? ""
              : result.status === "conflict"
                ? "Drive 记忆有冲突，请到「账号与授权」核对两个版本。"
                : "同步已暂停，请到「账号与授权」查看原因。",
          );
        attempt = 0;
      } catch {
        delay = Math.min(120000, 5000 * 2 ** attempt++);
        if (!stopped)
          tell("Drive 暂未同步，将自动重试。请在「账号与授权」检查连接。");
      } finally {
        if (!stopped) timer = setTimeout(run, delay);
      }
    }
    timer = setTimeout(run, 1200);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [db, revision]);
  return message ? <p role="status">{message}</p> : null;
}
