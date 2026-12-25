import { advanceBalanceDifference, type AdvanceBalanceChange } from "@haben/core";
import { and, asc, eq } from "drizzle-orm";
import { schema, type Tx } from "../../db/index.ts";

const mitKostenstelle = ({ lines }: AdvanceBalanceChange) => lines.some(({ kost1, kost2 }) => kost1 || kost2);

/** Die an einem Tag gebuchten Abgrenzungen einer Rechnung, ohne Paare, die sich schon aufheben (Rechnungsaustausch) */
async function offeneAbgrenzungen(tx: Tx, invoiceId: string, date: string, description: string): Promise<AdvanceBalanceChange[]> {
  const { journalEntries: entry, journalLines: line } = schema;
  const zeilen = await tx
    .select({ entryId: entry.id, account: line.account, debit: line.debit, credit: line.credit, kost1: line.kost1, kost2: line.kost2 })
    .from(line)
    .innerJoin(entry, eq(entry.id, line.entryId))
    .where(and(eq(entry.sourceType, "invoice"), eq(entry.sourceId, invoiceId), eq(entry.date, date), eq(entry.description, description)))
    .orderBy(asc(entry.createdAt), asc(entry.id));
  const offen: AdvanceBalanceChange[] = [];
  for (const id of new Set(zeilen.map(({ entryId }) => entryId))) {
    const lines = zeilen.filter(({ entryId }) => entryId === id).map(({ entryId: _, ...zeile }) => ({ ...zeile, taxCode: null }));
    const gegenstueck = offen.findIndex((andere) => !advanceBalanceDifference([], [andere, { date, lines }]).length);
    if (gegenstueck === -1) offen.push({ date, lines });
    else offen.splice(gegenstueck, 1);
  }
  return offen;
}

/**
 * Ein Storno vor der Leistung hebt die Abgrenzung von Rechnung und Korrekturen auf einmal auf. Haben nimmt jede dieser
 * Buchungen mit Kostenstelle einzeln zurück, als Spiegelbild (#3977). Zusammengelegt stünden verschiedene Kostenstellen
 * gegeneinander, und das passt nicht immer in DATEV-Sätze.
 *
 * Der Plan kennt je Tag nur die Summe; wie sie gebucht ist, steht nur im Journal. Gebucht wird trotzdem genau die geplante
 * Änderung, der Rest ohne Kostenstelle in einer Buchung. Ginge sie mit dem Gelesenen nicht auf, bleibt es bei ihr selbst.
 */
export async function abgrenzungenEinzeln(tx: Tx, invoiceId: string, aenderung: AdvanceBalanceChange, description: string): Promise<AdvanceBalanceChange[]> {
  const gebucht = await offeneAbgrenzungen(tx, invoiceId, aenderung.date, description);
  const einzeln = gebucht.filter(mitKostenstelle).flatMap((buchung) => advanceBalanceDifference([buchung], []));
  const rest = advanceBalanceDifference(einzeln, [aenderung]);
  return rest.some(mitKostenstelle) ? [aenderung] : [...einzeln, ...rest];
}
