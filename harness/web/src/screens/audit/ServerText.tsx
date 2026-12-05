import { fmtHash, splitHashes, tidyAmounts } from "../../lib/format.ts";
import { UntrustedText } from "../../ui/index.ts";

/** A server sentence for display: amounts tidied, long 0x values short in mono. The text as sent is the tooltip. */
export function ServerText({ text, maxChars }: { text: string; maxChars?: number }) {
  return (
    <span title={text}>
      {splitHashes(tidyAmounts(text)).map((p, i) =>
        typeof p === "string" ? (
          <UntrustedText key={i} text={p} variant="inline" maxChars={maxChars} />
        ) : (
          <span key={i} className="mono">
            {fmtHash(p.hash)}
          </span>
        ),
      )}
    </span>
  );
}
