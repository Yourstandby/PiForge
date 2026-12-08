/**
 * Minimal ANSI SGR → styled-span renderer for the terminal panel.
 *
 * xterm.js would be the "real" answer, but it is a heavy dependency for a
 * read-only log view; the panel only needs colors/attributes on already
 * complete lines. Unsupported sequences (cursor movement, cursor addressing,
 * OSC titles, device control) are dropped so log text stays readable.
 *
 * Everything here is a single linear scan: no regular expressions and no
 * split/map/join, because a 4 MB build log used to cost ~250 ms in the
 * renderer (§perf: scripts/perf-hotpaths.mjs, 2026-11-29 baseline).
 *
 * No allocation on the hot path either (§perf: 2026-12-01): SGR params are
 * decoded into one reused Float64Array instead of a number[] per sequence,
 * cleared style fields are set to undefined instead of `delete`d (which put
 * the state object in dictionary mode), normalization skips its two copying
 * passes when there is nothing to normalize, and the plain-text run is pushed
 * inline. 4 MB log: 165 ms → 60 ms here, 183 ms → 59 ms in isolation.
 */

export interface AnsiSpan {
  text: string;
  /** CSS color for the foreground. */
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** 16-color palette tuned for a light background (ANSI order 30-37, 90-97). */
const ANSI_16: readonly string[] = [
  "#1f2937", // black
  "#c02a2a", // red
  "#15803d", // green
  "#a16207", // yellow
  "#1d4ed8", // blue
  "#7e22ce", // magenta
  "#0e7490", // cyan
  "#6b7280", // white
  "#4b5563", // bright black
  "#dc2626", // bright red
  "#16a34a", // bright green
  "#ca8a04", // bright yellow
  "#2563eb", // bright blue
  "#9333ea", // bright magenta
  "#0891b2", // bright cyan
  "#374151", // bright white
];

const ESC = "\u001b";
const OSC_START = "\u001b]";
const CODE_ESC = 27;
const CODE_BEL = 7;
const CODE_CR = 13;
const CODE_LF = 10;
const CODE_QUESTION = 63; // "?"
const CODE_SEMICOLON = 59; // ";"
const CODE_CSI = 91; // "["
const CODE_SGR = 109; // "m"
const CODE_BACKSLASH = 92; // "\\"

/** 256-color palette entry → CSS color. */
function color256(index: number): string {
  if (index < 0) return ANSI_16[0];
  if (index < 16) return ANSI_16[index];
  if (index >= 232) {
    const level = 8 + (Math.min(index, 255) - 232) * 10;
    return `rgb(${level}, ${level}, ${level})`;
  }
  const n = index - 16;
  const steps = [0, 95, 135, 175, 215, 255];
  const r = steps[Math.floor(n / 36) % 6];
  const g = steps[Math.floor(n / 6) % 6];
  const b = steps[n % 6];
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Drop OSC sequences (titles, hyperlinks) and CR-overwrite artifacts, which
 * otherwise show up as garbage in a log view.
 */
export function normalizeTerminalText(input: string): string {
  // Logs usually carry neither OSC sequences nor carriage returns; then both
  // passes below are the identity, so skip them (they cost a full copy each).
  const dropped = input.indexOf(OSC_START) === -1 ? input : dropOscSequences(input);
  return dropped.indexOf("\r") === -1 ? dropped : collapseCarriageReturns(dropped);
}

/** `ESC ] … (BEL | ESC \\)` → dropped; an unterminated OSC stays as it is. */
function dropOscSequences(input: string): string {
  let out = "";
  let index = 0;
  while (index < input.length) {
    const start = input.indexOf(`${ESC}]`, index);
    if (start === -1) return out + input.slice(index);
    out += input.slice(index, start);
    let scan = start + 2;
    let end = -1;
    while (scan < input.length) {
      const code = input.charCodeAt(scan);
      if (code === CODE_BEL) {
        end = scan + 1;
        break;
      }
      if (code === CODE_ESC) {
        if (input.charCodeAt(scan + 1) === CODE_BACKSLASH) end = scan + 2;
        break;
      }
      scan += 1;
    }
    if (end === -1) {
      // Not an OSC after all: keep both characters and keep looking.
      out += input.slice(start, start + 2);
      index = start + 2;
      continue;
    }
    index = end;
  }
  return out;
}

/**
 * Progress bars rewrite a line with \r; only the final state matters. Runs of
 * \r before a newline are dropped, and a mid-line \r discards what precedes it.
 */
function collapseCarriageReturns(text: string): string {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) {
      lines.push(overwrittenTail(text.slice(start)));
      return lines.join("\n");
    }
    let line = text.slice(start, newline);
    let end = line.length;
    while (end > 0 && line.charCodeAt(end - 1) === CODE_CR) end -= 1;
    line = line.slice(0, end);
    lines.push(overwrittenTail(line));
    start = newline + 1;
  }
}

/** A trailing CR is just a line ending; text before a mid-line CR is overwritten. */
function overwrittenTail(line: string): string {
  const last = line.lastIndexOf("\r");
  if (last === -1) return line;
  return last === line.length - 1 ? line.slice(0, last) : line.slice(last + 1);
}

/** Remove every escape sequence (for plain-text fallbacks / measurement). */
export function stripAnsi(input: string): string {
  const text = normalizeTerminalText(input);
  const chunks: string[] = [];
  let index = 0;
  while (index < text.length) {
    const esc = text.indexOf(ESC, index);
    if (esc === -1) {
      chunks.push(text.slice(index));
      break;
    }
    if (esc > index) chunks.push(text.slice(index, esc));
    const end = csiEnd(text, esc);
    if (end === -1) {
      chunks.push(ESC);
      index = esc + 1;
    } else {
      index = end;
    }
  }
  return chunks.join("");
}

/** Index just past a full `ESC [ params intermediates final` sequence, or -1. */
function csiEnd(text: string, esc: number): number {
  if (text.charCodeAt(esc + 1) !== CODE_CSI) return -1;
  let j = esc + 2;
  for (;;) {
    const code = text.charCodeAt(j);
    if ((code >= 48 && code <= 57) || code === CODE_SEMICOLON || code === CODE_QUESTION) {
      j += 1;
      continue;
    }
    break;
  }
  for (;;) {
    const code = text.charCodeAt(j);
    if (code >= 32 && code <= 47) {
      j += 1;
      continue;
    }
    break;
  }
  const final = text.charCodeAt(j);
  if (j < text.length && final >= 64 && final <= 126) return j + 1;
  return -1;
}

interface StyleState {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

function applySgr(state: StyleState, params: ArrayLike<number>, length: number): void {
  for (let i = 0; i < length; i += 1) {
    const code = params[i];
    // Cleared fields are set to undefined, never `delete`d: `delete` turns the
    // state object into dictionary mode and every later read becomes slow.
    if (code === 0) {
      state.fg = undefined;
      state.bg = undefined;
      state.bold = undefined;
      state.dim = undefined;
      state.italic = undefined;
      state.underline = undefined;
    } else if (code === 1) state.bold = true;
    else if (code === 2) state.dim = true;
    else if (code === 3) state.italic = true;
    else if (code === 4) state.underline = true;
    else if (code === 22) {
      state.bold = undefined;
      state.dim = undefined;
    } else if (code === 23) state.italic = undefined;
    else if (code === 24) state.underline = undefined;
    else if (code >= 30 && code <= 37) state.fg = ANSI_16[code - 30];
    else if (code === 39) state.fg = undefined;
    else if (code >= 40 && code <= 47) state.bg = ANSI_16[code - 40];
    else if (code === 49) state.bg = undefined;
    else if (code >= 90 && code <= 97) state.fg = ANSI_16[code - 90 + 8];
    else if (code >= 100 && code <= 107) state.bg = ANSI_16[code - 100 + 8];
    else if (code === 38 || code === 48) {
      const target = code === 38 ? "fg" : "bg";
      if (params[i + 1] === 5) {
        state[target] = color256(params[i + 2] ?? 0);
        i += 2;
      } else if (params[i + 1] === 2) {
        state[target] = `rgb(${params[i + 2] ?? 0}, ${params[i + 3] ?? 0}, ${params[i + 4] ?? 0})`;
        i += 4;
      } else {
        i += 1;
      }
    }
  }
}

/**
 * Scratch buffer for SGR params. `ESC [ 0m` appears thousands of times in a
 * build log; allocating a number[] per sequence is what made this slow.
 * Reused across calls — parseAnsi never re-enters itself.
 */
const SGR_SCRATCH = new Float64Array(64);
/** Not enough slots in the scratch buffer. */
const SGR_SLOW = -1;

/**
 * Read `ESC [ 1;31m` params straight out of `text[start, end)` into
 * SGR_SCRATCH; empty entries mean 0, "?" is ignored. Returns the param count,
 * or SGR_SLOW when the sequence needs Number() semantics instead.
 */
function readSgrParams(text: string, start: number, end: number): number {
  let count = 0;
  let value = 0;
  let digits = 0;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code === CODE_QUESTION) continue;
    if (code === CODE_SEMICOLON) {
      if (count >= SGR_SCRATCH.length) return SGR_SLOW;
      SGR_SCRATCH[count] = digits === 0 ? 0 : value;
      count += 1;
      value = 0;
      digits = 0;
      continue;
    }
    // Absurdly long numbers keep Number() semantics instead of wrapping.
    if (digits >= 15) return SGR_SLOW;
    value = value * 10 + (code - 48);
    digits += 1;
  }
  if (count >= SGR_SCRATCH.length) return SGR_SLOW;
  SGR_SCRATCH[count] = digits === 0 ? 0 : value;
  return count + 1;
}

function parseSgrParamsSlow(raw: string): number[] {
  return raw
    .replace(/\?/g, "")
    .split(";")
    .map((value) => (value === "" ? 0 : Number(value)));
}

/** Split text into styled spans. Newlines are preserved inside the spans. */
export function parseAnsi(input: string): AnsiSpan[] {
  const text = normalizeTerminalText(input);
  const spans: AnsiSpan[] = [];
  // Fixed shape up front: adding/clearing keys later would re-shape the object.
  const state: StyleState = {
    fg: undefined,
    bg: undefined,
    bold: undefined,
    dim: undefined,
    italic: undefined,
    underline: undefined,
  };
  let index = 0;

  while (index < text.length) {
    const esc = text.indexOf(ESC, index);
    // Plain-text run up to the next escape, or to the end. Inlined on purpose:
    // this is the one hot spot of the whole file.
    const runEnd = esc === -1 ? text.length : esc;
    if (runEnd > index) {
      const span: AnsiSpan = { text: text.slice(index, runEnd) };
      if (state.fg) span.fg = state.fg;
      if (state.bg) span.bg = state.bg;
      if (state.bold) span.bold = true;
      if (state.dim) span.dim = true;
      if (state.italic) span.italic = true;
      if (state.underline) span.underline = true;
      spans[spans.length] = span;
    }
    if (esc === -1) break;

    // CSI: ESC [ params intermediates final — scanned inline, no regex.
    if (text.charCodeAt(esc + 1) === CODE_CSI) {
      let cursor = esc + 2;
      const paramsStart = cursor;
      for (;;) {
        const code = text.charCodeAt(cursor);
        if ((code >= 48 && code <= 57) || code === CODE_SEMICOLON || code === CODE_QUESTION) {
          cursor += 1;
          continue;
        }
        break;
      }
      const paramsEnd = cursor;
      for (;;) {
        const code = text.charCodeAt(cursor);
        if (code >= 32 && code <= 47) {
          cursor += 1;
          continue;
        }
        break;
      }
      const final = text.charCodeAt(cursor);
      if (cursor < text.length && final >= 64 && final <= 126) {
        if (final === CODE_SGR && cursor === paramsEnd) {
          const count = readSgrParams(text, paramsStart, paramsEnd);
          if (count === SGR_SLOW) {
            const slow = parseSgrParamsSlow(text.slice(paramsStart, paramsEnd));
            applySgr(state, slow, slow.length);
          } else {
            applySgr(state, SGR_SCRATCH, count);
          }
        }
        index = cursor + 1;
        continue;
      }
      // An "ESC [" that never completes: only the ESC is dropped.
      index = esc + 1;
      continue;
    }

    // Other two-byte escapes (ESC ( B, ESC =, ...) are dropped.
    index = esc + 2;
  }

  return spans;
}
