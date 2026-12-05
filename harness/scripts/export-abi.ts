// Copies the ABI of every contract under contracts/src (except interfaces) into harness/abi, so the harness ships on its own.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const contracts = new URL("../../contracts/", import.meta.url);
const target = new URL("../abi/", import.meta.url);

export function exportAbis(): number {
  const src = fileURLToPath(new URL("src/", contracts));
  const names = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".sol") && !f.startsWith("interfaces"))
    .map((f) => basename(f, ".sol"));
  mkdirSync(target, { recursive: true });
  let n = 0;
  for (const name of names) {
    const artifact = new URL(`out/${name}.sol/${name}.json`, contracts);
    if (!existsSync(artifact)) throw new Error(`missing ${fileURLToPath(artifact)}: run forge build`);
    writeFileSync(new URL(`${name}.json`, target), JSON.stringify(JSON.parse(readFileSync(artifact, "utf8")).abi, null, 2));
    n++;
  }
  return n;
}

if (import.meta.main) console.log(`exported ${exportAbis()} ABIs`);
