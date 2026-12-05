// install / uninstall / list. packages/ is an npm prefix: npm:<pkg>, git:<url> and local paths all go through
// npm install --prefix, which links a local folder in place. Extensions run in-process with your permissions.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { installedPackages } from "../sdk/loader.ts";
import type { Paths } from "../host/home.ts";

export type Exec = (cmd: string, args: string[]) => Promise<void>;
export const WARNING = "extensions run in-process with your permissions: install only code you trust";

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
export const execNpm: Exec = (cmd, args) =>
  new Promise((res, rej) => {
    const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (e) => (e ? rej(new Error(`${cmd} ${args[0]} failed: ${e.message.split("\n")[0]}`)) : res()));
    child.stdout?.pipe(process.stderr);
    child.stderr?.pipe(process.stderr);
  });

/** The argument npm gets for each source form. */
export function npmSpec(source: string, cwd = process.cwd()): string {
  if (source.startsWith("npm:")) {
    const pkg = source.slice(4);
    // A leading "-" would reach npm as a flag.
    if (!/^(?!-)(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(@[^\s]+)?$/i.test(pkg)) throw new Error(`"${pkg}" is not an npm package name`);
    return pkg;
  }
  if (source.startsWith("git:")) {
    const url = source.slice(4);
    if (!/^(git\+)?(https|ssh|git):\/\//.test(url) && !/^github:/.test(url)) throw new Error(`"${url}" is not a git URL (https://, ssh://, git:// or github:)`);
    return url.startsWith("github:") || url.startsWith("git+") ? url : `git+${url}`;
  }
  const path = isAbsolute(source) ? source : resolve(cwd, source);
  if (!existsSync(path)) throw new Error(`no such path ${path}; use npm:<pkg> or git:<url> for remote packages`);
  return path;
}

function ensurePrefix(p: Paths) {
  const file = join(p.packages, "package.json");
  if (!existsSync(file)) writeFileSync(file, `${JSON.stringify({ name: "mandate-packages", private: true, dependencies: {} }, null, 2)}\n`);
}

export async function install(p: Paths, source: string | undefined, exec: Exec = execNpm): Promise<string[]> {
  if (!source) throw new Error("usage: mandate install npm:<pkg> | git:<url> | <path>");
  const spec = npmSpec(source);
  ensurePrefix(p);
  const before = new Set(installedPackages(p.home));
  await exec(npmBin, ["install", "--prefix", p.packages, "--install-links=false", "--no-fund", "--no-audit", spec]);
  return installedPackages(p.home).filter((n) => !before.has(n));
}

export async function uninstall(p: Paths, name: string | undefined, exec: Exec = execNpm): Promise<void> {
  if (!name) throw new Error("usage: mandate uninstall <package name>");
  if (!installedPackages(p.home).includes(name)) throw new Error(`${name} is not installed; mandate list shows what is`);
  await exec(npmBin, ["uninstall", "--prefix", p.packages, "--no-fund", "--no-audit", name]);
}

/** What is on disk, without loading any of it, so a broken extension can still be found and removed. */
export function listInstalled(p: Paths): { packages: string[]; extensions: string[] } {
  const extensions = existsSync(p.extensions) ? readdirSync(p.extensions).filter((n) => !n.startsWith(".") && n !== "node_modules").sort() : [];
  return { packages: installedPackages(p.home), extensions };
}
