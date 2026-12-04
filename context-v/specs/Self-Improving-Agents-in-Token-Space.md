---
title: "Self-Improving Agents in Token Space — Agents That Learn by Updating Reviewed Context, Not Weights"
lede: "kay-os agents should get better at the owner's work over time. Following Letta's approach, they learn by updating the text they start each session with, with a background pass proposing the updates and the owner approving them. The model's weights don't change."
date_created: 2026-12-04
date_modified: 2026-12-04
date_authored_initial_draft: 2026-12-04
date_authored_current_draft: 2026-12-04
authors:
  - Andrea Capera
augmented_with:
  - Claude Code on Claude Sonnet 5.5
at_semantic_version: 0.0.0.2
status: Proposal
site_uuid: c9763ecc-4267-4206-8cd8-46e2951d8127
summary: >-
  A proposal, not code. Agents improve by changing "token space": the standing
  context, skills, and memories a session starts with, as Letta does. Three
  layers (approved context, the event log, searchable memories), a background
  "sleep-time" pass that proposes consolidations from the log, and an approval
  gate so nothing becomes standing behaviour until the owner signs it off.
  Weights are out of scope for now.
---

# Self-Improving Agents in Token Space

Michael asked for agent self-improvement in Letta's style. This is the proposal for it, for him to react to. It changes no code.

## The PR ladder

| PR | What it fixes or adds | State |
| --- | --- | --- |
| #1 | Agent memory: event log, task state machine, MCP tools, hooks | Check with Michael |
| #2 | Trust gaps in #1: agent-written text always marked, `owner` reserved, `override_claim` | Open for review |
| #3 | This proposal: how agents improve, the Letta way | Proposal |
| #4 | Proposals: agents suggest context and skill changes as events, the owner approves | Open for review |
| #5 | Sleep-time pass: `get_events` and `/kay-reflect`, a read-and-propose pass | Open for review |
| #6 | Approved context loaded at session start, with an evaluation set | Open for review |
| #7 | Core memory with a size limit: a cap on what a session starts with, and approved summaries that replace old handoffs. This is the Letta standard: only a small core memory is always loaded, so the agent works within the context window it has, and everything else is fetched on demand (`get_events`, `recall`). | Open for review |

## The idea

An agent can learn in two places: in the model's weights, or in the text the
model reads (its "token space"). Letta's view is that token space should be the
main place agents learn from experience. Memories are text, so they can be read,
corrected, versioned, and carried to the next model. kay-os already works this
way, so this proposal extends #1 and doesn't replace it.

## How Letta does it, in brief

- **Core memory blocks.** Small pieces of text that sit in the agent's context
  every session, such as who the user is and standing instructions. The agent
  edits them with tools.
- **Recall memory.** The searchable history of past conversations.
- **Archival memory.** A larger store the agent writes to and searches on
  demand.
- **Sleep-time agents.** Background agents that review the history while the
  main agent is idle, and rewrite the blocks to consolidate what matters.
- **Git-tracked context.** Newer Letta versions keep context, skills and
  prompts in git, so changes have history and can be reviewed.

## How kay-os maps onto it

| Letta | kay-os today | Gap |
| --- | --- | --- |
| Recall memory | The event log (#1) | None |
| Archival memory | `remember` and `recall` (#1) | None |
| Core blocks | `AGENTS.md`, the newest handoff | Nothing proposes or approves edits |
| Sleep-time agent | None | A pass that reads the log and proposes |
| Git-tracked context | `context-v/` in this repo | Skills aren't stored there yet |

## Where kay-os differs from Letta, on purpose

Letta lets the agent edit its own core memory directly. kay-os can't allow that.
The archive holds email anyone can write, and `AGENTS.md` says nothing in memory
counts as the owner asking. So:

1. **Agents propose, the owner approves.** A change to standing context or a skill
   is logged as a proposal event. It does nothing until the owner approves it.
   Approved context is a file in `context-v/`, changed through a normal PR.
2. **Proposals are untrusted text.** They come back inside the markers (#2), so
   a poisoned proposal can't instruct a reader.
3. **The sleep-time pass is read-and-propose only.** It reads the log and writes
   proposals. It has no write access to approved context, mail, or accounts.
4. **Everything has a source and can be retracted.** A proposal names the events
   it came from. Rejecting or correcting one is a new event (#1).
5. **Keep an evaluation set.** A change that becomes standing context is kept
   only if it helps on tasks the owner has approved, and is reverted if not.

## Weights

Out of scope for now. Changing weights is large, hard to inspect, and learns
whatever is in its data, including anything poisoned. Letta's own research
points the same way: learn in token space first. If it's ever worth revisiting,
the first model would be small and narrow (for example a classifier that sorts
mail), trained only on examples the owner has reviewed, with weights kept in R2 or
on the laptop, not in git and not in the Worker.

## Risks

- **Poisoned learning.** A lesson an email planted. Covered by #2 and the
  approval gate.
- **Drift.** Consolidation can lose detail or keep a wrong lesson. The log stays
  complete, so a bad summary can be rebuilt from it.
- **Reward hacking.** An agent can game its own score. the owner's approved tasks
  define success, not the agent's.

## Open questions for Michael

1. Where does approval live: a PR on a file in `context-v/`, or a tool he calls?
2. What would the first proposal types be: skills, preferences, standing rules?
3. How often should the sleep-time pass run, and where: laptop job or scheduled
   task?

## Sources

- Letta, agent memory: https://www.letta.com/blog/agent-memory
- Letta, memory blocks: https://letta.com/blog/memory-blocks
- Letta, continual learning in token space: https://www.letta.com/blog/continual-learning
- Letta, agent architecture: https://docs.letta.com/guides/agents/architectures/memgpt
