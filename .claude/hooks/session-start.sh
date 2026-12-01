#!/usr/bin/env bash
# SessionStart (startup, /clear, resume, compact): tell Claude where the work stands.
cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || exit 0
branch=$(git branch --show-current 2>/dev/null)
dirty=$(git status --porcelain 2>/dev/null | wc -l)
echo "## Project state (from SessionStart hook)"
echo "- Branch: ${branch:-detached} ($dirty uncommitted file(s))${MTE_ROLE:+ — role: $MTE_ROLE}"
echo "- Next roadmap items (docs/roadmap.md):"
grep -n '^- \[ \]' docs/roadmap.md 2>/dev/null | head -5 | sed 's/^/  /'
prs=$(timeout 8 gh pr list --state open --json number,title,headRefName \
  --jq '.[] | "  #\(.number) \(.title) [\(.headRefName)]"' 2>/dev/null)
echo "- Open PRs:"
echo "${prs:-  (none, or gh unavailable)}"
echo "Reminder: follow the Feature workflow and Test and evidence rules in CLAUDE.md."
exit 0
