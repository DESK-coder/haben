import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { frischeDatenbank } from "../../apps/web/src/server/db/frische-datenbank.ts";
import { DRIZZLE, sollbestand } from "./regel.ts";

export const KOPF = "CREATE OR REPLACE FUNCTION haben_audited_append_only_tables() RETURNS text[]\nLANGUAGE sql IMMUTABLE AS $$";
const NAME = "public.haben_audited_append_only_tables()";
const TRENNER = "--> statement-breakpoint";

export function anmeldungen(text: string) {
  const namen = text.split(",");
  if (namen.some((name) => !/^[a-z_][a-z0-9_]{0,62}$/.test(name)) || namen.length !== new Set(namen).size)
    throw new Error("Prüfliste: Tabellennamen einzeln, durch Kommas getrennt und ohne Duplikate angeben.");
  return namen;
}

export function bisher(ref: string) {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const treffer = git("grep", "-l", "-F", "-e", KOPF.split("\n")[0]!, ref, "--", `${DRIZZLE}/*.sql`).trimEnd().split("\n");
  return git("show", treffer.at(-1)!);
}

export function definition(tabellen: string[]) {
  const namen = anmeldungen(tabellen.join(","))
    .sort()
    .map((t) => `'${t}'`);
  return `${KOPF}\n  SELECT ARRAY[${namen.join(",\n    ")}]\n$$;`;
}

// Die Definition muss allein zwischen zwei Drizzle-Trennern stehen. Erlaubt sind nur
// Kommentarzeilen davor und eine konstante Liste einfacher Tabellennamen.
function lesen(sql: string) {
  const teile = sql.split(TRENNER).filter((t) => t.includes(KOPF));
  if (teile.length !== 1) throw new Error("Genau eine Prüfliste als eigener SQL-Schritt erwartet.");
  const teil = teile[0]!;
  const start = teil.indexOf(KOPF);
  const anweisung = teil.slice(start).trimEnd();
  const rumpf = anweisung.slice(KOPF.length, -3);
  const array = rumpf.match(/^\s*SELECT ARRAY\[([^\]]+)\]\s*$/);
  const vorspann = teil.slice(0, start).split("\n");
  if (!anweisung.endsWith("$$;") || !array || vorspann.pop()?.trim() || vorspann.some((s) => s.trim() && !s.trim().startsWith("--")))
    throw new Error("Unerwartete SQL-Anweisung in der Prüfliste.");
  const namen = array[1]!.split(",").map((wert) => wert.trim().match(/^'([a-z_][a-z0-9_]{0,62})'$/)?.[1]);
  if (namen.some((n) => !n) || new Set(namen).size !== namen.length) throw new Error("Prüfliste enthält ungültige oder doppelte Einträge.");
  return { tabellen: namen as string[], anweisung, rumpf };
}

export function anmelden(vorher: string, neu: string[]) {
  return definition([...lesen(vorher).tabellen, ...neu]);
}

export function ergaenzen(basis: string, main: string, pr: string, neu: string[]) {
  const alt = lesen(basis).tabellen;
  const ziel = lesen(main).tabellen;
  const eigen = lesen(pr);
  if (alt.some((t) => !ziel.includes(t)) || neu.some((t) => ziel.includes(t)) || !isDeepStrictEqual([...alt, ...neu].sort(), eigen.tabellen.sort()))
    throw new Error("Nur angemeldete Ergänzungen der Prüfliste sind erlaubt. Löschung, Duplikat oder andere Änderung bitte von Hand prüfen.");
  return pr.replace(eigen.anweisung, () => definition([...ziel, ...neu]));
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// PostgreSQL erzeugt die kanonische Definition unabhängig vom zusammengeführten SQL.
// Ausschließlich der oben geprüfte konstante Array-Ausdruck gelangt in diese leere Datenbank.
export function eintraege(...schritte: string[]) {
  const koerper = schritte.map((s) => lesen(s).rumpf);
  return frischeDatenbank(async (db) => {
    const eintraege = [];
    for (const rumpf of koerper) {
      await db.unsafe(`${KOPF}${rumpf}$$;`);
      const [zeile] = await db<{ definition: string }[]>`select pg_get_functiondef('public.haben_audited_append_only_tables()'::regprocedure) as definition`;
      eintraege.push({ name: NAME, config: [], language: "sql", securityDefiner: false, sourceHash: hash(rumpf), definitionHash: hash(zeile!.definition) });
    }
    return eintraege;
  });
}

type Funktion = Awaited<ReturnType<typeof eintraege>>[number];
function inventar(text: string, vorher: Funktion, nachher: Funktion) {
  const daten = JSON.parse(text);
  const liste = daten.functions.filter((f: Funktion) => f.name === NAME);
  if (!isDeepStrictEqual(liste, [vorher])) throw new Error("Prüfliste stimmt nicht mit dem Inventar überein.");
  return () => JSON.stringify({ ...daten, functions: daten.functions.map((f: Funktion) => (f.name === NAME ? nachher : f)) });
}

export async function pruefliste(basis: string, main: string, pr: string, neu: string[], bestaende: [string, string, string]) {
  const sql = ergaenzen(basis, main, pr, neu);
  const [alt, ziel, eigen, erwartet] = await eintraege(basis, main, pr, sql);
  if (!alt || !ziel || !eigen || !erwartet) throw new Error("Prüfliste unvollständig.");
  // Für genau diesen Eintrag ist der geprüfte Zielstand die neue Basis. Der normale
  // Dreiwegevergleich prüft danach auch die neue Funktion samt beiden Hashes.
  const pruefen = sollbestand(inventar(bestaende[0], alt, ziel), inventar(bestaende[1], ziel, ziel), inventar(bestaende[2], eigen, erwartet));
  return { sql, pruefen };
}

// Für eine neue Custom-Migration vor dem ersten Commit nur SQL auf stdout ausgeben.
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new Error("Aufruf: db:pruefliste tabelle[,tabelle]");
  console.log(anmelden(bisher("HEAD"), anmeldungen(args[0]!)));
}
