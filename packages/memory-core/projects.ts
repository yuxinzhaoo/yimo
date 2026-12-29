export const themes = {
  overview: "项目概况",
  architecture: "技术架构",
  features: "核心功能",
  decisions: "关键决策",
  constraints: "项目约束",
  status: "当前进度",
};

export function projectOf(key?: string | null) {
  const parts = key?.split(".");
  if (!parts || parts.length !== 3 || parts[0] !== "project" ||
      !parts[1] || !Object.hasOwn(themes, parts[2])) return;
  return { slug: parts[1], theme: parts[2] as keyof typeof themes };
}

export function projectBody(slug: string, content: string) {
  const prefix = "【" + slug + "】";
  return content.startsWith(prefix) ? content.slice(prefix.length).trim() : content;
}

export function repeatedConstraints(rows: {
  memory_key?: string | null; content: string; sensitive?: boolean; space?: string | null;
}[]) {
  const occurrences = new Map<string, Set<string>>();
  const saved = new Set<string>();
  for (const row of rows) {
    const p = projectOf(row.memory_key);
    if (!p) {
      saved.add(row.content.trim());
      continue;
    }
    if (p.theme !== "constraints" || row.sensitive || row.space !== "work") continue;
    for (const part of projectBody(p.slug, row.content).split(/[；;\n]/)) {
      const rule = part.trim().replace(/。$/, "");
      if (rule.length < 2 || rule.length > 100) continue;
      const projects = occurrences.get(rule) ?? new Set<string>();
      projects.add(p.slug);
      occurrences.set(rule, projects);
    }
  }
  return [...occurrences].filter(([rule, projects]) => projects.size >= 2 && !saved.has(rule));
}
