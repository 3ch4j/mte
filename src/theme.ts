// Semantic category palette for the simple terminal UI.
// Every wrapper returns PLAIN text when NO_COLOR is set (non-empty) or the caller passes color = false: not a single
// ANSI byte leaves this module then. Callers pass untrusted text only after clean() (ui.ts, md.ts); the activity label
// here is already cleaned by formatToolActivity.
const RESET = "\x1b[0m";

export const palette = {
  user: "\x1b[38;5;81m",
  assistant: "\x1b[38;5;114m",
  shell: "\x1b[38;5;214m",
  tool: "\x1b[38;5;110m",
  divider: "\x1b[38;5;240m",
  dim: "\x1b[38;5;245m",
  status: "\x1b[38;5;245m",
  accent: "\x1b[38;5;252m",
  bright: "\x1b[38;5;255m",
  diffAdd: "\x1b[38;5;71m",
  diffDel: "\x1b[38;5;203m",
  error: "\x1b[38;5;203m",
  warn: "\x1b[38;5;220m",
  bold: "\x1b[1m",
  italic: "\x1b[3m",
  reset: RESET,
} as const;

// NO_COLOR is honoured when set to anything non-empty; `color === false` is the per-call opt-out (line mode without a TTY).
export const noColor = (color = true) => !color || Boolean(process.env.NO_COLOR);

export const paint = (code: string, text: string, color = true) => (noColor(color) || !text ? text : `${code}${text}${RESET}`);
export const user = (text: string, color = true) => paint(palette.user, text, color);
export const assistant = (text: string, color = true) => paint(palette.assistant, text, color);
export const shell = (text: string, color = true) => paint(palette.shell, text, color);
export const tool = (text: string, color = true) => paint(palette.tool, text, color);
export const badge = (code: string, text: string, color = true) =>
  noColor(color) || !text ? text : `${palette.bold}${code}${text}${RESET}`;
export const divider = (text: string, color = true) => paint(palette.divider, text, color);
export const dim = (text: string, color = true) => paint(palette.dim, text, color);
export const status = (text: string, color = true) => paint(palette.status, text, color);
export const accent = (text: string, color = true) => paint(palette.accent, text, color);
export const bright = (text: string, color = true) => paint(palette.bright, text, color);
export const diffAdd = (text: string, color = true) => paint(palette.diffAdd, text, color);
export const diffDel = (text: string, color = true) => paint(palette.diffDel, text, color);
export const error = (text: string, color = true) => paint(palette.error, text, color);
export const warn = (text: string, color = true) => paint(palette.warn, text, color);
export const bold = (text: string, color = true) => paint(palette.bold, text, color);
export const italic = (text: string, color = true) => paint(palette.italic, text, color);

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const ACTIVITY_MARK = "• "; // 2-column mark; width budgets subtract it

// Simple Braille spinner for the transient activity row, coloured by category:
// shell (`Running ...`), assistant (`Thinking`), or tool (everything else).
// NO_COLOR: static `• <label>` with zero escape bytes.
export function activityRow(label: string, frame: number, color = true): string {
  if (noColor(color)) return `${ACTIVITY_MARK}${label}`;
  const glyph = SPINNER[((frame % SPINNER.length) + SPINNER.length) % SPINNER.length]!;
  const code = label.startsWith("Running ") ? palette.shell : label === "Thinking" ? palette.assistant : palette.tool;
  return `${code}${glyph}${RESET} ${dim(label, color)}`;
}

export const shimmer = activityRow;
