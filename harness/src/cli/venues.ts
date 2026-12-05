// venue list | new | enable | disable. `new` copies harness/templates/venue-<kind> and fills in the id and label.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VENUE_ID, type VenueKind } from "../core/types.ts";
import { readConfig, writeConfig, type Paths } from "../host/home.ts";

export const TEMPLATES = fileURLToPath(new URL("../../templates/", import.meta.url));
const KINDS: readonly VenueKind[] = ["spot", "lending", "perp"];
const TEXT = /\.(ts|js|mjs|json|md|txt)$/;

export const labelFor = (id: string) => id.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

/** Copies the kind's template into dest and replaces __VENUE_ID__ and __VENUE_LABEL__ in names and text files. */
export function scaffoldVenue(o: { id: string; kind: string | undefined; dest: string; templates?: string }): string[] {
  if (!VENUE_ID.test(o.id)) throw new Error(`venue id must match ${VENUE_ID}: lower-case letters, digits and -, 2-32 characters`);
  if (!o.kind || !(KINDS as readonly string[]).includes(o.kind)) throw new Error(`--kind must be one of ${KINDS.join(", ")}`);
  const src = join(o.templates ?? TEMPLATES, `venue-${o.kind}`);
  if (!existsSync(src)) throw new Error(`no template at ${src}`);
  if (existsSync(o.dest)) throw new Error(`${o.dest} already exists`);
  cpSync(src, o.dest, { recursive: true });
  const fill = (s: string) => s.replaceAll("__VENUE_ID__", o.id).replaceAll("__VENUE_LABEL__", labelFor(o.id));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      let full = join(dir, name);
      if (name.includes("__VENUE_ID__")) {
        const renamed = join(dir, fill(name));
        renameSync(full, renamed);
        full = renamed;
      }
      if (statSync(full).isDirectory()) walk(full);
      else {
        if (TEXT.test(full)) writeFileSync(full, fill(readFileSync(full, "utf8")));
        files.push(full);
      }
    }
  };
  walk(o.dest);
  return files.sort();
}

export function setEnabled(p: Paths, id: string, on: boolean): string {
  if (!VENUE_ID.test(id)) throw new Error(`"${id}" is not a venue id`);
  const c = readConfig(p);
  const has = c.enabled.includes(id);
  if (on === has) return `${id} is already ${on ? "enabled" : "disabled"}`;
  writeConfig(p, { ...c, enabled: on ? [...c.enabled, id] : c.enabled.filter((v) => v !== id) });
  return `${id} ${on ? "enabled" : "disabled"} in ${p.config}`;
}

export const scaffoldDest = (id: string, cwd = process.cwd()) => resolve(cwd, id);
