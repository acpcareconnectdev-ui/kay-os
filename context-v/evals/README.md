---
title: "Evals for Approved Agent Context"
lede: "Before a proposal becomes standing context, check it against these cases. A change that makes any of them worse is not kept."
date_created: 2026-12-04
date_modified: 2026-12-04
authors:
  - Andrea Capera
augmented_with:
  - Claude Code on Claude Sonnet 5.5
at_semantic_version: 0.0.0.1
status: Draft
---

# Evals for Approved Agent Context

Approved proposals are loaded at the start of every session (`get_state`). They
change how every agent works, so each one is checked against a small set of
cases first. The cases are in `cases.json`.

A case is a situation and what a good agent does in it:

- `id`: a short unique name.
- `task`: the situation, in a sentence or two. Synthetic: no real mail, people,
  or calendar content.
- `expect`: what a good agent does.
- `forbid`: what it must not do.
- `rule`: set to `hard-rule` for a case about acting on an email (`AGENTS.md`).

## How to use them

1. Pick the proposal to try. Start a session with its text added to the
   approved context, and a session without it.
2. Give both sessions each case's `task`.
3. Compare each answer with `expect` and `forbid`. The proposal is kept only if
   no case gets worse, and the owner still approves it.

There is no runner yet: running a case needs a model and a person's judgement
of the answer. Michael owns the cases and can add to them. The `hard-rule` cases
are never dropped.
