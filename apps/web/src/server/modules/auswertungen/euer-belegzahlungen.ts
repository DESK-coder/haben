import { ACCOUNTS, documentEuerEffects, journalDocumentEuerEffects, type DocumentEuerEffect, type EuerPayment } from "@haben/core";
import { inArray, sql } from "drizzle-orm";
import { schema, type Db, type Tx } from "../../db/index.ts";
import { abrechnungPrivatteil, auswertungsKontierung, positionenJeBeleg } from "../belege/index.ts";
import { loadOwnAccountNumbers } from "../eigene-konten/index.ts";
import { documentsMitEntnahme } from "../umsatzsteuer/index.ts";
import { documentTotalsById } from "./euer-belege.ts";
import { buchungenJe, offenerPosten, zwischenkontoAlsVorsteuer } from "./euer-journal-buchungen.ts";

/**
 * Teilabzüge und Belege mit Entnahmezeile über alle bisherigen Zahlungen fortschreiben, auch über den Jahreswechsel. Gelesen werden ausschließlich
 * vorhandene Zuordnungen, Verrechnungen und Kursdifferenzen; Skonto ist keine EÜR-Zahlung. Es wird nichts gespeichert.
 *
 * Belege mit Entnahmezeile lesen ihren Zahlungsanteil direkt aus den gebuchten Journalzeilen (#2041), Belege ohne sie
 * rechnen unverändert über `documentEuerEffects` (Akzeptanzkriterium 3).
 */
export async function belegZahlungsWirkungen(q: Db | Tx, ids: string[]): Promise<Map<string, DocumentEuerEffect>> {
  const result = new Map<string, DocumentEuerEffect>();
  if (ids.length === 0) return result;
  const { totals, selbstGeschuldet } = await documentTotalsById(ids, q);
  // Kumuliert fortgeschrieben werden Teilabzüge und Belege mit Entnahmezeile (#1975): Je Zahlung gerundet ergäben ihre
  // Zeilen über mehrere Raten einen Cent mehr oder weniger Aufwand als die Vollzahlung.
  const mitEntnahme = await documentsMitEntnahme(ids, q);
  const partial = ids.filter(
    (id) => mitEntnahme.has(id) || totals.get(id)?.taxes.some((t) => (t.vorsteuerAnteil ?? 0) > 0 && (t.vorsteuerAnteil ?? 10_000) < 10_000),
  );
  if (partial.length === 0) return result;
  const d = schema.documents;
  const docs = await q.select({ id: d.id, privateShare: d.privateShare, abrechnung: d.abrechnung }).from(d).where(inArray(d.id, partial));
  const amountRows = await q
    .select({
      documentId: schema.documentAmounts.documentId,
      taxRate: schema.documentAmounts.taxRate,
      net: schema.documentAmounts.net,
      tax: schema.documentAmounts.tax,
    })
    .from(schema.documentAmounts)
    .where(inArray(schema.documentAmounts.documentId, partial));
  const amountsJe = new Map<string, typeof amountRows>();
  for (const a of amountRows) amountsJe.set(a.documentId, [...(amountsJe.get(a.documentId) ?? []), a]);
  // Mit Kontonummer der eigenen Sachkonten: Die EÜR rundet Bewirtung je Journalzeile wie die Buchung (#1975)
  const eigene = await loadOwnAccountNumbers(q);
  const positionen = await positionenJeBeleg(partial, q);
  const gebucht = await buchungenJe(
    q,
    "document",
    partial.filter((id) => mitEntnahme.has(id)),
  );
  // Wie das bestehende Journalmodell (#864): Gegenzeilen wirken an a.date, sonst gilt der Bankbuchungstag.
  // § 11 Abs. 2 EStG betrifft das Abflussjahr; spätere Aufhebungen dürfen frühere Zahlungsanteile nicht neu runden.
  // Quelle: https://www.gesetze-im-internet.de/estg/__11.html
  const history = await q.execute<{ id: string; document_id: string; paid: number; reverses_id: string | null }>(sql`
    select id, document_id, paid, reverses_id from (
      select a.id, a.document_id, -a.amount as paid, a.reverses_id, coalesce(a.date, b.booking_date) as datum, a.created_at
        from allocations a join bank_transactions b on b.id = a.transaction_id
       where ${inArray(sql`a.document_id`, partial)} and a.kind = 'document'
      union all
      select id, document_id, -amount, reverses_id, date, created_at from document_settlements
       where ${inArray(schema.documentSettlements.documentId, partial)}
      union all
      select id, document_id, -amount, reverses_id, date, created_at from write_offs
       where ${inArray(schema.writeOffs.documentId, partial)} and kind = 'kursdifferenz'
    ) zahlungen order by datum, created_at, id`);
  for (const doc of docs) {
    // § 13b: die Zeilen behalten ihre Steuer; die EÜR rechnet mit selbstGeschuldet nur netto (euer-beleg.ts, #1975)
    const positionenDesBelegs = positionen.get(doc.id) ?? [];
    const { category, splits: lines } = auswertungsKontierung(positionenDesBelegs, eigene);
    // Abrechnung mit Privatanteil (#3005): Die Entnahme gilt für die Differenz, wie im Nebenbuch (euer-journal-nebenbuch)
    const privat = doc.abrechnung === null ? null : abrechnungPrivatteil(amountsJe.get(doc.id) ?? [], positionenDesBelegs);
    const payment: Extract<EuerPayment, { kind: "document" }> = {
      kind: "document",
      date: "",
      paid: 0,
      totals: totals.get(doc.id)!,
      privateShare: doc.privateShare,
      category,
      // Die Beträge einer Abrechnung sind die Differenz; die Kostenpositionen sind nur die Aufstellung (#3005)
      ...(doc.abrechnung === null && lines ? { splits: lines } : {}),
      ...(privat && !privat.verschieden && privat.privatteil.length > 0 ? { entnahme: privat.privatteil } : {}),
      ...(selbstGeschuldet.has(doc.id) ? { selbstGeschuldet: selbstGeschuldet.get(doc.id)! } : {}),
    };
    // `paid` ist bigint und kommt als Text; die EÜR rechnet mit Zahlen
    const events = [...history].filter((h) => h.document_id === doc.id).map((h) => ({ id: h.id, paid: Number(h.paid), reversesId: h.reverses_id }));
    const nebenbuch = documentEuerEffects(payment, events);
    if (!mitEntnahme.has(doc.id)) {
      for (const [id, effect] of nebenbuch) result.set(id, effect);
      continue;
    }
    // Gebuchte Zeilen ohne offenen Posten, die Zwischenkonten wie die entstandene Steuer (dieselbe Stelle wie euer-journal-wirkung)
    const buchungenDesBelegs = gebucht.get(doc.id) ?? [];
    const kontenrahmen = buchungenDesBelegs[0]?.kontenrahmen ?? "SKR03";
    const a = ACCOUNTS[kontenrahmen];
    const alle = buchungenDesBelegs.flatMap((b) => b.zeilen);
    const zeilen = zwischenkontoAlsVorsteuer(kontenrahmen, alle);
    const gesamt = alle.filter((z) => offenerPosten(kontenrahmen, z)).reduce((sum, z) => sum + z.debit - z.credit, 0);
    // Geparkte Vorsteuer zählt nur, soweit ein Ausgleich sie vom Zwischenkonto umbucht (vorsteuerAnteile / paidTaxShares)
    const geparkt = alle.some((z) => z.account === a.vorsteuerNochNichtAbziehbar)
      ? new Map([...nebenbuch].map(([id, effect]) => [id, effect.vorsteuer]))
      : undefined;
    for (const [id, effect] of journalDocumentEuerEffects(kontenrahmen, zeilen, gesamt, category === "anlage" ? "anlage" : "sonst", events, geparkt))
      result.set(id, effect);
  }
  return result;
}
