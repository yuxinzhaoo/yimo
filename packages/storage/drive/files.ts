import { randomUUID } from "node:crypto";
import { Changed, Reconnect, exchange } from "./client";
import type { Entry, Port } from "../../file-core";

const base = "https://www.googleapis.com/drive/v3/files";
const upload = "https://www.googleapis.com/upload/drive/v3/files";
const fields =
  "id,name,parents,trashed,version,headRevisionId,size,mimeType,lastModifyingUser(me),ownedByMe,shared";
const dir = "application/vnd.google-apps.folder";
const mime = (name: string) =>
  name.endsWith(".md")
    ? "text/markdown"
    : name.endsWith(".json")
      ? "application/json"
      : "text/plain";

export function driveFiles(
  refresh: string,
  root: string,
  check: Port["check"],
): Port {
  let token: string | undefined;
  async function api(
    url: string,
    method = "GET",
    body?: string,
    type = "application/json",
  ) {
    if (!token)
      token = (
        await exchange({ grant_type: "refresh_token", refresh_token: refresh })
      ).access_token;
    if (method !== "GET") await check();
    const response = await fetch(url, {
      method,
      body,
      headers: { Authorization: "Bearer " + token, "Content-Type": type },
      signal: AbortSignal.timeout(12000),
      redirect: "error",
      cache: "no-store",
    });
    if (response.status === 401) throw new Reconnect();
    if (!response.ok) throw new Error("Drive operation failed");
    return response;
  }
  const get = async (id: string) =>
    (
      await api(base + "/" + encodeURIComponent(id) + "?fields=" + fields)
    ).json();
  let verified = false;
  async function parentOK(parent: string) {
    if (!verified) {
      const r = await get(root);
      if (r.trashed || r.mimeType !== dir || r.name !== "Yimo")
        throw new Changed();
      verified = true;
    }
    if (parent === root) return;
    const folder = await get(parent);
    if (
      folder.trashed ||
      folder.mimeType !== dir ||
      !folder.parents?.includes(root)
    )
      throw new Changed();
  }
  async function meta(parent: string, e: Entry, trashed = false) {
    await parentOK(parent);
    const f = await get(e.drive);
    if (
      !f.parents?.includes(parent) ||
      !!f.trashed !== trashed ||
      f.name !== e.name ||
      !f.version ||
      !["text/plain", "text/markdown", "application/json"].includes(
        f.mimeType,
      ) ||
      Number(f.size) > 400000
    )
      throw new Changed();
    return f;
  }
  return {
    check,
    async create(parent, name, text) {
      await parentOK(parent);
      const metadata = {
        name,
        parents: [parent],
        mimeType: text === undefined ? dir : mime(name),
      };
      const boundary = randomUUID();
      const r =
        text === undefined
          ? await api(base + "?fields=id", "POST", JSON.stringify(metadata))
          : await api(
              upload + "?uploadType=multipart&fields=id",
              "POST",
              [
                "--" + boundary,
                "Content-Type: application/json; charset=UTF-8",
                "",
                JSON.stringify(metadata),
                "--" + boundary,
                "Content-Type: " + metadata.mimeType + "; charset=UTF-8",
                "",
                text,
                "--" + boundary + "--",
                "",
              ].join("\r\n"),
              "multipart/related; boundary=" + boundary,
            );
      const { id } = await r.json();
      if (!id) throw new Changed();
      return id;
    },
    async read(parent, e, cached) {
      let f = await meta(parent, e);
      if (cached && cached.version === f.version)
        return { version: f.version, content: cached.content };
      for (let attempt = 0; attempt < 2; attempt++) {
        const content = await (
          await api(base + "/" + e.drive + "?alt=media")
        ).text();
        if ((await get(e.drive)).version === f.version)
          return {
            content,
            version: f.version,
            ownerEdit:
              f.ownedByMe === true &&
              f.lastModifyingUser?.me === true &&
              f.shared === false,
          };
        if (attempt === 0) {
          await check();
          f = await meta(parent, e);
        }
      }
      throw new Changed();
    },
    async write(parent, e, expected, text) {
      const f = await meta(parent, e);
      if (f.version !== expected) return { conflict: true, version: f.version };
      if (text === undefined) {
        const result = await (
          await api(
            base + "/" + e.drive + "?fields=version",
            "PATCH",
            '{"trashed":true}',
          )
        ).json();
        return { version: result.version };
      }
      if (!f.headRevisionId) throw new Changed();
      // Pin the previous content before replacing a text blob. Never fall back to an unversioned write.
      const rev = base + "/" + e.drive + "/revisions";
      await api(
        rev + "/" + encodeURIComponent(f.headRevisionId),
        "PATCH",
        '{"keepForever":true}',
      );
      const last = await meta(parent, e);
      if (last.headRevisionId !== f.headRevisionId)
        return { conflict: true, version: last.version };
      const updated = await (
        await api(
          upload +
            "/" +
            e.drive +
            "?uploadType=media&fields=version,headRevisionId",
          "PATCH",
          text,
          f.mimeType,
        )
      ).json();
      const history = await (
        await api(rev + "?pageSize=1000&fields=nextPageToken,revisions(id)")
      ).json();
      const ids = history.revisions?.map((v: { id: string }) => v.id) ?? [];
      const conflict =
        !!history.nextPageToken ||
        ids.length < 2 ||
        ids.at(-2) !== last.headRevisionId ||
        ids.at(-1) !== updated.headRevisionId;
      return { version: updated.version, conflict };
    },
    async restore(parent, e) {
      await meta(parent, e, true);
      await api(base + "/" + e.drive, "PATCH", '{"trashed":false}');
    },
  };
}
