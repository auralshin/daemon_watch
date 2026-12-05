import { fmtHash, safeToCopy } from "../lib/format.ts";
import { Icon } from "./icons.tsx";
import { toast } from "./overlay.tsx";

/** Icon button that copies `value`; disabled when the value holds anything but printable ASCII. `label` names it for screen readers and the tooltip. */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const ok = safeToCopy(value);
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={label}
      title={ok ? label : "Copy disabled: the value contains characters outside printable ASCII"}
      disabled={!ok}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast({ title: "Copied", body: fmtHash(value, 10, 6), tone: "guard", ttlMs: 2000 });
        } catch {
          toast({ title: "Clipboard unavailable", tone: "warn" });
        }
      }}
    >
      <Icon name="copy" size={13} />
    </button>
  );
}
