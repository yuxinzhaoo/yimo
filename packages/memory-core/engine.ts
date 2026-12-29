import { projectOf } from "./projects";
import { z } from "zod";
import type { Memory } from "./index";

export const factType = z.enum([
  "profile",
  "procedural",
  "working",
  "episodic",
]);
export const topic = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[\p{L}\p{N}_.:-]+$/u)
  .transform((s) => s.toLowerCase());
export const labels = z
  .array(z.string().trim().min(1).max(36))
  .max(12)
  .transform((items) =>
    Array.from(new Map(items.map((t) => [t.toLowerCase(), t])).values()),
  );
export const metadata = {
  type: factType.optional(),
  memory_key: topic
    .optional()
    .describe(
      "Stable scoped topic, e.g. project.yimo.goal. Reuse existing keys.",
    ),
  tags: labels.optional(),
};

export const recallFilters = {
  space: z.enum(["personal", "work"]).optional(),
  type: factType.optional(),
  tags: labels.optional(),
};
type Filter = {
  space?: string;
  type?: string;
  tags?: string[];
  query?: string;
};
export const normalized = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\s]/gu, "");
export function classify(r: {
  category?: string;
  type?: string;
  kind?: string;
}) {
  if (r.type) return factType.parse(r.type);
  if (r.kind === "status" || /目标|进度|正在|当前项目/.test(r.category || ""))
    return "working";
  if (/习惯|方法|方式|流程|做法/.test(r.category || "")) return "procedural";
  if (/经历|决定|决策/.test(r.category || "")) return "episodic";
  return "profile";
}
export const credential = (s: string) =>
  /yimo_sk_|密码|验证码|密钥|私钥|凭证|令牌|助记词|口令|银行卡号|信用卡号|安全码|动态码|授权码|passwd|passphrase|pin[ :=]+[0-9]|access[ _-]?key|otpauth:\/\/|:\/\/[^ /:]+:[^ /]+@|recovery code|password|passcode|bearer\s|token|secret|api[ _-]?key|private key|sk-[\w-]{12,}|gh[pousr]_\w{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\./i.test(
    s,
  );
export const sensitiveText = (s: string) =>
  /健康|确诊|生病|疾病|就医|治疗|用药|过敏|抑郁|焦虑|血压|糖尿病|怀孕|手术|财务|工资|收入|年薪|薪水|存款|资产|投资|负债|贷款|股票|感情|伴侣|婚姻|恋爱|结婚|离婚|丈夫|妻子|男友|女友|政治|党派|政党|投票|health|medical|therapy|diagnos|salary|income|debt|financ|relationship|partner|politic/i.test(
    /【[^】]+】|project\.[^. ]+\./.test(s) ? s.replace(/健康管理(软件|应用|系统|平台)|收入(分类|筛选|图表|统计功能)|支出红\/收入绿|记录个人收入与支出/g, "") : s,
  );
export const textOf = (m: {
  title: string;
  category: string;
  content: string;
  tags?: string[];
  memory_key?: string | null;
}) =>
  [m.title, m.category, m.content, m.memory_key, ...(m.tags ?? [])].join(" ");
export function safe(row: Memory) {
  return !credential(textOf(row));
}
const fold = (s: string) => s.normalize("NFKC").toLowerCase();
function relevance(m: Memory, q: string) {
  if (!q) return 0;
  const title = fold(m.title),
    key = fold(m.memory_key ?? ""),
    tags = (m.tags ?? []).map(fold);
  if ([title, key, ...tags].includes(q)) return 100;
  if ([title, key, ...tags].some((t) => t.includes(q))) return 75;
  if (fold(m.content).includes(q)) return 60;
  if (!m.sensitive && fold(m.category).includes(q)) return 45;
  // A task sentence can mention a short topic even when it is not a literal query.
  if ([title, ...tags].some((word) => word.length >= 2 && q.includes(word)))
    return 35;
  return 0;
}
// Inputs must already be owner- and scope-filtered by the persistence adapter.
export function ranked(
  rows: Memory[],
  filter: Filter = {},
  core = false,
  now = Date.now(),
) {
  const q = fold(filter.query?.trim() ?? "");
  if (!core && !q && !filter.type && !filter.tags?.length) return [];
  const result = rows
    .flatMap((row) => {
      if (!safe(row) || (filter.space && row.space !== filter.space)) return [];
      const type = classify(row);
      if (filter.type && filter.type !== type) return [];
      if (
        filter.tags?.some(
          (t) => !row.tags?.some((tag) => fold(tag) === fold(t)),
        )
      )
        return [];
      const project = projectOf(row.memory_key);
      if (project?.theme === "constraints" && (core || q !== project.slug && !q.startsWith("project." + project.slug + ".") &&
          !filter.tags?.some(tag => fold(tag) === project.slug))) return [];
      const marked = row.sensitive || sensitiveText(textOf(row));
      if (core && (marked || row.core_override === "excluded")) return [];
      if (marked && !q) return [];
      const match = relevance(row, q);
      if (q && !match && !core) return [];
      const age =
        Math.max(0, now - (Date.parse(row.updated_at) || 0)) / 86400000;
      const score =
        match +
        (core && row.core_override === "pinned" ? 1000 : 0) +
        { procedural: 16, profile: 12, working: 10, episodic: 4 }[type] +
        20 / (1 + age / 30);
      return [{ row: { ...row, type }, score }];
    })
    .sort(
      (a, b) =>
        b.score - a.score || String(a.row.id).localeCompare(String(b.row.id)),
    );
  const seen = new Set<string>();
  return result
    .filter(({ row }) => {
      const k = [row.space, row.memory_key ?? "", normalized(row.content)].join(
        ":",
      );
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((x) => x.row);
}
export function context(rows: Memory[], filter: Filter = {}, budget = 800) {
  const candidates = ranked(rows, filter, true);
  const facts: {
    id: string | number;
    space: Memory["space"];
    type: string;
    title: string;
    summary: string;
  }[] = [];
  const topics: { topic: string; count: number }[] = [];
  const data = {
    facts,
    topics,
    omitted: candidates.length,
    estimated_tokens: budget,
  };
  // Conservative proxy for mixed Latin/CJK text; include metadata and topics.
  const size = () =>
    Math.ceil(JSON.stringify(data).replace(/[^\x00-\x7F]/g, "xxx").length / 3);
  const added = new Set<Memory["id"]>();
  function add(m: Memory, limit: number) {
    if (added.has(m.id)) return;
    const text = Array.from(m.content);
    let summary = text.slice(0, 180).join("") + (text.length > 180 ? "…" : "");
    facts.push({
      id: m.id,
      space: m.space,
      type: classify(m),
      title: m.title,
      summary,
    });
    if (size() > limit && text.length > 50) {
      summary = text.slice(0, 48).join("") + "…";
      facts[facts.length - 1].summary = summary;
    }
    if (size() > limit) {
      facts.pop();
      return;
    }
    added.add(m.id);
    data.omitted--;
  }
  for (const m of candidates) if (m.core_override === "pinned") add(m, budget);
  const stable = (r: Memory) => ["profile", "procedural"].includes(classify(r));
  for (const m of candidates) if (stable(m)) add(m, budget * 0.3);
  for (const m of candidates) if (!stable(m)) add(m, budget * 0.88);
  for (const m of candidates) add(m, budget * 0.88);
  const counts = new Map<string, number>();
  for (const m of candidates)
    for (const t of new Set(m.tags?.length ? m.tags : [m.category]))
      counts.set(t, (counts.get(t) || 0) + 1);
  for (const [topic, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    topics.push({ topic, count });
    if (size() > budget) {
      topics.pop();
      break;
    }
  }
  data.estimated_tokens = size();
  return data;
}
