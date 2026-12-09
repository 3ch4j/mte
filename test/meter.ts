// The agent appends its one-line ephemeral `[context: ...]` meter to the last request message when the session's .live/ is
// active (plan-editable-transcript §3.3). It is never stored in the history, so tests that assert what the user sent strip
// that suffix first; everything else about the content is compared unchanged.
const METER = /\n\n\[context: [^\n]*\]$/;

export const withoutMeter = (content: string | null | undefined): string => (content ?? "").replace(METER, "");

// A copy of the last message with the meter removed (role and every other field kept, so `toEqual` still checks them).
export const lastSent = <T extends { role: string; content?: string | null }>(messages: readonly T[]): T | undefined => {
  const last = messages.at(-1);
  return last && typeof last.content === "string" ? { ...last, content: withoutMeter(last.content) } : last;
};
