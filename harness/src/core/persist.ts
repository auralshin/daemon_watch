// Append-only JSONL for safety state that must survive a restart (turnover events, NAV samples).
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Reads every record, keeps what `prune` returns and rewrites the file only when that dropped something.
 * A torn final line (a crash mid-append) is dropped; any other bad line throws, so a damaged log stops the start.
 */
export function loadJsonl<T>(file: string, valid: (x: unknown) => x is T, prune: (all: T[]) => T[]): T[] {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const lines = text.split("\n");
  const torn = lines.at(-1) !== "";
  const all: T[] = [];
  lines.forEach((line, i) => {
    if (!line) return;
    let x: unknown;
    try {
      x = JSON.parse(line);
    } catch {
      x = undefined;
    }
    if (valid(x)) all.push(x);
    else if (!(torn && i === lines.length - 1)) throw new Error(`${file} line ${i + 1} is not a valid record; fix or delete the file`);
  });
  const kept = prune(all);
  // Rewriting while running could drop lines another process appended, so pruning happens at load only.
  if (torn || kept.length !== all.length) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, kept.map((x) => `${JSON.stringify(x)}\n`).join(""), { mode: 0o600 });
    renameSync(tmp, file);
  }
  return kept;
}

export type Tail = { ino: number; offset: number };

/**
 * Complete lines appended since `from`, without writing: other processes on the same state dir append too.
 * A file replaced or shortened since (another start pruned it) is read from the top, with `reset` set.
 */
export function readJsonlTail<T>(file: string, valid: (x: unknown) => x is T, from: Tail | undefined): { records: T[]; reset: boolean; tail: Tail } {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { records: [], reset: false, tail: from ?? { ino: 0, offset: 0 } };
    throw e;
  }
  try {
    const { ino, size } = fstatSync(fd);
    const reset = !from || from.ino !== ino || size < from.offset;
    const start = reset ? 0 : from.offset;
    const buf = Buffer.alloc(size - start);
    for (let got = 0; got < buf.length; ) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    const end = buf.lastIndexOf(10) + 1;
    const records = buf.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map((line) => {
      let x: unknown;
      try {
        x = JSON.parse(line);
      } catch {
        x = undefined;
      }
      if (!valid(x)) throw new Error(`${file} has a line that is not a valid record; fix or delete the file`);
      return x;
    });
    return { records, reset, tail: { ino, offset: start + end } };
  } finally {
    closeSync(fd);
  }
}

export function appendJsonl(file: string, record: unknown): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
