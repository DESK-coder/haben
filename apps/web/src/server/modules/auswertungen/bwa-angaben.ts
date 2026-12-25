import type { WarumPosten } from "@haben/core";
import { inArray, sql } from "drizzle-orm";
import { schema, type Db, type Tx } from "../../db/index.ts";
import { bloecke } from "./euer-journal-buchungen.ts";

/* Rechnung bzw. Beleg und Kontakt hinter den Beträgen der BWA, für Drilldown, „Warum?“ (#1380) und die Vorbelegung des Plans (#1611) */

/** Rechnung und Beleg, zu denen eine Buchung gehört */
interface Verweis {
  rechnungId: string | null;
  belegId: string | null;
}

/** Was Haben zu einer Rechnung bzw. einem Beleg anzeigt: der Text des Vorgangs und der Kontakt */
export interface QuellenAngabe {
  /** Rechnungsnummer und Kunde bzw. Lieferant und Belegnummer */
  text: string;
  kontakt: WarumPosten["kontakt"];
}

/**
 * Text und Kontakt je Rechnung bzw. Beleg, gesammelt in Blöcken geladen. Kunde einer Rechnung ist der Name auf der Rechnung,
 * sonst der des Kontakts; Lieferant eines Belegs der verknüpfte Kontakt, sonst der Name am Beleg ohne Kontakt. Ein aus
 * Lexware Office übernommener Vorgang ohne Kontakt gehört über den archivierten Beleg zum Kontakt (wie auf der Kontaktseite,
 * belege/lieferant-belege.ts). Namen und USt-IdNr. von Vorgang und Kontakt fassen in „Warum?“ denselben Lieferanten bzw.
 * Kunden zusammen (lieferantGruppen, #1514).
 */
export async function quellenAngaben(treffer: readonly { quelle: Verweis }[], q: Db | Tx): Promise<Map<string, QuellenAngabe>> {
  const angaben = new Map<string, QuellenAngabe>();
  const rechnungen = [...new Set(treffer.flatMap((a) => (a.quelle.rechnungId ? [a.quelle.rechnungId] : [])))];
  const belege = [...new Set(treffer.flatMap((a) => (a.quelle.belegId ? [a.quelle.belegId] : [])))];
  const i = schema.invoices;
  const c = schema.contacts;
  const v = schema.lexofficeVouchers;
  const kontakt = { kontaktName: c.name, kontaktUstId: c.ustId };
  for (const block of bloecke(rechnungen))
    for (const r of await q
      .select({
        id: i.id,
        nummer: i.number,
        kontaktId: sql<string | null>`coalesce(${i.contactId}, ${v.contactId})`,
        kunde: sql<string | null>`coalesce(nullif(${i.buyer} ->> 'name', ''), ${c.name})`,
        ustId: sql<string | null>`${i.buyer} ->> 'ustId'`,
        ...kontakt,
      })
      .from(i)
      .leftJoin(v, sql`${v.id} = ${i.lexofficeVoucherId}`)
      .leftJoin(c, sql`${c.id} = coalesce(${i.contactId}, ${v.contactId})`)
      .where(inArray(i.id, block)))
      angaben.set(r.id, {
        text: [r.nummer ?? "Entwurf", r.kunde].filter(Boolean).join(" · "),
        kontakt: { id: r.kontaktId, name: r.kunde ?? "", namen: [r.kontaktName ?? ""], ustIds: [r.ustId ?? "", r.kontaktUstId ?? ""] },
      });
  const d = schema.documents;
  for (const block of bloecke(belege))
    for (const r of await q
      .select({
        id: d.id,
        lieferant: d.supplierName,
        nummer: d.invoiceNumber,
        datei: d.filename,
        ustId: d.supplierUstId,
        kontaktId: sql<string | null>`coalesce(${d.supplierContactId}, ${v.contactId})`,
        ...kontakt,
      })
      .from(d)
      .leftJoin(v, sql`${v.id} = ${d.lexofficeVoucherId}`)
      .leftJoin(c, sql`${c.id} = coalesce(${d.supplierContactId}, ${v.contactId})`)
      .where(inArray(d.id, block)))
      angaben.set(r.id, {
        text: [r.lieferant || r.datei, r.nummer].filter(Boolean).join(" · "),
        kontakt: {
          id: r.kontaktId,
          name: (r.kontaktId && r.kontaktName) || r.lieferant,
          namen: [r.lieferant],
          ustIds: [r.ustId, r.kontaktUstId ?? ""],
        },
      });
  return angaben;
}

export const angabeZu = (angaben: ReadonlyMap<string, QuellenAngabe>, { rechnungId, belegId }: Verweis) =>
  (rechnungId ? angaben.get(rechnungId) : undefined) ?? (belegId ? angaben.get(belegId) : undefined);
