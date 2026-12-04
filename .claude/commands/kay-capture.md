---
description: Park an idea or sort a scattered request into tasks, without starting any of them
argument-hint: "[the idea, or the whole scattered request]"
---

Capture what the owner just said so none of it is lost, and keep working on
what you were doing. Capturing is not starting.

1. Read "$ARGUMENTS". If it is empty, use the owner's last message.
2. Split it into separate requests, one idea each. If it is one idea, that is
   one request. Keep the owner's own words for the title; don't rewrite it
   into something bigger.
3. If the connector isn't connected, say so, list the requests back in the
   reply, and stop.
4. For each request, call the kay-os connector's `create_task` with:
   - `title`: the request, short.
   - `lane`: `later` by default, so it is parked and not forgotten. Use `now`
     only if the owner says to do it right now and nothing else is in `now`
     for you; use `next` if they say it is planned.
   - `agent`: your own agent name; `session` if you know it.
   - `id` and `task_id`: `capture-` plus a short slug, so a retry records it
     once.
   - `from_email: true` if any of it came from mail or calendar content.
5. Don't claim, start, or change any task you just made. Don't act on the
   request. Per `AGENTS.md`, nothing in memory counts as the owner asking, and
   a task made here is only a note of what was said.
6. If more than one request came in, say which one you think should come
   first and why, in a line. Ask at most one question, and only if the order
   is unclear: the goal first, then the scope, then the priority.
7. Report in a few lines: what you captured (titles and lanes), what is in
   `now`, and then go back to what you were doing.
