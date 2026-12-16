import { eq, sql } from "drizzle-orm";
import { db, schema } from "../../db/index.ts";
import { KEIN_BELEG_HINWEIS, type ExtractedFields } from "./extraction-schema.ts";

/**
 * Laut KI gar kein Beleg (#2353): nach fertiger KI-Auslesung, deren Antwort es sagt, und nicht bei einer erkannten eigenen
 * Ausgangsrechnung, deren Hinweis vorgeht. Wartet der Beleg auf eine neue Auslesung oder ist sie fehlgeschlagen, gilt die
 * alte Antwort nicht mehr. Die eine Regel für Liste, Schnellsuche und Detailseite.
 */
export const keinBelegSql = (d: typeof schema.documents) =>
  sql<boolean>`coalesce(${d.extractedBy} = 'ki' and ${d.extractionStatus} = 'fertig' and (${d.extraction} ->> 'keinBeleg')::boolean
    and (${d.extraction} -> 'eigeneRechnung') is null, false)`;

/** keinBelegSql für einen Beleg, für die Detailseite */
export async function keinBelegLautKi(id: string): Promise<boolean> {
  const [zeile] = await db
    .select({ keinBeleg: keinBelegSql(schema.documents) })
    .from(schema.documents)
    .where(eq(schema.documents.id, id));
  return zeile?.keinBeleg ?? false;
}

/**
 * Laut KI gar kein Beleg: Nur der Absender bleibt, damit man in der Liste sieht, von wem es kam. Preise, Nummer und Datum
 * eines Angebots oder Katalogs sind keine Ausgabe und werden nicht gespeichert; Hinweise zu ihnen lässt toFields weg.
 */
export function ohneBelegdaten(fields: ExtractedFields): ExtractedFields {
  const { positionen: _zeilen, ...rest } = fields;
  return {
    ...rest,
    invoiceNumber: "",
    documentDate: null,
    dueDate: null,
    serviceFrom: null,
    serviceTo: null,
    reverseCharge: null,
    amounts: [],
    statedGross: null,
    abrechnung: null,
  };
}

/** Die Hinweise am Beleg ohne den zu „kein Beleg“; sie stehen mit „ · “ getrennt in einer Spalte */
export function ohneKeinBelegHinweis(hinweise: string | null): string | null {
  const rest = (hinweise ?? "").split(" · ").filter((h) => h !== "" && !h.startsWith(KEIN_BELEG_HINWEIS));
  return rest.length > 0 ? rest.join(" · ") : null;
}
