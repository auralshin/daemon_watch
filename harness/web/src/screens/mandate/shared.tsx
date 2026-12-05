import { useEffect, useState } from "react";

export const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase());

export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
