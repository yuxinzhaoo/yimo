import { credential } from "../../memory-core/engine";
import { sections, sectionFor } from "../../memory-core/sections";
import { template } from "./client";

export type LegacyRow = {
  sensitive?: boolean;
  id: string;
  title: string;
  content: string;
  category: string;
  type: string | null;
  space: string | null;
  version: number;
};
type Document = { content: string; version: string };
type MigrationIO = {
  read: () => Promise<Document>;
  write: (
    version: string,
    content: string,
  ) => Promise<{ version: string; conflict?: boolean }>;
  source: () => Promise<LegacyRow[]>;
};
const escapeText = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\*_[\]`])/g, "\\$1")
    .replace(/\r\n?|\n/g, "\n    ");
export function snapshot(rows: LegacyRow[]) {
  const groups = new Map(sections.map((s) => [s, [] as string[]]));
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.space !== "personal" && r.space !== "work") continue;
    if (
      !/^[0-9a-f-]{36}$/.test(r.id) ||
      ids.has(r.id) ||
      credential(r.title + " " + r.content)
    )
      return { status: "blocked" } as const;
    ids.add(r.id);
    const section = sectionFor({
      category: r.category,
      type: r.type ?? undefined,
    });
    groups
      .get(section)!
      .push(
        "<!-- yimo:id=" +
          r.id +
          " -->\n- **" +
          escapeText(r.title) +
          "**　" +
          escapeText(r.content) +
          "\n",
      );
  }
  const content =
    "# 我的记忆\n\n" +
    Array.from(
      groups,
      ([s, entries]) => "## " + s + "\n" + entries.join(""),
    ).join("\n");
  if (Buffer.byteLength(content) > 400000) return { status: "large" } as const;
  return { status: "ready", content, count: ids.size } as const;
}
// Only seed the untouched template. An identical copy can be adopted after a lost response.
export async function migrate(io: MigrationIO, baseline?: Document) {
  const plan = snapshot(await io.source());
  if (plan.status !== "ready") return plan;
  let doc = await io.read();
  const conflict = { status: "conflict" } as const;
  if (doc.content !== plan.content) {
    if (
      baseline
        ? doc.content !== baseline.content || doc.version !== baseline.version
        : doc.content !== template
    )
      return conflict;
    const latest = snapshot(await io.source());
    if (latest.status !== "ready" || latest.content !== plan.content)
      return conflict;
    const result = await io.write(doc.version, plan.content);
    if (result.conflict) return conflict;
    doc = await io.read();
    if (doc.content !== plan.content) return conflict;
    // Drive can advance metadata after upload. Confirm stable, identical
    // bytes at the new version without issuing a second write.
    if (doc.version !== result.version) {
      const verified = await io.read();
      if (verified.version !== doc.version || verified.content !== plan.content)
        return conflict;
    }
  }
  const final = snapshot(await io.source());
  if (final.status !== "ready" || final.content !== plan.content)
    return conflict;
  return {
    status: "copied",
    count: plan.count,
    content: doc.content,
    version: doc.version,
  } as const;
}
