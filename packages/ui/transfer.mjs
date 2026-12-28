function clean(row, extended = true) {
  const fields = {};
  for (const [key, limit] of Object.entries({
    title: 120,
    content: 12000,
    category: 32,
  })) {
    const value = row?.[key];
    if (
      typeof value !== "string" ||
      !value.trim() ||
      [...value.trim()].length > limit ||
      value.includes("\0")
    )
      throw Error("记忆格式或长度不符合要求");
    fields[key] = value.trim();
  }
  if (row.space === "personal" || row.space === "work")
    fields.space = row.space;
  if (extended) {
    if (row.type != null) {
      if (!["profile", "working", "procedural", "episodic"].includes(row.type))
        throw Error("未知记忆类型");
      fields.type = row.type;
    }
    if (row.memory_key != null) {
      if (
        typeof row.memory_key !== "string" ||
        !/^([\p{L}\p{N}_.:-]){1,96}$/u.test(row.memory_key)
      )
        throw Error("主题标识格式错误");
      fields.memory_key = row.memory_key.toLowerCase();
    }
    if (row.tags != null) {
      if (
        !Array.isArray(row.tags) ||
        row.tags.length > 12 ||
        row.tags.some(
          (t) => typeof t !== "string" || !t.trim() || t.length > 36,
        )
      )
        throw Error("标签格式错误");
      fields.tags = [...new Set(row.tags.map((t) => t.trim()))];
    }
    if (["auto", "pinned", "excluded"].includes(row.core_override))
      fields.core_override = row.core_override;
    if (row.sensitive === true) fields.sensitive = true;
  }
  return fields;
}

export function plan(file, existing) {
  if (
    !["yimo-v1", "memora-v1", "yimo-spaces-v1", "yimo-v2"].includes(
      file?.format,
    ) ||
    !Array.isArray(file.memories)
  )
    throw Error("文件格式错误");
  const scoped = ["yimo-v2", "yimo-spaces-v1"].includes(file.format);
  const extended = file.format === "yimo-v2";
  const key = (r) => JSON.stringify([r.space, r.memory_key]);
  const topics = new Map();
  const seen = new Set();
  const text = (r) =>
    JSON.stringify([
      r.space,
      r.content
        .trim()
        .toLowerCase()
        .replace(/[\p{P}\s]/gu, ""),
    ]);
  function add(row) {
    if (row.memory_key) topics.set(key(row), text(row));
    seen.add(text(row));
  }
  existing.map((r) => clean(r)).forEach(add);
  return file.memories
    .map((row) => clean(scoped ? row : { ...row, space: null }, extended))
    .filter((row) => {
      if (
        row.memory_key &&
        topics.has(key(row)) &&
        topics.get(key(row)) !== text(row)
      )
        throw Error("同一主题存在不同内容，请先核对");
      if (seen.has(text(row))) return false;
      add(row);
      return true;
    });
}

export async function transfer(file, target, load, insert) {
  try {
    const data = file && JSON.parse(await file.text());
    const rows = await load();
    if (!file) {
      const blob = new Blob(
        [
          JSON.stringify({
            format: "yimo-v2",
            memories: rows.map((row) => clean(row)),
          }),
        ],
        { type: "application/json" },
      );
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "yimo-" + Date.now() + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      return "已生成 " + rows.length + " 条记忆的明文文件，请妥善保管。";
    }
    const batch = plan(data, rows);
    const summary =
      "新增 " +
      batch.length +
      " 条，跳过重复 " +
      (data.memories.length - batch.length) +
      " 条。";
    if (!batch.length) return summary;
    if (
      !confirm(
        "导入到" +
          target +
          "？" +
          summary +
          "文件指定的个人或工作记忆将对该空间的助手开放，旧版记录仅自己可见。",
      )
    )
      return "已取消";
    await insert(batch);
    return "导入完成。" + summary;
  } catch {
    return "操作未完成。请检查文件格式与连接，重试会跳过已保存的记忆。";
  }
}
