// Untrusted text (tool results, research, memory, ENS records, agent output) as React text nodes only.
// Hidden characters come from the harness sanitizer's revealInvisible(), so the UI flags exactly
// what gate 1 rejects.
import { useMemo, useState } from "react";
import { revealInvisible } from "@harness/security/sanitize.ts";
import { fmtDateTime, fmtHash, truncateGraphemes } from "../lib/format.ts";
import { chipLabel, decorate, type UiSegment } from "../lib/hidden.ts";

export type UntrustedTextProps = {
  text: string;
  /** Provenance shown on the stripe: "tool:read_market_research", "web", "ens", "agent-self"... */
  source?: string;
  fetchedAt?: number | string;
  hash?: string;
  /** Visible characters before a "show all" toggle. Default 1200. */
  maxChars?: number;
  /** block: rule + provenance header; inline: chips only, for table cells. */
  variant?: "block" | "inline";
  /** Monospace body (JSON, ids); the heading keeps the UI font. */
  mono?: boolean;
  /** The caller knows this text was flagged (quarantined, refused): amber rule and heading. Hidden or look-alike characters flag it on their own. */
  flagged?: boolean;
  /** Heading. Default "Untrusted text · third party". */
  label?: string;
  className?: string;
};

export function UntrustedText({ text, source, fetchedAt, hash, maxChars = 1200, variant = "block", mono, flagged, label = "Untrusted text · third party", className }: UntrustedTextProps) {
  const r = useMemo(() => decorate(revealInvisible(text ?? "")), [text]);
  const [all, setAll] = useState(false);
  const { segs, cut } = useMemo(() => (all ? { segs: r.segments, cut: false } : limit(r.segments, maxChars)), [r, all, maxChars]);
  const body = (
    <span className={`ut-body${mono ? " mono" : ""}`}>
      {segs.map((s, i) =>
        s.kind === "hidden" ? (
          <span key={i} className="ut-chip" title={`${s.codePoints.join(" ")}: invisible to you, readable by a model`}>
            ⟨{chipLabel(s)}⟩
          </span>
        ) : s.homoglyph ? (
          <span key={i} className="ut-homoglyph" title="mixes Latin with look-alike letters">
            {s.text}
          </span>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
      {cut && (
        <button type="button" className="ut-more" onClick={() => setAll(true)}>
          … show all
        </button>
      )}
    </span>
  );
  if (variant === "inline")
    return (
      <span className={`ut ut-inline ${className ?? ""}`} data-hidden={r.hiddenCount > 0 || undefined}>
        {body}
      </span>
    );
  return (
    <div className={`ut ut-block ${className ?? ""}`} data-hidden={r.hiddenCount > 0 || undefined} data-flag={flagged || r.hiddenCount > 0 || r.homoglyphs.length > 0 || undefined}>
      <div className="ut-head">
        <span className="ut-label">{label}</span>
        {source && <span className="tag">{source}</span>}
        {fetchedAt !== undefined && <span className="dim num">{fmtDateTime(fetchedAt)}</span>}
        {hash && <span className="dim num">{fmtHash(hash)}</span>}
        <span className="grow" />
        {r.homoglyphs.length > 0 && <span className="ut-badge warn">{r.homoglyphs.length} look-alike</span>}
        {r.hiddenCount > 0 && <span className="ut-badge down">{r.hiddenCount} hidden char{r.hiddenCount === 1 ? "" : "s"}</span>}
      </div>
      {body}
      {r.tagText && (
        <div className="ut-tags">
          <span className="label">hidden text</span> <span className="num">{r.tagText}</span>
        </div>
      )}
    </div>
  );
}

function limit(segs: UiSegment[], max: number): { segs: UiSegment[]; cut: boolean } {
  let left = max;
  const out: UiSegment[] = [];
  for (const s of segs) {
    if (s.kind === "hidden") {
      out.push(s);
      continue;
    }
    if (left <= 0) return { segs: out, cut: true };
    const t = truncateGraphemes(s.text, left);
    if (t.truncated) {
      out.push({ ...s, text: t.text.slice(0, -1) });
      return { segs: out, cut: true };
    }
    out.push(s);
    left -= s.text.length;
  }
  return { segs: out, cut: false };
}
