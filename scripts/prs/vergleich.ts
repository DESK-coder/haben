import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BESTAND, DRIZZLE, JOURNAL, objekte } from "../migrationen/regel.ts";

const REPO = "https://github.com/Speicherstadt/haben.git";

// Kein Checkout, keine lokalen Merge-Treiber, keine Hooks. Auch Fork-Commits nur aus dem Hauptrepository holen.
export function vergleich(ids: string[], quelle = REPO) {
  if (ids.some((id) => !/^[0-9a-f]{40}$/.test(id))) throw new Error("Ungültiger Commit in der Vorschau");
  const cwd = mkdtempSync(join(tmpdir(), "haben-vorschau-"));
  const aufraeumen = () => rmSync(cwd, { recursive: true, force: true });
  const git = (args: string[], eins = false) => {
    const lauf = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    });
    if (lauf.error) throw lauf.error;
    if (lauf.status !== 0 && !(eins && lauf.status === 1)) throw new Error(`Git-Vergleich fehlgeschlagen (${args[0]}). Bitte Stand und Git-Version prüfen.`);
    return lauf;
  };
  try {
    git(["init", "--bare", "--template="]);
    git(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", quelle, ...new Set(ids)]);
  } catch (e) {
    aufraeumen();
    throw e;
  }
  const basis = (ziel: string, kopf: string) => {
    const refs = git(["merge-base", "--all", ziel, kopf], true).stdout.trim().split("\n");
    return refs.length === 1 ? refs[0] : undefined;
  };
  const inventar = (ref: string) => {
    try {
      return objekte(() => git(["show", `${ref}:${BESTAND}`]).stdout);
    } catch {
      // Ein alter Vorgänger ohne Inventar soll die übrige Vorschau nicht verhindern.
      return undefined;
    }
  };
  const sql = (ref: string) => {
    const zeilen = git(["ls-tree", "-z", ref, "--", `${DRIZZLE}/`]).stdout.split("\0");
    return new Map(
      zeilen.flatMap((zeile) => {
        const treffer = zeile.match(/^100(?:644|755) blob ([a-f0-9]+)\t(.+\.sql)$/);
        return treffer ? [[treffer[2]!, treffer[1]!] as const] : [];
      }),
    );
  };
  const merge = (alt: string, ziel: string, kopf: string) => {
    const lauf = git(["merge-tree", "--write-tree", "--name-only", "--messages", "-z", `--merge-base=${alt}`, ziel, kopf], true);
    const [baum, ...felder] = lauf.stdout.split("\0");
    if (!baum || !felder.includes("")) throw new Error("Git-Vergleich unvollständig");
    const pfade = felder.slice(0, felder.indexOf(""));
    const weitere = pfade.filter((p) => p !== JOURNAL && p !== BESTAND && !/^apps\/web\/drizzle\/meta\/\d{4}_snapshot\.json$/.test(p));
    if (lauf.status === 1 && !pfade.length) weitere.push("Konflikt ohne Pfad");
    return { baum, weitere, meta: pfade.filter((p) => !weitere.includes(p)) };
  };
  return { aufraeumen, basis, inventar, sql, merge };
}

export function geaendert(basis: Map<string, unknown>, stand: Map<string, unknown>) {
  return new Set([...new Set([...basis.keys(), ...stand.keys()])].filter((name) => !isDeepStrictEqual(basis.get(name), stand.get(name))));
}
