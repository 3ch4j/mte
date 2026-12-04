// The monochrome `fx-dark` palette and the activity-row shimmer. See docs/architecture.md §7c.
// Every wrapper returns PLAIN text when NO_COLOR is set (non-empty) or the caller passes color = false: not a single
// ANSI byte leaves this module then. Callers pass untrusted text only after clean() (ui.ts, md.ts); the activity label
// here is already cleaned by formatToolActivity.
const RESET = "\x1b[0m";

export const palette = {
  divider: "\x1b[38;5;240m",
  dim: "\x1b[38;5;245m",
  status: "\x1b[38;5;245m",
  accent: "\x1b[38;5;252m",
  bright: "\x1b[38;5;255m",
  diffAdd: "\x1b[38;5;71m",
  diffDel: "\x1b[38;5;167m",
  error: "\x1b[38;5;167m",
  warn: "\x1b[38;5;220m",
  bold: "\x1b[1m",
  italic: "\x1b[3m",
  reset: RESET,
} as const;

// NO_COLOR is honoured when set to anything non-empty; `color === false` is the per-call opt-out (line mode without a TTY).
export const noColor = (color = true) => !color || Boolean(process.env.NO_COLOR);

export const paint = (code: string, text: string, color = true) => (noColor(color) || !text ? text : `${code}${text}${RESET}`);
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

const SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ACTIVITY_BULLET = "⏺";
export const ACTIVITY_MARK = `${ACTIVITY_BULLET} `; // every shimmer row starts with this 2-column mark; width budgets subtract it

// The transient activity row: a 3-cell brightness wave (dim → accent → bright → accent → dim) travelling across the
// label, with a pulsing bullet. `frame` is the 100 ms tick; the same frame always draws the same row. The bullet is the
// activity mark, the label carries the wave. NO_COLOR: exactly `⏺ <label>`, no escape bytes.
export function shimmer(label: string, frame: number, color = true): string {
  if (noColor(color)) return `${ACTIVITY_MARK}${label}`;
  const cells = [...SEG.segment(label)].map((g) => g.segment);
  const n = cells.length;
  const span = n + 4; // the wave starts two cells before the label and leaves it two cells after
  const phase = ((frame % span) + span) % span;
  const center = phase - 2;
  const band = (i: number) => {
    const d = Math.abs(i - center);
    return d === 0 ? palette.bright : d === 1 ? palette.accent : palette.dim;
  };
  let out = `${frame % 2 === 0 ? palette.accent : palette.bright}${ACTIVITY_BULLET}${RESET} `;
  let run = "";
  let code: string | undefined;
  const flush = () => {
    if (run) out += `${code}${run}${RESET}`;
    run = "";
  };
  for (let i = 0; i < n; i++) {
    const c = band(i);
    if (c !== code) {
      flush();
      code = c;
    }
    run += cells[i]!;
  }
  flush();
  return out;
}
