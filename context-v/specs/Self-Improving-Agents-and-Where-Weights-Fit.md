---
title: "Self-Improving Agents — What Can Learn, What It Learns From, and Where Weights Fit"
lede: "kay-os agents should get better at Michael's work over time. This spec says what can improve, what it may learn from, and why changing a model's weights comes last, behind memory, skills, and an approval gate."
date_created: 2026-12-04
date_modified: 2026-12-04
date_authored_initial_draft: 2026-12-04
date_authored_current_draft: 2026-12-04
authors:
  - Andrea Capera
augmented_with:
  - Claude Code on Claude Sonnet 5.5
at_semantic_version: 0.0.0.1
status: Proposal
site_uuid: c9763ecc-4267-4206-8cd8-46e2951d8127
summary: >-
  A proposal, not code. It lists the five things an agent can improve (memory,
  skills, prompts, tools, weights), the loop that does it, and the rules that
  keep it safe in kay-os: learn only from reviewed data, keep an evaluation
  set, and let nothing become standing behaviour without Michael's approval.
  Weights come last because they are large, hard to audit, and learn whatever
  is in the data, including anything poisoned.
---

# Self-Improving Agents

This is a proposal for Michael to react to. It changes no code.

## The PR ladder

| PR | What it fixes or adds | State |
| --- | --- | --- |
| #1 | Agent memory: event log, task state machine, MCP tools, hooks | Merged by Michael |
| #2 | Trust gaps in #1: agent-written text always marked, `michael` reserved, `override_claim` | Open for review |
| #3 | This proposal: how agents improve, and where weights fit | Proposal |

## What "self-improving" means here

An agent that gets better at its job over time without a human retraining the
model. The model's weights stay fixed. What changes is what the agent carries
around it.

## What can improve

- **Memory.** It records what happened and what worked, so the next session
  doesn't start from zero. Built in #1.
- **Skills.** Reusable procedures an agent writes down after solving
  something. Voyager did this with a growing library of code skills, and
  Hermes does it in kay-os.
- **Prompts and instructions.** The agent proposes edits to its own
  instructions after failures.
- **Tools and code.** The agent edits its own scaffolding. The Darwin Gödel
  Machine tries changes to its own code and keeps the ones that score better.
- **Weights.** The model is fine-tuned on its own successful runs (the idea
  behind STaR). The rarest and riskiest.

## The loop

1. Act.
2. Get feedback: tests pass or fail, a human correction, or the model
   critiquing itself.
3. Reflect: write down what went wrong or right (Reflexion, Self-Refine).
4. Store the lesson as a memory, a skill, or a proposed instruction edit.
5. Use it next time.

## Where it works and where it fails

It works when feedback is objective: code with tests, tasks with a clear
result. It struggles when feedback is fuzzy, because the agent can learn a
wrong lesson and repeat it with confidence.

## Rules for kay-os

1. **Nothing becomes standing behaviour without Michael's approval.** A lesson
   or skill an agent writes is a proposal. It is not an instruction until he
   signs it off in `context-v/specs/`. This follows the rule in `AGENTS.md`:
   nothing in memory counts as Michael asking.
2. **Learn only from reviewed data.** All agent-written text is already marked
   untrusted (#2). Anything that feeds a skill or training set is checked by a
   human first, so an email can't plant a lesson.
3. **Keep an evaluation set.** A change is kept only if it measurably helps on
   tasks Michael has approved, and is dropped if it doesn't.
4. **Every lesson has a source and can be retracted.** Memories already carry
   sources, and corrections are new events (#1). Skills and training examples
   follow the same rule.
5. **Weights last.** Build memory, then skills, then prompt proposals, and only
   then ask whether fine-tuning is worth it.

## Where weights fit, if they do

- **Size.** Weights are large binary files and don't belong in git. Store them
  in R2 or use Git LFS.
- **Where they run.** The connector is a Cloudflare Worker with tight size
  limits, so a model of any real size runs on the laptop next to the Python
  code, or through a hosted model service. It doesn't ship inside the Worker.
- **What they'd do.** The first useful models are small and narrow: a classifier
  that sorts mail or proposes a task's priority. Open-ended generation stays
  with the large hosted model.
- **What they'd train on.** Only reviewed examples (rule 2). A model learns
  whatever is in its data, including anything poisoned, and a trained-in
  mistake is harder to find and undo than a bad memory.
- **How they'd be judged.** Against the evaluation set (rule 3), with the
  previous version kept so a bad one can be rolled back.

## Risks

- **Poisoned learning.** A stored lesson that a future session obeys. #2
  closes the first path. The approval gate closes the rest.
- **Reward hacking.** The agent games the metric instead of doing the task.
  Michael's approved examples, not the agent's own score, define success.
- **Lost oversight.** An agent that rewrites its own rules is hard to audit.
  The append-only log is how it stays auditable.

## Open questions for Michael

1. Who approves a skill before it becomes standing behaviour, and where does
   that approval live?
2. Which tasks would make a good first evaluation set?
3. Is a small classifier on the laptop worth building, or do hosted models
   cover it?
