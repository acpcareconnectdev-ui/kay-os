---
description: Write a session handoff to context-v/handoffs/ so the next session starts where this one stopped
argument-hint: "[short title]"
---

Write a handoff for this session, following `context-v/handoffs/TEMPLATE.md`.

1. Read `context-v/handoffs/TEMPLATE.md` and `context-v/handoffs/index.md`.
2. Gather the facts from this session and the repo, not from memory alone:
   `git branch --show-current`, `git status --short`,
   `git log --oneline` for commits made this session, and
   `git config user.name` for the author.
3. Name the file `context-v/handoffs/YYYY-MM-DD_NN-Title-In-Words.md`: today's
   date, `NN` one more than the highest number already used today (`01` if
   none), and the title in Title-Case words joined by hyphens. Use
   "$ARGUMENTS" as the title if given; otherwise choose one.
4. Fill every section of the template. Keep it short and factual: what was
   built (files and commits), what is pending, decisions with their reasons,
   what broke or surprised us, and one concrete first step for the next
   session. Write "Nothing" in a section rather than leaving it out.
5. Follow `AGENTS.md`: no email contents, calendar details, attendee names,
   or secrets. Refer to a message by its id and a secret by its key name.
6. Add a line at the top of the list in `context-v/handoffs/index.md`:
   `* [Title](file.md) - the lede`.
7. Don't commit. Show the file's path and say it's ready for review.
