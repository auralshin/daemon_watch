// Time-ordered event heap. Ties break by kind priority, then insertion order, so runs are deterministic.

const PRIORITY: Record<string, number> = { scenario: 0, oracle: 1, funding: 2, bar: 3, open: 4, timer: 5 };

type Item<E> = { ev: E; seq: number; pr: number };

export class EventQueue<E extends { t: number; kind: string }> {
  private heap: Item<E>[] = [];
  private seq = 0;

  get size(): number {
    return this.heap.length;
  }

  push(ev: E): void {
    this.heap.push({ ev, seq: this.seq++, pr: PRIORITY[ev.kind] ?? 9 });
    let i = this.heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(this.heap[i], this.heap[p])) break;
      [this.heap[i], this.heap[p]] = [this.heap[p], this.heap[i]];
      i = p;
    }
  }

  pop(): E | undefined {
    const h = this.heap;
    if (!h.length) return undefined;
    const top = h[0];
    const last = h.pop()!;
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < h.length && this.less(h[l], h[m])) m = l;
        if (r < h.length && this.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top.ev;
  }

  private less(x: Item<E>, y: Item<E>): boolean {
    return x.ev.t !== y.ev.t ? x.ev.t < y.ev.t : x.pr !== y.pr ? x.pr < y.pr : x.seq < y.seq;
  }
}
