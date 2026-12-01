#!/usr/bin/env bash
# PreToolUse Skill|Bash|Edit|Write: enforce the CLAUDE.md workflow rules.
# A guardrail against forgetting the rules, not a security boundary.
in=$(cat)
deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}
tool=$(jq -r '.tool_name' <<<"$in")
cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null

case "$tool" in
Skill)
  case "$(jq -r '.tool_input.skill // ""' <<<"$in")" in
    simplify|code-review|*:simplify|*:code-review)
      deny "CLAUDE.md: only the owner runs /simplify and /code-review. Tell the owner the PR is ready instead." ;;
  esac ;;

Edit|Write)
  # Start the implementer session with MTE_ROLE=implementer to turn this on.
  [[ "$MTE_ROLE" == "implementer" ]] || exit 0
  f=$(jq -r '.tool_input.file_path // ""' <<<"$in")
  [[ "$f" == "$PWD/test/"* || "$f" == test/* ]] \
    && deny "CLAUDE.md: the implementer never edits the coordinator's tests. If a test looks wrong, raise it with the coordinator." ;;

Bash)
  cmd=$(jq -r '.tool_input.command // ""' <<<"$in")
  if grep -Eq '(^|[;&|(])[[:space:]]*([A-Za-z_]+=("[^"]*"|[^[:space:]]*)[[:space:]]+)*git[[:space:]]+(commit|push)\b' <<<"$cmd"; then
    [[ "$(git branch --show-current 2>/dev/null)" == "main" ]] \
      && deny "CLAUDE.md: never commit or push on main. Create a feature branch off main first."
    grep -Eq 'git[[:space:]]+push\b.*[[:space:]:+](main|refs/heads/main)([[:space:]]|$)' <<<"$cmd" \
      && deny "CLAUDE.md: never push to main directly. Merge through the PR (gh pr merge --squash)."
  fi
  if grep -Eq '(^|[;&|(])[[:space:]]*([A-Za-z_]+=("[^"]*"|[^[:space:]]*)[[:space:]]+)*gh[[:space:]]+pr[[:space:]]+merge\b' <<<"$cmd"; then
    # PR number if given, else gh uses the current branch's PR.
    pr=$(grep -Eo 'gh[[:space:]]+pr[[:space:]]+merge[[:space:]]+[0-9]+' <<<"$cmd" | grep -Eo '[0-9]+$')
    checks=$(timeout 20 gh pr checks $pr --json name,bucket 2>/dev/null)
    [[ -z "$checks" || "$checks" == "[]" ]] \
      && deny "CLAUDE.md: no CI results found for this PR's head commit. Do not merge without green CI."
    # The owner may waive named checks for one PR, e.g. MTE_WAIVE_CI="test (macos-latest)" gh pr merge 12 --squash
    waived=$(grep -Eo 'MTE_WAIVE_CI="[^"]*"' <<<"$cmd" | sed 's/^MTE_WAIVE_CI="//; s/"$//')
    bad=$(jq -r --arg w "$waived" '
      ($w | split(",") | map(gsub("^ +| +$"; ""))) as $ws
      | .[] | select(.bucket != "pass" and .bucket != "skipping")
      | select(.name as $n | $ws | any(. == $n) | not)
      | "\(.name): \(.bucket)"' <<<"$checks")
    [[ -n "$bad" ]] && deny "CLAUDE.md: CI is not green on the PR head commit:
$bad
Fix it or wait. A waiver comes only from the owner, for this PR only; then prefix MTE_WAIVE_CI=\"<check name>\" and record the waiver in the evidence page."
  fi ;;
esac
exit 0
