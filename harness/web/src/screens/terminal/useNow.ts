import { useEffect, useState } from "react";

/** Wall-clock time that re-renders every `ms`, for ages and staleness that must tick without new data. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
