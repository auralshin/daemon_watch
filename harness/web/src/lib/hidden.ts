// UI decoration on top of the harness sanitizer's revealInvisible(): counts hidden characters,
// decodes tag-character payloads and marks look-alike words. Alias-free, so node:test can run it.

/** Same shape as security/sanitize.ts `RevealSegment`. */
export type RevealSegment = { kind: "text"; text: string } | { kind: "hidden"; text: string; codePoints: string[]; label: string };
export type UiSegment = { kind: "text"; text: string; homoglyph?: boolean } | { kind: "hidden"; text: string; codePoints: string[]; label: string };
export type Decorated = { segments: UiSegment[]; hiddenCount: number; tagText: string; homoglyphs: string[] };

const LATIN = /\p{Script=Latin}/u;
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u;

/** A word mixing Latin with look-alike scripts ("pаypal" with a Cyrillic а). */
export const isMixedScript = (word: string): boolean => LATIN.test(word) && LOOKALIKE.test(word);

/** ASCII shadow of tag characters U+E0020-E007E (how ASCII-smuggled instructions become readable). */
export function decodeTags(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xe0020 && cp <= 0xe007e) out += String.fromCharCode(cp - 0xe0000);
  }
  return out;
}

export function decorate(segs: readonly RevealSegment[]): Decorated {
  const segments: UiSegment[] = [];
  const homoglyphs: string[] = [];
  let hiddenCount = 0;
  let tagText = "";
  for (const s of segs) {
    if (s.kind === "hidden") {
      hiddenCount += s.codePoints.length;
      tagText += decodeTags(s.text);
      segments.push(s);
      continue;
    }
    for (const part of s.text.split(/(\p{L}[\p{L}\p{M}]*)/u)) {
      if (!part) continue;
      const last = segments.at(-1);
      if (isMixedScript(part)) {
        homoglyphs.push(part);
        segments.push({ kind: "text", text: part, homoglyph: true });
      } else if (last?.kind === "text" && !last.homoglyph) last.text += part;
      else segments.push({ kind: "text", text: part });
    }
  }
  return { segments, hiddenCount, tagText, homoglyphs };
}

/** Chip text for a hidden run: one character shows its code point, a run its length. */
export function chipLabel(s: Extract<UiSegment, { kind: "hidden" }>): string {
  if (s.label.startsWith("tag text")) return `${s.codePoints.length} tag chars`;
  return s.codePoints.length === 1 ? `${s.codePoints[0]} ${s.label}` : `${s.codePoints.length}× ${s.label}`;
}
