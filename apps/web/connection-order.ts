type ConnectionActivity = {
  name: string;
  last_tool_at?: string | null;
};

function timestamp(item: ConnectionActivity) {
  return Date.parse(item.last_tool_at ?? "") || 0;
}

export function orderConnections<T extends ConnectionActivity>(items: T[]) {
  const groups = new Map<string, T[]>();
  const latest = new Set<T>();
  for (const item of items) {
    const group = groups.get(item.name) ?? [];
    group.push(item);
    groups.set(item.name, group);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => timestamp(b) - timestamp(a));
    if (group.length > 1 && timestamp(group[0]) > timestamp(group[1])) {
      latest.add(group[0]);
    }
  }
  return { groups, latest };
}
