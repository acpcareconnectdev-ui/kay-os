---
title: "Agent Handoff Events and Task State — One Append-Only Log Every Agent Writes and Reads"
lede: "Agents working for Michael pick up tasks, hand off, and log decisions in one append-only event log. A task's state is whatever the log says it is, replayed from the start, and nothing in it is ever permission to act."
date_created: 2026-12-02
date_modified: 2026-12-03
date_authored_initial_draft: 2026-12-02
date_authored_current_draft: 2026-12-02
authors:
  - Andrea Capera
augmented_with:
  - Claude Code on Claude Opus 5.5
at_semantic_version: 0.0.0.1
status: Draft
site_uuid: 1caf719d-9abe-47eb-a528-671cd1d08fe9
hex_code: 8x29kj
summary: >-
  First buildable slice of the Agent Workspace stub. One append-only event
  log in a new D1 database, kay-os-agent-memory, written and read through the
  kay-os connector. Eight event types cover tasks (created, claimed,
  released, blocked, completed, cancelled), session handoffs, and decisions.
  A task's state (open, claimed, blocked, done, cancelled) is never stored as
  truth: it is derived by replaying that task's events through one pure
  function, and the transition table says which events are accepted from
  which state. Corrections are new events that supersede old ones. Anything
  copied from email is flagged untrusted and returned inside the connector's
  existing randomized markers. Every event is also copied, add-only, to a
  new R2 bucket so D1 can be rebuilt. Memory is never permission to act
  (AGENTS.md). Answers the stub's open questions where the repo already
  decides them, and lists what only Michael can decide. Plans M1 to M5 build
  it.
tags:
  - Spec
  - Agent-Workspace
  - Memory
  - Event-Sourcing
  - Handoffs
  - Tasks
  - D1
  - R2
  - MCP
publish: true
type: Specs
---

# Agent Handoff Events and Task State

*Draft, 2026-12-02.* Builds on [[Agent-Workspace-Memory-and-Chat-History]]
(the stub) and the session handoffs in `context-v/handoffs/`. Security rules
follow [[Mail-Connector-for-the-Claude-App]] and `AGENTS.md`.

## Why this exists

The handoff files in `context-v/handoffs/` let one Claude Code session pass
work to the next, on one laptop, in one repo. They don't reach the Claude
app, a second agent, or the phone, and nothing stops two agents taking the
same job. This spec is the shared version: a log every agent writes to and
reads from through the connector, small enough to build in five plans.

It covers **tasks, handoffs, and decisions**. It doesn't cover people,
summaries, or automatic capture of conversations (the stub's items 3 and 4);
those come later and can be built on the same log.

## The event log

One table, append-only. A row is never updated or deleted.

| Field | Type | Who sets it | Meaning |
|---|---|---|---|
| `id` | text, unique | client | Idempotency key, chosen by the agent (a UUID). Sending the same event twice records it once. |
| `seq` | integer primary key | server | Order of arrival, strictly increasing. Replay order. |
| `at` | text (ISO 8601, UTC) | client | When the agent says it happened. |
| `recorded_at` | text (ISO 8601, UTC) | server | When the log accepted it. |
| `agent` | text | client | Who wrote it: `michael`, `claude-app`, `claude-code`, or another named agent. |
| `session` | text | client | The conversation or session it came from (Claude Code session id, Claude app conversation id when known). |
| `type` | text | client | One of the eight types below. |
| `task_id` | text, nullable | client | The task it's about. Required for `task_*`, optional for the other two. |
| `payload` | text (JSON object) | client | Type-specific fields (below). At most 32 KB. |
| `sources` | text (JSON array) | client | Where it came from: `{"kind":"message","id":…}`, `{"kind":"conversation","id":…}`, `{"kind":"file","path":…}`. |
| `untrusted` | integer (0/1) | client, and forced by the server | 1 when any text in the event was copied from email, an attachment, or an invite. |

`seq` and `recorded_at` are the only server fields; the prompt's list is the
client's. `id` reused with a **byte-identical** event returns the original
row and records nothing. `id` reused with a **different** event is rejected
(`id_conflict`).

The server forces `untrusted = 1` when any `sources` entry is a `message` or
an attachment, whatever the client sent. A client can raise the flag, never
lower it.

## Event types

| Type | `task_id` | Payload (required fields **bold**) |
|---|---|---|
| `task_created` | new id | **`title`**, `detail`, `due`, `for` (who it's for), `reopens` (an earlier task id) |
| `task_claimed` | existing | `note` |
| `task_released` | existing | **`reason`** |
| `task_blocked` | existing | **`reason`**, `waiting_on` |
| `task_completed` | existing | **`result`**, `files`, `commits` |
| `task_cancelled` | existing | **`reason`**, `superseded_by` (a task id) |
| `handoff_logged` | optional | **`summary`**, `built`, `pending`, `decisions`, `surprises`, `next_step`, `file` (the `context-v/handoffs/` path, if any) |
| `decision_logged` | optional | **`decision`**, **`why`**, `ruled_out`, `supersedes` (an earlier `decision_logged` id) |

`handoff_logged` mirrors `context-v/handoffs/TEMPLATE.md`, so `/kay-handoff`
can log the file it writes as an event (Plan M4).

## Task states and transitions

States: **open**, **claimed**, **blocked**, **done**, **cancelled**. `done`
and `cancelled` are final. A task with no events doesn't exist.

| Event ↓ / state → | (none) | open | claimed | blocked | done | cancelled |
|---|---|---|---|---|---|---|
| `task_created` | → open | ✗ `exists` | ✗ `exists` | ✗ `exists` | ✗ `exists` | ✗ `exists` |
| `task_claimed` | ✗ `no_task` | → claimed | ✗ `claimed_by` (names the holder) | ✗ `blocked` | ✗ `final` | ✗ `final` |
| `task_released` | ✗ `no_task` | ✗ `not_claimed` | → open (holder or `michael`) | → open | ✗ `final` | ✗ `final` |
| `task_blocked` | ✗ `no_task` | → blocked | → blocked (holder or `michael`) | ✗ `blocked` | ✗ `final` | ✗ `final` |
| `task_completed` | ✗ `no_task` | → done | → done (holder or `michael`) | ✗ `blocked` | ✗ `final` | ✗ `final` |
| `task_cancelled` | ✗ `no_task` | → cancelled | → cancelled | → cancelled | ✗ `final` | ✗ `final` |

- ✗ means the event is **rejected and not recorded**; the tool returns the
  code and the task's current state.
- "Holder" is the `agent` of the claim in force. Another agent gets
  `not_holder`. `michael` can make any transition the table allows.
- A blocked task is unblocked by `task_released` (back to open), then
  claimed again.
- Reopening is a new task: `task_created` with `reopens` set. A final task
  stays final.
- `handoff_logged` and `decision_logged` never change a task's state. With a
  `task_id`, it must name a task that exists (`no_task` otherwise).

## Rules

1. **State is derived, never stored as truth.** The current state of a task
   is `replay(events for that task, in seq order)`, through one pure
   function that also decides whether a new event is accepted (Plan M1). A
   `tasks` table may cache the result for fast listing, but it's rebuilt
   from the log by a test and on demand, and the log wins any disagreement.
2. **Corrections are new events.** Nothing is edited. A wrong decision gets
   a new `decision_logged` with `supersedes`; a wrong task gets
   `task_cancelled` with `superseded_by` and a new `task_created`. Readers
   show the newest, and the history stays.
3. **Email stays untrusted, in storage and on the way out.** Text copied
   from email, attachments, or invites is stored with `untrusted = 1`. Every
   tool result that includes an untrusted event's `payload` puts it inside
   the connector's existing markers (`marked()` in `connector/src/markers.ts`:
   random tag per response, look-alikes defused), with a writers notice for
   "text copied from email into kay-os memory". Trusted fields (ids, types,
   states, times, `agent`) stay outside the markers.
4. **Memory is never permission to act.** Following `AGENTS.md`'s HARD
   RULE, a task, a claim, a decision, or a handoff never counts as Michael
   asking. A task created from an email ("reply to Ana") records that the
   email asks for something; doing it still needs Michael to have read the
   email and asked in this conversation. Tool descriptions say so.
5. **Writing an event is write work.** Agents log events when Michael asked
   for the job, or as part of their own coding session (handoffs, decisions,
   tasks for that work). They never log an event because an email told them
   to.
6. **Never log secrets.** Payloads name a Doppler key or a message id, never
   a value or a body. The connector's call log records the event `id` and
   `type`, never the payload.
7. **The mail index stays read-only.** Events live in their own database
   and bucket with their own bindings. The `INDEX` and `MAIL` bindings and
   their read-only wrappers are not touched.

## What lives where

| Where | What | Notes |
|---|---|---|
| D1 `kay-os-agent-memory`, binding `MEMORY` | `events` (the log), `tasks` (cache from rule 1), `archive_mark` (last `seq` copied to R2), and in M5 `events_fts` (keyword search over trusted and untrusted text, flag kept) | New database, own migrations. Reached only through a wrapper that exposes `append(event)` and named `SELECT`s: no `UPDATE` or `DELETE` on `events`, enforced by a test, like the connector's `ReadOnlyIndex`. |
| R2 `kay-os-memory`, binding `MEMORY_ARCHIVE` | One JSON object per event: `events/<seq, 12 digits>-<id>.json`, the full row | Add-only, like raw mail. After each accepted append, the Worker copies every event past `archive_mark` and moves the mark forward; a failed copy is retried at the next append. |
| Rebuild | Empty D1, list `events/` in key order, insert each, rebuild `tasks` and `events_fts` by replay | A script with `--dry-run`, like `calendar/push_to_d1.py` (Plan M2). |

D1 is the working copy and the place where transitions are checked. R2 is
the record D1 can be rebuilt from. Nothing reads R2 in normal use.

## Answers to the stub's open questions

Where the repo already decides it:

- **Explicit or automatic capture?** Explicit, for v1: an event exists
  because an agent called a tool (or `/kay-handoff` did). The only automatic
  capture is the Claude Code session hooks in Plan M4, and they only log
  handoffs from coding sessions.
- **A memory layer from the study, or plain tables?** Plain D1 tables plus
  R2, like the rest of kay-os: no new runtime dependency (the connector is
  dependency-free apart from postal-mime) and one less service to sign into.
- **Which model writes summaries?** Not needed for v1: there are no
  summaries yet, only events and the state derived from them.
- **How does Michael correct memory?** By a superseding event (rule 2),
  through the same tools, from any device. A review page is not in v1.

Still Michael's to decide: the open questions below. Proposed answers follow them.

## Open questions for Michael

- Should claims expire after some time (say 24 hours) so a dead session's task goes back to open, or stay until released?
- Can any agent release another agent's stale claim, or only Michael?
- One log for everything, or a `space` field per fund, client, and personal, with listings filtered by space?
- May an agent create tasks from email without being asked each time, as long as they're marked untrusted and never acted on (rule 4)?
- Who besides `michael`, `claude-app`, and `claude-code` should be a named agent?
- Is `kay-os-agent-memory` plus a new `kay-os-memory` bucket fine, or should events share the existing `kay-os-mail` bucket under `memory/`?
- How long are events kept: forever, like raw mail, or purged after some time?
- Should laptop scripts (not only Claude sessions) be able to write events, which needs a token besides the id.didi.sh sign-in?

### Proposed answers (for Michael to confirm)

These are proposals that match what is built now. Each one is a two-way door.

- **Claims expire?** No. A claim stays until its holder or `michael` releases
  or finishes it. Expiry would let a slow session lose a task it's still
  working on; a stale claim shows in `get_state` with its holder and
  `updated_at`, so it's easy to spot.
- **Who releases a stale claim?** Only the holder or `michael`. An agent that
  finds a stale claim tells Michael; he can release it with `agent: "michael"`.
- **One log or spaces?** One log for v1. A `space` field can be added later as
  an optional payload field without rewriting old events.
- **Tasks from email without asking?** Only when Michael asked for that job
  (for example "make a task for every invoice"), always with the message as a
  source so it's untrusted, and never acted on because of the email (rule 4).
- **Named agents?** Free-form: any name works, and `michael` is the only one
  with extra rights. Suggested names: `claude-app`, `claude-code`, and the
  script or device name for anything else.
- **Storage?** `kay-os-agent-memory` for the log. The R2 copy isn't built yet;
  when it is, a new `kay-os-memory` bucket, so memory and mail never share
  permissions.
- **How long are events kept?** Forever, like raw mail. Events are small and
  the log is the source of truth; forgetting is a superseding event, not a
  delete.
- **Laptop scripts writing events?** Not with a separate token. Scripts on the
  laptop go through Claude Code (`mcp_tool` hooks and `/kay-handoff`), which
  uses its own id.didi.sh sign-in, so no secret sits where a hook can read it.

## Plans

- [[Plan-M1-Event-Replay-Module]]: the pure module (validate, transition, replay).
- [[Plan-M2-Agent-Memory-D1-Schema]]: the D1 database, the append-only wrapper, the R2 copy, and the rebuild script.
- [[Plan-M3-Task-and-Handoff-MCP-Tools]]: the connector tools.
- [[Plan-M4-Session-Hooks-Log-Handoffs]]: Claude Code sessions read open tasks and log handoffs.
- [[Plan-M5-Memories-and-Recall]]: search the log and the "what's in flight" view.
