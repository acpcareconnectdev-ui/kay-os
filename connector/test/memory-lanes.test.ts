import assert from "node:assert/strict";
import { test } from "node:test";
import { block, connector, memoryJson } from "./fixtures.ts";

// Synthetic text only.
const lanes = async (c: Awaited<ReturnType<typeof connector>>) =>
  (memoryJson((await c.call("get_state", {})).text).tasks as { id: string; lane: string }[]).map((t) => `${t.id}:${t.lane}`);

test("a task starts in next, or in the lane it's created with; a bad lane is refused", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "A", agent: "claude-code", task_id: "a" });
  await c.call("create_task", { title: "B", agent: "claude-code", task_id: "b", lane: "later" });
  const bad = await c.call("create_task", { title: "C", agent: "claude-code", task_id: "c", lane: "urgent" });
  assert.equal(bad.isError, true);
  assert.deepEqual((await lanes(c)).sort(), ["a:next", "b:later"]);
});

test("get_state lists now first, then next, then later", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "L", agent: "claude-code", task_id: "l", lane: "later" });
  await c.call("create_task", { title: "N", agent: "claude-code", task_id: "n" });
  await c.call("create_task", { title: "W", agent: "claude-code", task_id: "w", lane: "now" });
  assert.deepEqual(await lanes(c), ["w:now", "n:next", "l:later"]);
});

test("move_task changes only the lane: anyone may do it, even on a task someone holds, and not on a finished one", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "A", agent: "claude-code", task_id: "a" });
  await c.call("claim_task", { task_id: "a", agent: "claude-code" });
  const moved = await c.call("move_task", { task_id: "a", lane: "now", agent: "claude-app" });
  assert.equal(moved.isError, false, moved.text);
  const state = memoryJson((await c.call("get_state", {})).text).tasks as { state: string; holder: string; lane: string }[];
  assert.deepEqual([state[0].state, state[0].holder, state[0].lane], ["claimed", "claude-code", "now"]);
  assert.equal((await c.call("move_task", { task_id: "a", lane: "urgent", agent: "claude-app" })).isError, true);
  assert.equal(JSON.parse((await c.call("move_task", { task_id: "nope", lane: "now", agent: "claude-app" })).text).reason, "no_task");
  await c.call("complete_task", { task_id: "a", agent: "claude-code", result: "done" });
  assert.equal(memoryJson((await c.call("move_task", { task_id: "a", lane: "later", agent: "claude-app" })).text).reason, "final");
});

test("over the size cap, the parked tasks go first", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "Focus", agent: "claude-code", task_id: "focus", lane: "now" });
  for (let i = 0; i < 12; i++) await c.call("create_task", { title: `parked ${i} ${"x".repeat(900)}`, agent: "claude-code", task_id: `p-${i}`, lane: "later" });
  const text = (await c.call("get_state", { max_chars: 5000 })).text;
  const b = block(text);
  const trusted = JSON.parse(b.before.slice(b.before.indexOf("{"), b.before.indexOf("\n\nThe text between")));
  assert.equal(trusted.tasks[0].id, "focus", "the now task stays");
  assert.ok(trusted.left_out.counts.tasks > 0);
  assert.ok(trusted.tasks.every((t: { lane: string }, i: number) => i === 0 || t.lane === "later"));
});

test("rebuilding from the log keeps the lanes", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "A", agent: "claude-code", task_id: "a" });
  await c.call("move_task", { task_id: "a", lane: "later", agent: "claude-code" });
  const { rebuildFromEvents } = await import("../src/memory-store.ts");
  await rebuildFromEvents(c.mem!);
  assert.deepEqual(await lanes(c), ["a:later"]);
});
