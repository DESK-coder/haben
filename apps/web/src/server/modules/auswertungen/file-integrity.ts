import { lt, sql } from "drizzle-orm";
import { type FileCheck, lastFileCheck } from "../../db/file-checks.ts";
import { FILE_REFERENCES, fileInUse, referencesFile } from "../../db/file-in-use.ts";
import { db, schema } from "../../db/index.ts";
import type { FileCheckProblem } from "../../db/schema.ts";
import { env } from "../../env.ts";
import { checkFiles, orphanFiles } from "../../storage.ts";
import { today } from "../../today.ts";

/**
 * Vollprüfung des Dokumentenspeichers (#857): Jede Datei, auf die ein Datensatz verweist, muss vorhanden sein und zu
 * ihrem SHA-256 passen. Beim Öffnen prüft Haben das ohnehin; ohne diesen Lauf fiele eine fehlende Datei aber erst auf,
 * wenn jemand genau diesen Beleg öffnet. Nach den GoBD erfüllt die Ablage im Dateisystem die Unveränderbarkeit nur mit
 * zusätzlichen Maßnahmen (Rz. 110).
 */

export type FileProblem = FileCheckProblem;

export { type FileCheck, lastFileCheck };

/** Verwaiste Dateien sind keine Integritätsbefunde. Der tägliche Lauf meldet nur, wie viel Platz sie belegen. */
async function countOrphans(byFile: ReadonlyMap<string, unknown>, now: Date) {
  // let: zwei Summen in einem Durchgang über den Speicher, ohne die Einträge zu sammeln
  let orphanCount = 0,
    orphanBytes = 0;
  for await (const entry of orphanFiles(byFile, now)) {
    orphanCount++;
    orphanBytes += entry.groesse;
  }
  return { orphanCount, orphanBytes };
}

/** Gespeichert und angezeigt werden so viele Befunde; ist das ganze Volume nicht eingehängt, wären es sonst Tausende */
export const MAX_FILE_PROBLEMS = 100;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Ältere Läufe löscht der nächste Lauf */
const RETENTION_DAYS = 90;

type Reference = {
  tabelle: string;
  art: string;
  zeile: string;
  datei: string;
  sha256: string;
};

/** Je Datei der erste Verweis in der Reihenfolge von FILE_REFERENCES und die Zahl der weiteren */
async function referencesByFile(): Promise<Map<string, { first: Reference; weitere: number }>> {
  const parts = FILE_REFERENCES.map(
    (r, i) =>
      sql`select ${i}::int as ord, cast(${r.table} as text) as tabelle, cast(${r.label} as text) as art, id::text as zeile,
        ${sql.identifier(r.nameColumn)}::text as datei, ${sql.identifier(r.column)} as sha256
        from ${sql.identifier(r.table)} where ${referencesFile(r)}`,
  );
  const rows = await db.execute<Reference & { ord: number }>(sql`${sql.join(parts, sql` union all `)} order by sha256, ord, zeile`);
  const byFile = new Map<string, { first: Reference; weitere: number }>();
  for (const { ord: _ord, ...row } of rows) {
    const known = byFile.get(row.sha256);
    if (known) known.weitere++;
    else byFile.set(row.sha256, { first: row, weitere: 0 });
  }
  return byFile;
}

/**
 * Liest die Dateien nacheinander und gestreamt (pruefenAlle im GoBD-Kern): Der Lauf hält keine andere Anfrage auf, nur er
 * selbst dauert. Erst der Datensatz, dann die Datei (deleteDocument): Ein Datensatz, der seit dem Lesen der Verweise
 * gelöscht wurde, ist kein Befund.
 */
async function check(now: Date): Promise<FileCheck> {
  const byFile = await referencesByFile();
  const { dateien, befundAnzahl, befunde } = await checkFiles(byFile.keys(), {
    nochGenutzt: (sha256) => db.transaction((tx) => fileInUse(tx, sha256)),
    maxBefunde: MAX_FILE_PROBLEMS,
  });
  const problems: FileProblem[] = [];
  for (const { sha256, befund, ursache } of befunde) {
    // Ohne Inhalt der Datei, nur die Ursache, etwa EACCES nach einer Änderung der Rechte im Volume
    if (ursache) console.warn(`Vollprüfung der Dateien: ${sha256} nicht lesbar (${ursache})`);
    const { first, weitere } = byFile.get(sha256)!;
    problems.push({ ...first, befund, weitere });
  }
  // Ein nicht lesbarer Ordner darf die bereits gefundenen Integritätsfehler nicht verdecken.
  const orphans = await countOrphans(byFile, now).catch((error: NodeJS.ErrnoException) => {
    console.warn(`Verwaiste Dateien konnten nicht gezählt werden (${error.code ?? "unbekannter Fehler"}).`);
    return { orphanCount: null, orphanBytes: null };
  });
  const result: FileCheck = { at: now, files: dateien, problemCount: befundAnzahl, problems, ...orphans };
  await db.insert(schema.fileChecks).values(result);
  await db.delete(schema.fileChecks).where(lt(schema.fileChecks.at, new Date(now.getTime() - RETENTION_DAYS * DAY)));
  return result;
}

/** Ein Lauf zur Zeit: Wer währenddessen startet, bekommt dessen Ergebnis */
let running: Promise<FileCheck> | null = null;

export function runFileCheck(now = new Date()): Promise<FileCheck> {
  running ??= check(now).finally(() => {
    running = null;
  });
  return running;
}

const berlinTime = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Berlin" });

/** Termine in der letzten Stunde bis zum Ende der ersten Stunde des Folgetags nachholen. Der Stundentakt kann sich verzögern. */
function scheduledDay(now: Date, time: string): string | null {
  const local = berlinTime.format(now);
  if (local >= time) return today(now);
  return time >= "23:00" && local < "01:00" ? today(new Date(now.getTime() - HOUR)) : null;
}

/** Ohne feste Uhrzeit wie bisher alle 24 Stunden, sonst einmal je Berliner Kalendertag ab der gewünschten Uhrzeit. */
export async function runDueFileCheck(now = new Date(), time = env().FILE_CHECK_TIME): Promise<FileCheck | null> {
  const last = await lastFileCheck(now);
  if (time) {
    const day = scheduledDay(now, time);
    if (!day || (last && scheduledDay(last.at, time) === day)) return null;
  } else if (last && now.getTime() - last.at.getTime() < DAY) return null;
  return runFileCheck(now);
}
