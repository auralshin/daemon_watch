// Questions at the terminal. Secrets are read in raw mode and echoed as dots; piped stdin gives one line, unechoed.
import { createInterface } from "node:readline/promises";

type In = NodeJS.ReadStream;
type Out = { write(s: string): unknown };

let piped: AsyncIterator<string> | undefined;
/** Piped answers share one reader, so several questions can each take the next line. */
async function nextPipedLine(input: In): Promise<string> {
  piped ??= createInterface({ input, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const r = await piped.next();
  return r.done ? "" : r.value;
}

export async function ask(question: string, def = "", input: In = process.stdin, output: Out = process.stderr): Promise<string> {
  output.write(`${question}${def ? ` [${def}]` : ""}: `);
  if (!input.isTTY) {
    const line = (await nextPipedLine(input)).trim();
    output.write("\n");
    return line || def;
  }
  const rl = createInterface({ input, output: process.stderr, terminal: true });
  try {
    return (await rl.question("")).trim() || def;
  } finally {
    rl.close();
  }
}

export function readSecret(question: string, input: In = process.stdin, output: Out = process.stderr): Promise<string> {
  output.write(question);
  if (!input.isTTY) return nextPipedLine(input).then((l) => (output.write("\n"), l.trim()));
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (err?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (chunk: Buffer | string) => {
      const s = chunk.toString();
      if (s.startsWith("\x1b")) return;
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") {
          if (value) output.write("\b \b");
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
          output.write("•");
        }
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}
