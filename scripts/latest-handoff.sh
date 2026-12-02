#!/usr/bin/env bash
# Print the newest session handoff, for Claude Code's SessionStart hook.
#
# Claude Code adds a SessionStart hook's stdout to the new session's context,
# so whatever this prints is the first thing the session knows. Handoffs live
# in context-v/handoffs/, named YYYY-MM-DD_NN-Title.md, so the newest sorts
# last. Read-only: it never writes, and it always exits 0 so a missing or odd
# folder can't block a session from starting.
set -uo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$repo/context-v/handoffs"
latest="$(find "$dir" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_*.md' 2>/dev/null | LC_ALL=C sort | tail -n 1)"
if [ -z "$latest" ]; then
  echo "No session handoff yet in context-v/handoffs/. Run /kay-handoff before finishing this session."
  exit 0
fi
echo "Newest session handoff: context-v/handoffs/$(basename "$latest")"
echo "Read it before starting; run /kay-handoff before finishing."
echo
cat "$latest"
exit 0
