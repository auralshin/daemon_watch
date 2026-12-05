import type { Clock } from "../core/types.ts";

/** Simulated time. Moving backwards is a bug in the event order, so it throws. */
export class SimClock implements Clock {
  private t: number;
  constructor(start: number) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  advanceTo(t: number): void {
    if (t < this.t) throw new Error(`sim clock cannot move backwards: ${t} < ${this.t}`);
    this.t = t;
  }
}
