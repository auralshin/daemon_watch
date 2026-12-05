import { readFileSync } from "node:fs";
import { keccak256 } from "viem";

process.stdout.write(keccak256(readFileSync(new URL("../mandate.json", import.meta.url))));
