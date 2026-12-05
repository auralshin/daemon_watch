// The in-memory kill-switch flag that stops off-chain venues, kept in step with the on-chain switch.

/** `read` returns the on-chain paused state. A failed read fails closed; a sync never overrides a switch in flight. */
export function createPauseFlag(read: () => Promise<boolean>) {
  let paused = false;
  let switching = 0;
  // Bumped by every switch, so a read that began before one is discarded.
  let generation = 0;
  return {
    isPaused: () => paused,
    async sync(): Promise<boolean> {
      const g = generation;
      const current = () => g === generation && !switching;
      try {
        const p = await read();
        if (current()) paused = p;
      } catch (e) {
        if (current()) paused = true;
        throw e;
      }
      return paused;
    },
    /** Stops new risk before `send` lands; resumes only after it has. */
    async set<T>(next: boolean, send: () => Promise<T>): Promise<T> {
      generation++;
      switching++;
      if (next) paused = true;
      try {
        const r = await send();
        paused = next;
        return r;
      } finally {
        switching--;
      }
    },
  };
}
