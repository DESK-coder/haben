import { desc, lte } from "drizzle-orm";
import { db, schema } from "./index.ts";

export type FileCheck = Omit<typeof schema.fileChecks.$inferSelect, "id">;

/**
 * Der letzte gespeicherte Lauf, ohne die Dateien erneut zu lesen. Läufe mit Zeitpunkt in der Zukunft (Uhr ging vor,
 * oder eine Zeile von außen; file_checks hat kein Audit-Log) zählen nicht, damit der nächste echte Lauf sie ablöst.
 */
export async function lastFileCheck(now = new Date()): Promise<FileCheck | null> {
  const [row] = await db
    .select()
    .from(schema.fileChecks)
    .where(lte(schema.fileChecks.at, now))
    .orderBy(desc(schema.fileChecks.at), desc(schema.fileChecks.id))
    .limit(1);
  if (!row) return null;
  const { id: _id, ...result } = row;
  return result;
}
