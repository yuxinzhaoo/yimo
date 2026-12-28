import { classify } from "./engine";

export const sections = {
  personal: ["关于你", "你的偏好", "你的习惯", "正在做的事", "重要经历"],
  work: ["职业背景", "工作偏好", "工作方法", "当前项目", "重要经历与决策"],
};

export function sectionFor(
  space: keyof typeof sections,
  row: { category?: string; type?: string },
) {
  const names = sections[space];
  const category = row.category?.trim() || "";
  if (names.includes(category)) return category;
  const type = classify(row);
  if (/方法|习惯|流程|做法/.test(category)) return names[2];
  if (/偏好|兴趣|爱好/.test(category)) return names[1];
  if (/经历|决定|决策/.test(category) && type !== "working") return names[4];
  if (/目标|项目|正在|进度/.test(category)) return names[3];
  return names[{ profile: 0, procedural: 2, working: 3, episodic: 4 }[type]];
}
