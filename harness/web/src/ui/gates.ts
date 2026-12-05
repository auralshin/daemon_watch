// Plain module (no JSX) so logic files and their node tests can name the checks.
export const GATE_NAMES = ["schema", "rate limit", "policy", "risk", "build", "simulate", "submit", "reconcile"] as const;

/** The check's name as shown: "Rate limit", never "gate 2". */
export const gateLabel = (n: number): string => {
  const name: string = GATE_NAMES[n - 1] ?? `check ${n}`;
  return name.charAt(0).toUpperCase() + name.slice(1);
};
