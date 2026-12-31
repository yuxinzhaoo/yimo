import { credential, sensitiveText } from "../../memory-core/engine";
import type { Memory } from "../../memory-core";
import { snapshot, type LegacyRow } from "./migration";

function decode(s: string) {
  return s
    .replace(/\n    /g, "\n")
    .replace(/\\([\\*_[\]`])/g, "$1")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

// Round-trip through the canonical writer. Missing/extra blocks, repeated IDs,
// unexpected Markdown or moving a block across sections all require review.
export function parseDocument<T extends LegacyRow>(
  content: string,
  rows: T[],
): T[] | null {
  const blocks = content.split("<!-- yimo:id=");
  if (blocks.length !== rows.length + 1) return null;
  const values = new Map<string, { title: string; content: string }>();
  for (const block of blocks.slice(1)) {
    const end = block.indexOf(" -->\n- **");
    if (end !== 36) return null;
    const id = block.slice(0, end);
    const body = block
      .slice(end + " -->\n- **".length)
      .split("\n\n## ")[0]
      .replace(/\n$/, "");
    const split = body.indexOf("**　");
    if (split < 1 || values.has(id)) return null;
    const title = decode(body.slice(0, split)),
      text = decode(body.slice(split + 3));
    if (
      !title.trim() ||
      !text.trim() ||
      title.length > 120 ||
      text.length > 12000 ||
      credential(title + " " + text)
    )
      return null;
    values.set(id, { title, content: text });
  }
  if (rows.some((row) => !values.has(row.id))) return null;
  const result = rows.map((row) => ({ ...row, ...values.get(row.id)! }));
  const check = snapshot(result);
  return check.status === "ready" && check.content === content ? result : null;
}

export function externalEdits(base: string, remote: string, rows: LegacyRow[]) {
  const current = snapshot(rows);
  if (current.status !== "ready" || current.content !== base) return null;
  const parsed = parseDocument(remote, rows);
  if (!parsed) return null;
  const changes = parsed.filter(
    (r, i) => r.title !== rows[i].title || r.content !== rows[i].content,
  );
  if (
    changes.some((r) => r.sensitive || sensitiveText(r.title + " " + r.content))
  )
    return null;
  return changes.map(({ id, version, title, content }) => ({
    id,
    version,
    title,
    content,
  }));
}

// Take the actual text from Drive and permission-scoped metadata from Postgres.
export function recallDocument(content: string, rows: Memory[]) {
  const ordered = rows
    .map((r) => ({
      ...r,
      id: String(r.id),
      type: r.type ?? null,
      space: r.space ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const parsed = parseDocument(content, ordered);
  if (
    !parsed ||
    parsed.some(
      (r, i) =>
        r.title !== ordered[i].title || r.content !== ordered[i].content,
    )
  )
    throw Error("Cache changed");
  return parsed.map((r, i) => ({
    ...ordered[i],
    type: r.type ?? undefined,
    title: r.title,
    content: r.content,
  }));
}
