import { and, desc, eq, lt } from "drizzle-orm";
import { LEGACY_SOURCE } from "../../../lib/altbestand.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import type { LegacySource, LexofficeImportProgress } from "../../db/schema.ts";
import { storableText } from "./umzug-gemeinsam.ts";

/** Ohne Fortschritt und ohne laufenden Auftrag gilt ein Abruf nach drei Minuten als unterbrochen. */
export const STALE_MS = 3 * 60 * 1000;

/** Höchstens so oft schreibt ein Lauf seinen Fortschritt, außer mit `force` (Ende einer Phase). */
const SAVE_INTERVAL_MS = 1000;

const controllers = new Map<LegacySource, Map<string, AbortController>>();
const uploads = new Map<LegacySource, Set<string>>();

/** Je Quelle bleibt der Abbruch auf deren eigene Aufträge begrenzt. */
export function importControllersFor(source: LegacySource) {
  let running = controllers.get(source);
  if (!running) {
    running = new Map();
    controllers.set(source, running);
  }
  return running;
}

export function runningUploadsFor(source: LegacySource) {
  let running = uploads.get(source);
  if (!running) {
    running = new Set();
    uploads.set(source, running);
  }
  return running;
}

/** Fortschritt eines Laufs speichern; ohne `force` höchstens einmal je SAVE_INTERVAL_MS. */
export type Save = (force?: boolean) => Promise<void>;

/**
 * Speichert `progress` am Lauf `importId`. `q` ist `db` oder, wenn der Lauf eine Transaktion ist, deren `tx`.
 * Wann zuletzt gespeichert wurde, steht in `updated_at` am Lauf; ohne `force` schreibt das Update nur, wenn das länger
 * als SAVE_INTERVAL_MS her ist. `vorher` ergänzt den Fortschritt vor dem Schreiben (FastBill: Zähler der API-Aufrufe).
 */
export function progressSaver(q: Db | Tx, importId: string, progress: LexofficeImportProgress, vorher?: () => void): Save {
  return async (force = false) => {
    vorher?.();
    const lauf = eq(schema.lexofficeImports.id, importId);
    const faellig = force ? lauf : and(lauf, lt(schema.lexofficeImports.updatedAt, new Date(Date.now() - SAVE_INTERVAL_MS)));
    await q
      .update(schema.lexofficeImports)
      .set({ progress: storableText(progress), updatedAt: new Date() })
      .where(faellig);
  };
}

function interruptedMessage(source: LegacySource) {
  if (source === "sevdesk-export" || source === "papierkram-export") return "Der Lauf wurde unterbrochen. Lade den Export erneut hoch.";
  if (source === "wiso" || source === "buchhaltungsbutler") return "Der Import wurde unterbrochen. Ein neuer Import setzt dort fort.";
  return "Der Abruf wurde unterbrochen. Ein neuer Abruf setzt dort fort.";
}

/** Letzter Auftrag einer Quelle; verwaiste Aufträge nach einem Serverneustart abschließen. */
export async function latestImportFor(source: LegacySource) {
  const [row] = await db
    .select()
    .from(schema.lexofficeImports)
    .where(eq(schema.lexofficeImports.source, source))
    .orderBy(desc(schema.lexofficeImports.startedAt))
    .limit(1);
  if (!row) return null;
  const running = controllers.get(source)?.has(row.id) || uploads.get(source)?.has(row.id);
  const cutoff = new Date(Date.now() - STALE_MS);
  if (row.status === "laeuft" && !running && row.updatedAt < cutoff) {
    const [updated] = await db
      .update(schema.lexofficeImports)
      .set({ status: "abgebrochen", error: interruptedMessage(source), finishedAt: new Date() })
      .where(and(eq(schema.lexofficeImports.id, row.id), eq(schema.lexofficeImports.status, "laeuft"), lt(schema.lexofficeImports.updatedAt, cutoff)))
      .returning();
    return updated ?? row;
  }
  return row;
}

/** Beendet verwaiste Läufe vor dem Start. Der eindeutige Index bleibt die Sperre gegen gleichzeitige Starts. */
export async function refreshImportRuns() {
  for (const source of Object.keys(LEGACY_SOURCE) as LegacySource[]) await latestImportFor(source);
}

export async function finish(
  id: string,
  progress: LexofficeImportProgress,
  status: "fertig" | "fehler" | "abgebrochen",
  error: string | null,
  q: Db | Tx = db,
) {
  progress.phase = "fertig";
  await q
    .update(schema.lexofficeImports)
    .set({ status, error: storableText(error), progress: storableText(progress), updatedAt: new Date(), finishedAt: new Date() })
    .where(eq(schema.lexofficeImports.id, id));
}
