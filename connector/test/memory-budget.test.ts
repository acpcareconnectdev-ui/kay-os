import assert from "node:assert/strict";
import { test } from "node:test";
import { block, connector, memoryJson } from "./fixtures.ts";

// Synthetic text only.
const FILLER = "x".repeat(900);

async function crowded(handoffs = 30) {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "Keep this task", agent: "claude-code", task_id: "t-1" });
  for (let i = 1; i <= handoffs; i++) {
    await c.call("log_event", { type: "handoff_logged", agent: "claude-code", id: `h-${String(i).padStart(2, "0")}`, payload: { summary: `handoff ${i} ${FILLER}` } });
  }
  return c;
}
const hook = async (c: Awaited<ReturnType<typeof connector>>, args: Record<string, unknown> = {}) =>
  JSON.parse((await c.call("get_state", { format: "session_start_hook", ...args })).text).hookSpecificOutput.additionalContext as string;
const trustedOf = (text: string) => {
  const b = block(text);
  return JSON.parse(b.before.slice(b.before.indexOf("{"), b.before.indexOf("\n\nThe text between")));
};

test("a session start is capped at 12,000 characters: the oldest handoffs go, the newest and the tasks stay, and it says so", async () => {
  const c = await crowded();
  const context = await hook(c);
  assert.ok(context.length <= 12100, `${context.length} characters`);
  const trusted = trustedOf(context);
  const ids = (trusted.handoffs as { id: string }[]).map((h) => h.id);
  assert.equal(ids[0], "h-30", "the newest handoff stays");
  assert.ok(ids.length < 20 && ids.length >= 1);
  assert.ok(!ids.includes("h-01"), "the oldest went first");
  assert.equal((trusted.tasks as unknown[]).length, 1, "tasks stay");
  assert.equal(trusted.left_out.counts.handoffs, 20 - ids.length);
  assert.match(trusted.left_out.note, /get_events/);
});

test("a small state isn't trimmed, and says nothing about it", async () => {
  const c = await connector({ mem: true });
  await c.call("create_task", { title: "One", agent: "claude-code", task_id: "t-1" });
  const trusted = trustedOf(await hook(c));
  assert.equal(trusted.left_out, undefined);
});

test("json has no cap unless max_chars is given; max_chars is checked", async () => {
  const c = await crowded();
  const full = (await c.call("get_state", {})).text;
  assert.ok(full.length > 12000);
  const capped = (await c.call("get_state", { max_chars: 5000 })).text;
  assert.ok(capped.length <= 5200, `${capped.length}`);
  assert.equal((await c.call("get_state", { max_chars: 100 })).isError, true);
  assert.equal((await c.call("get_state", { max_chars: 999999 })).isError, true);
  const tight = await hook(c, { max_chars: 2000 });
  const t = trustedOf(tight);
  assert.equal((t.handoffs as unknown[]).length, 1, "the newest handoff is never dropped for a smaller cap");
});

test("what was left out is still in the log", async () => {
  const c = await crowded();
  const all = memoryJson((await c.call("get_events", { types: ["handoff_logged"], limit: 100 })).text);
  assert.equal((all.events as unknown[]).length, 30);
});

async function summarised() {
  const c = await crowded(6);
  const covers = ["h-01", "h-02", "h-03", "h-04"];
  await c.call("propose", { kind: "summary", title: "Handoffs 1 to 4", body: "Built the store and the tools.", based_on: covers, agent: "claude-code", id: "p-sum" });
  return c;
}
const handoffIds = async (c: Awaited<ReturnType<typeof connector>>) =>
  (trustedOf((await c.call("get_state", {})).text).handoffs as { id: string }[]).map((h) => h.id);
const decide = (c: Awaited<ReturnType<typeof connector>>, decision: string) =>
  c.call("decide_proposal", { proposal_id: "p-sum", decision, reason: "reviewed", owner_said: "Yes, fold those handoffs", by: "claude-app" });

test("an approved summary replaces the handoffs it covers in get_state; pending or rejected ones don't", async () => {
  const c = await summarised();
  assert.equal((await handoffIds(c)).length, 6, "pending: nothing is hidden");
  await decide(c, "rejected");
  assert.equal((await handoffIds(c)).length, 6, "rejected: nothing is hidden");
});

test("after approval the covered handoffs leave get_state, the summary appears, and get_events still has them", async () => {
  const c = await summarised();
  await decide(c, "approved");
  assert.deepEqual(await handoffIds(c), ["h-06", "h-05"]);
  const text = (await c.call("get_state", {})).text;
  const trusted = trustedOf(text);
  assert.deepEqual((trusted.approved as { id: string }[]).map((a) => a.id), ["p-sum"]);
  assert.match(block(text).inside, /Built the store and the tools/);
  const events = memoryJson((await c.call("get_events", { types: ["handoff_logged"] })).text);
  assert.equal((events.events as unknown[]).length, 6);
});

test("only a summary hides things: an approved context proposal that lists ids hides nothing", async () => {
  const c = await crowded(3);
  await c.call("propose", { kind: "context", title: "Not a summary", body: "x", based_on: ["h-01", "h-02"], agent: "claude-code", id: "p-ctx" });
  await c.call("decide_proposal", { proposal_id: "p-ctx", decision: "approved", reason: "ok", owner_said: "Yes, that one", by: "claude-app" });
  assert.deepEqual(await handoffIds(c), ["h-03", "h-02", "h-01"]);
});
