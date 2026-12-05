import { explorerLink, fmtHash } from "../../lib/format.ts";

/** Explorer link only for a validated tx hash and an http(s) base; plain text otherwise. */
export function TxLink({ base, hash }: { base?: string; hash?: string }) {
  if (!hash) return <span className="dim">—</span>;
  const href = explorerLink(base, hash, "tx");
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="mono">
      {fmtHash(hash)}
    </a>
  ) : (
    <span className="mono dim">{fmtHash(hash)}</span>
  );
}
