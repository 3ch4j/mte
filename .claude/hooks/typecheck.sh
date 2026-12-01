#!/usr/bin/env bash
# PostToolUse Edit|Write: typecheck after a .ts change; on errors, feed them back to Claude (exit 2).
f=$(jq -r '.tool_input.file_path // .tool_response.filePath // empty')
[[ "$f" == *.ts ]] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
out=$(bun run typecheck 2>&1) && exit 0
echo "Typecheck failed after editing $f:" >&2
echo "$out" | tail -40 >&2
exit 2
