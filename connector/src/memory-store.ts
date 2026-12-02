// The agent memory database (MEM, kay-os-agent-memory): append an event and update the task it
// changes in one batch, read the current state, and rebuild the derived tables from the log.
// Every decision about what an event means is the reducer's (memory/reducer.ts); this file only
// loads what the reducer needs and writes what it returns. It never touches INDEX, LOG, or R2.
import type { Db, DbStatement } from "./db.ts";
import {
  type AgentEvent,
  type Decision,
  EMPTY_STATE,
  type MemoryState,
  type RejectReason,
  type Task,
  type TaskState,
  TASK_EVENT_TYPES,
  TASK_STATES,
} from "./memory/events.ts";
import { applyEvent, fingerprint, isUntrusted, replay, validate } from "./memory/reducer.ts";

export interface StoredEvent {
  seq: number;
  id: string;
  recorded_at: string;
  untrusted: boolean;
}

export type AppendResult =
  | { ok: true; event: StoredEvent; task: Task | null; duplicate?: true }
  | { ok: false; reason: RejectReason | "busy"; detail: string; task?: Task };

type Row = Record<string, unknown>;

const isTaskEvent = (type: string) => (TASK_EVENT_TYPES as readonly string[]).includes(type);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function rowToTask(r: Row): Task {
  return {
    id: r.id as string,
    state: r.state as TaskState,
    holder: str(r.holder),
    title: r.title as string,
    created_by: r.created_by as string,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    last_event_id: r.last_event_id as string,
    untrusted: Boolean(r.untrusted),
    reopens: str(r.reopens),
    superseded_by: str(r.superseded_by),
    blocked_reason: str(r.blocked_reason),
    waiting_on: str(r.waiting_on),
  };
}

/** An events row as the event the agent sent, with the store's seq and time. */
export function rowToEvent(r: Row): AgentEvent {
  return {
    id: r.id as string,
    at: r.at as string,
    agent: r.agent as string,
    session: r.session as string,
    type: r.type as AgentEvent["type"],
    task_id: str(r.task_id),
    payload: JSON.parse(r.payload as string) as Record<string, unknown>,
    sources: JSON.parse(r.sources as string) as AgentEvent["sources"],
    untrusted: Boolean(r.untrusted),
    seq: r.seq as number,
    recorded_at: r.recorded_at as string,
  };
}

function rowToDecision(r: Row, supersededBy: string | null): Decision {
  const p = JSON.parse(r.payload as string) as Record<string, unknown>;
  return {
    id: r.id as string,
    task_id: str(r.task_id),
    decision: String(p.decision ?? ""),
    why: String(p.why ?? ""),
    agent: r.agent as string,
    at: r.at as string,
    untrusted: Boolean(r.untrusted),
    supersedes: str(p.supersedes),
    superseded_by: supersededBy,
  };
}

const SUPERSEDED_BY = `SELECT id FROM events WHERE type = 'decision_logged'
  AND json_extract(payload, '$.supersedes') = ? ORDER BY seq LIMIT 1`;

/** Just enough of the state for the reducer to judge one event: its id, its task(s), the decision it supersedes. */
async function stateFor(db: Db, e: AgentEvent): Promise<MemoryState> {
  const seen: Record<string, string> = {};
  const prior = await db.prepare("SELECT fingerprint FROM events WHERE id = ?").bind(e.id).first<{ fingerprint: string }>();
  if (prior) seen[e.id] = prior.fingerprint;
  const max = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events").first<{ m: number }>();

  const tasks: Record<string, Task> = {};
  for (const id of [e.task_id, str(e.payload.reopens)]) {
    if (!id || tasks[id]) continue;
    const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<Row>();
    if (row) tasks[id] = rowToTask(row);
  }

  const decisions: Record<string, Decision> = {};
  const supersedes = e.type === "decision_logged" ? str(e.payload.supersedes) : null;
  if (supersedes) {
    const row = await db.prepare("SELECT * FROM events WHERE id = ? AND type = 'decision_logged'").bind(supersedes).first<Row>();
    if (row) {
      const by = await db.prepare(SUPERSEDED_BY).bind(supersedes).first<{ id: string }>();
      decisions[supersedes] = rowToDecision(row, by?.id ?? null);
    }
  }
  return { ...EMPTY_STATE, seen, tasks, decisions, last_seq: max?.m ?? 0 };
}

function insertEvent(db: Db, e: AgentEvent, seq: number, recordedAt: string): DbStatement {
  return db
    .prepare(`INSERT INTO events (seq, id, at, recorded_at, agent, session, type, task_id, payload, sources, untrusted, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(seq, e.id, e.at, recordedAt, e.agent, e.session, e.type, e.task_id, JSON.stringify(e.payload),
      JSON.stringify(e.sources), isUntrusted(e) ? 1 : 0, fingerprint(e));
}

function upsertTask(db: Db, t: Task): DbStatement {
  return db
    .prepare(`INSERT OR REPLACE INTO tasks (id, state, holder, title, created_by, created_at, updated_at, last_event_id,
      untrusted, reopens, superseded_by, blocked_reason, waiting_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(t.id, t.state, t.holder, t.title, t.created_by, t.created_at, t.updated_at, t.last_event_id,
      t.untrusted ? 1 : 0, t.reopens, t.superseded_by, t.blocked_reason, t.waiting_on);
}

/**
 * Append one event. The reducer decides; the event row and its task row are written in one batch,
 * so they can't disagree. The batch claims seq = last + 1, so two appends racing for the same seq
 * can't both land: the loser reloads and tries again.
 */
export async function appendEvent(db: Db, sent: AgentEvent, now: () => string = nowIso): Promise<AppendResult> {
  const { seq: _seq, recorded_at: _recorded, ...event } = sent; // the store sets these, never the agent
  const invalid = validate(event as AgentEvent);
  if (invalid) return invalid;
  const e = event as AgentEvent;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await stateFor(db, e);
    const seq = state.last_seq + 1;
    const r = applyEvent(state, { ...e, seq });
    if (!r.ok) return r;
    if (r.duplicate) {
      const row = await db.prepare("SELECT seq, id, recorded_at, untrusted, task_id FROM events WHERE id = ?").bind(e.id).first<Row>();
      const task = row?.task_id ? await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(row.task_id).first<Row>() : null;
      return {
        ok: true,
        duplicate: true,
        event: { seq: row?.seq as number, id: e.id, recorded_at: row?.recorded_at as string, untrusted: Boolean(row?.untrusted) },
        task: task ? rowToTask(task) : null,
      };
    }
    const recordedAt = now();
    const task = isTaskEvent(e.type) ? r.state.tasks[e.task_id as string] : null;
    const statements = [insertEvent(db, e, seq, recordedAt)];
    if (task) statements.push(upsertTask(db, task));
    try {
      await db.batch(statements);
    } catch (err) {
      if (/UNIQUE|PRIMARY KEY|constraint/i.test(String(err))) continue; // another append took this seq or id
      throw err;
    }
    return { ok: true, event: { seq, id: e.id, recorded_at: recordedAt, untrusted: isUntrusted(e) }, task };
  }
  return { ok: false, reason: "busy", detail: "the log kept changing underneath this append; try again" };
}

export interface StateFilters {
  state?: TaskState | TaskState[];
  holder?: string;
  task_id?: string;
  limit?: number;
}

export interface LoggedItem {
  seq: number;
  id: string;
  at: string;
  agent: string;
  session: string;
  task_id: string | null;
  payload: Record<string, unknown>;
  untrusted: boolean;
}

export interface MemoryView {
  tasks: Task[];
  handoffs: LoggedItem[]; // newest first
  decisions: LoggedItem[]; // in force (not superseded), newest first
  last_seq: number;
}

const toItem = (r: Row): LoggedItem => ({
  seq: r.seq as number,
  id: r.id as string,
  at: r.at as string,
  agent: r.agent as string,
  session: r.session as string,
  task_id: str(r.task_id),
  payload: JSON.parse(r.payload as string) as Record<string, unknown>,
  untrusted: Boolean(r.untrusted),
});

/** The current state: tasks (open and claimed by default), recent handoffs, and decisions in force. */
export async function getState(db: Db, filters: StateFilters = {}): Promise<MemoryView> {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const states = filters.state === undefined ? ["open", "claimed", "blocked"] : [filters.state].flat();
  for (const s of states) if (!(TASK_STATES as readonly string[]).includes(s)) throw new Error(`unknown task state ${s}`);

  const where = [`state IN (${states.map(() => "?").join(", ")})`];
  const params: unknown[] = [...states];
  if (filters.holder) { where.push("holder = ?"); params.push(filters.holder); }
  if (filters.task_id) { where.length = 0; params.length = 0; where.push("id = ?"); params.push(filters.task_id); }
  const tasks = await db.prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id LIMIT ?`)
    .bind(...params, limit).all<Row>();

  const taskClause = filters.task_id ? "AND task_id = ?" : "";
  const taskParam = filters.task_id ? [filters.task_id] : [];
  const handoffs = await db.prepare(`SELECT * FROM events WHERE type = 'handoff_logged' ${taskClause} ORDER BY seq DESC LIMIT ?`)
    .bind(...taskParam, Math.min(limit, 20)).all<Row>();
  const decisions = await db.prepare(`SELECT * FROM events d WHERE type = 'decision_logged' ${taskClause}
      AND NOT EXISTS (SELECT 1 FROM events s WHERE s.type = 'decision_logged' AND json_extract(s.payload, '$.supersedes') = d.id)
      ORDER BY seq DESC LIMIT ?`)
    .bind(...taskParam, Math.min(limit, 50)).all<Row>();
  const max = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM events").first<{ m: number }>();

  return {
    tasks: tasks.results.map(rowToTask),
    handoffs: handoffs.results.map(toItem),
    decisions: decisions.results.map(toItem),
    last_seq: max?.m ?? 0,
  };
}

/** When an already-recorded event says it happened, so a retry with the same id can match it exactly. */
export async function storedAt(db: Db, id: string): Promise<string | null> {
  return (await db.prepare("SELECT at FROM events WHERE id = ?").bind(id).first<{ at: string }>())?.at ?? null;
}

/** Every event, in seq order. */
export async function allEvents(db: Db): Promise<AgentEvent[]> {
  return (await db.prepare("SELECT * FROM events ORDER BY seq").all<Row>()).results.map(rowToEvent);
}

/**
 * Throw away the tasks table and write it again from the log. The log wins any disagreement; an
 * event the rules reject is reported, never dropped from the log. (Memories join this in the
 * remember/recall step.)
 */
export async function rebuildFromEvents(db: Db): Promise<{ events: number; tasks: number; rejected: { id: string; reason: string }[] }> {
  const events = await allEvents(db);
  const { state, rejected } = replay(events);
  const tasks = Object.values(state.tasks);
  await db.batch([db.prepare("DELETE FROM tasks"), ...tasks.map((t) => upsertTask(db, t))]);
  return { events: events.length, tasks: tasks.length, rejected: rejected.map(({ id, reason }) => ({ id, reason })) };
}
