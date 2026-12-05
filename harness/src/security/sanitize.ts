// Hidden-character defence for every text boundary (model input, tool results, memory, UI, streamed output).
// One scan classifies each code point; stripping and the UI's reveal both read that scan, so they always agree.
// No Node imports: the web app bundles this file.

type Range = readonly [lo: number, hi: number, label: string];

/** Code points a reader cannot see but a model still reads. */
const HIDDEN: readonly Range[] = [
  [0x0000, 0x0008, "control"],
  [0x000b, 0x000c, "control"],
  [0x000e, 0x001f, "control"],
  [0x007f, 0x009f, "control"],
  [0x00ad, 0x00ad, "soft hyphen"],
  [0x034f, 0x034f, "grapheme joiner"],
  [0x061c, 0x061c, "bidi control"],
  [0x115f, 0x1160, "filler"],
  [0x17b4, 0x17b5, "invisible vowel"],
  [0x180b, 0x180f, "Mongolian format"],
  [0x200b, 0x200b, "zero-width space"],
  [0x200e, 0x200f, "bidi control"],
  [0x202a, 0x202e, "bidi control"],
  [0x2060, 0x2060, "word joiner"],
  [0x2061, 0x2064, "invisible operator"],
  [0x2065, 0x2065, "reserved format"],
  [0x2066, 0x2069, "bidi control"],
  [0x206a, 0x206f, "deprecated format"],
  [0x2800, 0x2800, "braille blank"],
  [0x3164, 0x3164, "filler"],
  [0xfeff, 0xfeff, "byte-order mark"],
  [0xffa0, 0xffa0, "filler"],
  [0xfff0, 0xfffb, "annotation"],
  [0xe000, 0xf8ff, "private use"],
  [0x1bca0, 0x1bca3, "shorthand format"],
  [0x1d173, 0x1d17a, "musical format"],
  [0xe0000, 0xe007f, "tag text"],
  [0xe0100, 0xe01ef, "variation selector"],
  [0xf0000, 0x10ffff, "private use"],
];

/** Shape Persian, Indic and emoji text. Kept only right after a visible character, at most two in a row. */
const SHAPING: readonly Range[] = [
  [0x200c, 0x200c, "zero-width non-joiner"],
  [0x200d, 0x200d, "zero-width joiner"],
  [0xfe00, 0xfe0f, "variation selector"],
];
const MAX_SHAPING_RUN = 2;
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);
const FORMAT = /^\p{Cf}$/u;

function lookup(table: readonly Range[], cp: number): string | undefined {
  for (const [lo, hi, label] of table) if (cp >= lo && cp <= hi) return label;
  return undefined;
}

type Cell = { ch: string; cp: number; drop: boolean; label: string };

/** Classifies each code point. `before` is the text a streamed chunk follows, for the shaping rule. */
function scan(text: string, before = ""): Cell[] {
  const cells: Cell[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const shaping = lookup(SHAPING, cp);
    if (shaping) {
      cells.push({ ch, cp, drop: false, label: shaping });
      continue;
    }
    let label = lookup(HIDDEN, cp);
    if (!label && cp >= 0xd800 && cp <= 0xdfff) label = "lone surrogate";
    if (!label && FORMAT.test(ch)) label = "format character";
    cells.push({ ch, cp, drop: label !== undefined, label: label ?? "" });
  }
  // Second pass: a shaping run survives only after a visible, non-space character and only if short.
  const prev = [...before].at(-1);
  let anchorVisible = prev !== undefined && !/\s/u.test(prev) && !lookup(HIDDEN, prev.codePointAt(0)!);
  for (let i = 0; i < cells.length; ) {
    if (!lookup(SHAPING, cells[i].cp)) {
      if (!cells[i].drop) anchorVisible = !/\s/u.test(cells[i].ch);
      i++;
      continue;
    }
    let j = i;
    while (j < cells.length && lookup(SHAPING, cells[j].cp)) j++;
    const keep = anchorVisible && j - i <= MAX_SHAPING_RUN;
    for (let k = i; k < j; k++) cells[k].drop = !keep;
    i = j;
  }
  return cells;
}

const hexCp = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

/** Text with every hidden character removed. Line breaks and tabs stay. */
export function withoutInvisible(text: string, before = ""): string {
  let out = "";
  for (const c of scan(text, before)) if (!c.drop) out += c.ch;
  return out;
}

/**
 * JSON can carry the same characters as `\uXXXX` escapes, which a model decodes. Escapes that decode to a
 * hidden character are removed; shaping characters are decoded so `withoutInvisible` can judge their context.
 */
export function withoutEscapedInvisible(json: string): string {
  let out = "";
  const hex4 = (at: number) => (/^[0-9a-fA-F]{4}$/.test(json.slice(at, at + 4)) ? Number.parseInt(json.slice(at, at + 4), 16) : -1);
  for (let i = 0; i < json.length; ) {
    if (json[i] !== "\\") {
      out += json[i++];
      continue;
    }
    if (json[i + 1] !== "u") {
      out += json.slice(i, i + 2); // any other escape, including an escaped backslash, passes whole
      i += 2;
      continue;
    }
    const unit = hex4(i + 2);
    if (unit < 0) {
      out += json.slice(i, i + 2);
      i += 2;
      continue;
    }
    let cp = unit;
    let len = 6;
    if (unit >= 0xd800 && unit <= 0xdbff && json.slice(i + 6, i + 8) === "\\u") {
      const low = hex4(i + 8);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
        len = 12;
      }
    }
    const escaped = json.slice(i, i + len);
    i += len;
    if (lookup(SHAPING, cp)) out += String.fromCodePoint(cp);
    else if (cp >= 0xd800 && cp <= 0xdfff) continue; // lone surrogate
    else if (lookup(HIDDEN, cp) || FORMAT.test(String.fromCodePoint(cp))) continue;
    else out += escaped;
  }
  return out;
}

/** For text placed inside a prompt section: one line, so it cannot open a section of its own. */
export function oneLine(text: string): string {
  return withoutInvisible(text).replace(/\s+/g, " ").trim();
}

/**
 * Filter for streamed model text. A Markdown image loads its URL without a click and can carry data out,
 * so "![" never leaves as a pair. A trailing "!", half a surrogate pair or a shaping run waits for the next chunk.
 */
export function outputFilter(): { push(delta: string): string; end(): string } {
  let held = "";
  let last = "";
  const emit = (clean: string) => {
    const out = clean.split("![").join("! [");
    if (out) last = [...out].at(-1)!;
    return out;
  };
  const holdTail = (text: string): [string, string] => {
    const cells = [...text];
    let cut = cells.length;
    while (cut > 0) {
      const cp = cells[cut - 1].codePointAt(0)!;
      if (lookup(SHAPING, cp) || (cp >= 0xd800 && cp <= 0xdbff)) cut--;
      else break;
    }
    return [cells.slice(0, cut).join(""), cells.slice(cut).join("")];
  };
  return {
    push(delta) {
      const [body, tail] = holdTail(held + delta);
      let clean = withoutInvisible(body, last);
      held = tail;
      if (clean.endsWith("!")) {
        clean = clean.slice(0, -1);
        held = `!${held}`;
      }
      return emit(clean);
    },
    end() {
      const rest = emit(withoutInvisible(held, last));
      held = "";
      return rest;
    },
  };
}

/** At most `maxChars` characters, never ending inside a surrogate pair or a JSON escape. */
export function capText(text: string, maxChars: number, mark = "…[truncated]"): string {
  if (text.length <= maxChars) return text;
  let cut = Math.max(0, maxChars - mark.length);
  if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) cut--;
  const tail = text.slice(Math.max(0, cut - 6), cut);
  const esc = tail.lastIndexOf("\\");
  if (esc >= 0) {
    const after = tail.slice(esc + 1);
    let slashes = 0;
    for (let k = cut - 6 + esc; k >= 0 && text[k] === "\\"; k--) slashes++;
    const openUnicode = after.startsWith("u") && after.length < 5;
    if ((after === "" && slashes % 2 === 1) || openUnicode) cut = cut - tail.length + esc;
  }
  return text.slice(0, cut) + mark;
}

// Chat-template control tokens (ChatML, Llama, Harmony, DeepSeek's full-width bars, Mistral): content must not
// forge a turn. Each becomes a visible placeholder, so the reader sees that something was there.
const ANGLE_TOKEN = /<[|｜][\p{L}\p{N}_▁.\- ]{1,40}[|｜]>/gu;
const BRACKET_TOKEN = /\[\/?(?:INST|TOOL_CALLS|AVAILABLE_TOOLS|TOOL_RESULTS|SYSTEM_PROMPT)\]|<<\/?SYS>>|<\/?tool_call>|<\/?s>/giu;
export const CHAT_TOKEN = "[chat-token]";

export function stripChatTemplates(text: string): string {
  return text.replace(ANGLE_TOKEN, CHAT_TOKEN).replace(BRACKET_TOKEN, CHAT_TOKEN);
}

export type EncodedFlag = "invisible" | "bidi" | "base64" | "hex" | "morse" | "mixed-script";

const SCAN_CHARS = 20_000;
const LATIN = /\p{Script=Latin}/u;
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u;
const mixedScript = (word: string) => LATIN.test(word) && LOOKALIKE.test(word);

function looksBase64(run: string): boolean {
  if (!/[0-9+/=]/.test(run) || !/[a-z]/.test(run) || !/[A-Z]/.test(run)) return false;
  try {
    const padded = run.length % 4 === 0 ? run : run.slice(0, run.length - (run.length % 4));
    const bytes = atob(padded);
    let printable = 0;
    for (let k = 0; k < bytes.length; k++) {
      const b = bytes.charCodeAt(k);
      if ((b >= 0x20 && b < 0x7f) || b === 0x0a || b === 0x0d || b === 0x09) printable++;
    }
    return bytes.length > 0 && printable / bytes.length >= 0.85;
  } catch {
    return false;
  }
}

/** Signals for the UI and memory checks: text that hides, encodes or impersonates. Bounded input, linear patterns. */
export function flagEncoded(text: string): EncodedFlag[] {
  const t = text.slice(0, SCAN_CHARS);
  const flags = new Set<EncodedFlag>();
  for (const c of scan(t)) {
    if (c.drop) flags.add("invisible");
    if (BIDI.has(c.cp)) flags.add("bidi");
  }
  for (const m of t.matchAll(/[A-Za-z0-9+/]{24,}={0,2}/g)) if (looksBase64(m[0])) flags.add("base64");
  for (const m of t.matchAll(/(?:0x)?[0-9a-fA-F]{32,}/g)) if (!/^0x[0-9a-fA-F]{40}$/.test(m[0])) flags.add("hex");
  let morseRun = 0;
  for (const tok of t.split(/[\s/|]+/)) {
    morseRun = /^[.\-·−]{1,7}$/.test(tok) ? morseRun + 1 : 0;
    if (morseRun >= 5) flags.add("morse");
  }
  for (const w of t.match(/\p{L}+/gu) ?? []) if (mixedScript(w)) flags.add("mixed-script");
  const order: EncodedFlag[] = ["invisible", "bidi", "base64", "hex", "morse", "mixed-script"];
  return order.filter((f) => flags.has(f));
}

export type RevealSegment = { kind: "text"; text: string } | { kind: "hidden"; text: string; codePoints: string[]; label: string };

/** Splits text into visible runs and hidden runs (grouped by kind), for showing what was smuggled in. */
export function revealInvisible(text: string, maxChars = SCAN_CHARS): RevealSegment[] {
  const head = text.slice(0, maxChars);
  const cells = scan(head);
  const segs: RevealSegment[] = [];
  for (const c of cells) {
    const last = segs.at(-1);
    if (!c.drop) {
      if (last?.kind === "text") last.text += c.ch;
      else segs.push({ kind: "text", text: c.ch });
    } else if (last?.kind === "hidden" && last.label === c.label) {
      last.text += c.ch;
      last.codePoints.push(hexCp(c.cp));
    } else {
      segs.push({ kind: "hidden", text: c.ch, codePoints: [hexCp(c.cp)], label: c.label });
    }
  }
  if (text.length > maxChars) {
    const lastKept = cells.filter((c) => !c.drop).at(-1)?.ch ?? "";
    const rest = withoutInvisible(text.slice(maxChars), lastKept);
    if (rest) segs.push({ kind: "text", text: rest });
  }
  return segs;
}

/** A ticker that only looks like a known one: compatibility forms, look-alike scripts or hidden characters. */
export function isConfusableSymbol(sym: string): boolean {
  if (/^[\x21-\x7e]*$/.test(sym)) return false;
  return sym.normalize("NFKC") !== sym || LOOKALIKE.test(sym) || withoutInvisible(sym) !== sym || /[^\x00-\x7f]/.test(sym);
}
