// npm run build: dist/ for the published package. JS for all of src (tests excluded), declarations for the public
// entries, the .md/.json files src reads at runtime, then the web terminal (web/dist).
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

rmSync(join(root, "dist"), { recursive: true, force: true });
run(process.execPath, [tsc, "-p", "tsconfig.build.json"]);

// Declarations only from the package entries: a whole-project emit trips on server-only types (viem clients in server/chain.ts).
const ENTRIES = ["src/cli/lib.ts", "src/sdk/index.ts", "src/sdk/loader.ts", "src/sdk/testing/conformance.ts", "src/sdk/testing/fakes.ts"];
const tmp = mkdtempSync(join(tmpdir(), "mandate-build-"));
try {
  const config = join(tmp, "tsconfig.json");
  writeFileSync(config, JSON.stringify({
    extends: join(root, "tsconfig.build.json"),
    compilerOptions: { declaration: true, emitDeclarationOnly: true, typeRoots: [join(root, "node_modules", "@types")] },
    include: [],
    files: ENTRIES.map((f) => join(root, f)),
  }));
  run(process.execPath, [tsc, "-p", config]);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// Files the code reads next to itself at runtime (the agent's prompt sections).
function copyAssets(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) copyAssets(full);
    else if (/\.(md|json)$/.test(e.name)) cpSync(full, join(root, "dist", relative(join(root, "src"), full)));
  }
}
copyAssets(join(root, "src"));

run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], join(root, "web"));
chmodSync(join(root, "dist", "cli", "main.js"), 0o755);
console.error("built dist/ and web/dist/");
