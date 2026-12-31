import { test } from "node:test";
import assert from "node:assert/strict";
import { orderConnections } from "../apps/web/connection-order";

test("only the most recently used duplicate is highlighted, including after activity changes", () => {
  const old = { name: "Codex", last_tool_at: "2026-12-29T08:00:00Z" };
  const fresh = { name: "Codex", last_tool_at: "2026-12-30T08:00:00Z" };
  const unknown = { name: "Codex" };
  const items = [unknown, old, { ...fresh, name: "Muse" }, fresh];
  const { groups, latest } = orderConnections(items);
  assert.deepEqual(groups.get("Codex"), [fresh, old, unknown]);
  assert.deepEqual([...latest], [fresh]);
  old.last_tool_at = "2026-12-31T08:00:00Z";
  assert.ok(orderConnections(items).latest.has(old));
});
test("missing or tied timestamps do not imply an active connection", () => {
  for (const last_tool_at of [null, "2026-12-30T08:00:00Z"]) {
    const item = { name: "Codex", last_tool_at };
    assert.equal(orderConnections([item, {...item}]).latest.size, 0);
  }
});
