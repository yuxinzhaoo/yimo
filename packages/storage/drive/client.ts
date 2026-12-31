import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { sections } from "../../memory-core/sections";

export const scope = "https://www.googleapis.com/auth/drive.file";
export class Reconnect extends Error {}
export class Changed extends Error {}

export function encryptionKey() {
  const key = process.env.YIMO_DRIVE_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(key)) throw Error("Drive key missing");
  return Buffer.from(key, "hex");
}
export function seal(context: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export function unseal(context: string, value: string) {
  const raw = Buffer.from(value, "base64url");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    raw.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]).toString(),
  );
}

export async function exchange(fields: Record<string, string>) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      ...fields,
      client_id: process.env.YIMO_DRIVE_CLIENT_ID!,
      client_secret: process.env.YIMO_DRIVE_CLIENT_SECRET!,
    }),
  });
  const result = await response.json();
  if (result.error === "invalid_grant") throw new Reconnect();
  if (
    !response.ok ||
    !result.access_token ||
    (result.scope && result.scope !== scope)
  )
    throw Error("Token exchange failed");
  return result;
}

const folder = "application/vnd.google-apps.folder";
const files = "https://www.googleapis.com/drive/v3/files";
const fields = "id,name,mimeType,parents,trashed,appProperties";
export const template =
  "# 我的记忆\n\n" + sections.map((name) => "## " + name + "\n").join("\n");
const definitions = [
  ["root", "Yimo", "", ""],
  [
    "guide",
    "README.md",
    "root",
    "# Yimo\n\n开始工作前先阅读目标文件夹的 README.md。只访问用户授权的文件夹。创建项目或修改规则须经用户审核。\n",
  ],
  ["memory", "Memory", "root", ""],
  [
    "rules",
    "README.md",
    "memory",
    "# 我的记忆\n\n先查重，只整理用户明确表达的长期事实，不保存凭证或聊天原文。敏感内容须标记。增删改均提交用户审核，不直接改写 MEMORY.md。\n",
  ],
  ["document", "MEMORY.md", "memory", template],
] as const;

export async function initializeDrive(owner: string, token: string) {
  const label = createHash("sha256")
    .update("yimo-workspace:" + owner)
    .digest("hex");
  async function api(url: string, init?: RequestInit) {
    const response = await fetch(url, {
      ...init,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: { ...init?.headers, Authorization: "Bearer " + token },
    });
    if (!response.ok)
      console.warn("Drive API:", init?.method ?? "GET", response.status);
    if (response.status === 401) throw new Reconnect();
    if (!response.ok) throw Error("Drive request failed");
    return response.json();
  }

  const q =
    "appProperties has { key='yimoWorkspace' and value='" + label + "' }";
  const params = new URLSearchParams({
    q,
    spaces: "drive",
    fields: "nextPageToken,incompleteSearch,files(" + fields + ")",
  });
  const list = await api(files + "?" + params);
  if (list.nextPageToken || list.incompleteSearch) throw new Changed();
  type File = {
    id: string;
    name: string;
    mimeType: string;
    parents: string[];
    trashed: boolean;
    appProperties: Record<string, string>;
  };
  const found: File[] = list.files ?? [];
  const ids: Record<string, string> = {};
  // Never replace an existing file by name, even on retries after partial creation.
  for (const [role, name, parent, text] of definitions) {
    const parents = parent ? [ids[parent]] : undefined;
    const mimeType = text ? "text/markdown" : folder;
    const meta = {
      name,
      parents,
      mimeType,
      appProperties: { yimoWorkspace: label, yimoRole: role },
    };
    const matches = found.filter((f) => f.appProperties?.yimoRole === role);
    if (matches.length > 1) throw new Changed();
    let file = matches[0];
    if (!parent && file) {
      const check = new URLSearchParams({
        q: q + " and 'root' in parents and trashed = false",
        fields: "files(id)",
      });
      const top = await api(files + "?" + check);
      if (!top.files?.some((entry: File) => entry.id === file.id))
        throw new Changed();
    }
    if (!file) {
      if (
        found.some(
          (f) =>
            f.name === name && (!parents || f.parents?.includes(parents[0])),
        )
      )
        throw new Changed();
      const boundary = randomUUID();
      const body = text
        ? [
            "--" + boundary,
            "Content-Type: application/json; charset=UTF-8",
            "",
            JSON.stringify(meta),
            "--" + boundary,
            "Content-Type: text/markdown; charset=UTF-8",
            "",
            text,
            "--" + boundary + "--",
            "",
          ].join("\r\n")
        : JSON.stringify(meta);
      const endpoint = text
        ? "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&"
        : files + "?";
      file = await api(endpoint + "fields=" + fields, {
        method: "POST",
        body,
        headers: {
          "Content-Type": text
            ? "multipart/related; boundary=" + boundary
            : "application/json",
        },
      });
    }
    if (
      !file.id ||
      file.trashed ||
      file.name !== name ||
      file.mimeType !== mimeType ||
      (parents && !file.parents?.includes(parents[0])) ||
      file.appProperties?.yimoWorkspace !== label ||
      file.appProperties?.yimoRole !== role
    )
      throw new Changed();
    ids[role] = file.id;
  }
  return ids;
}
