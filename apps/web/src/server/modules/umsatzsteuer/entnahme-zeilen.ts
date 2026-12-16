import { abrechnungPrivatteil, PRIVATENTNAHME, type Abrechnungsposition, type Anteilszeile } from "@haben/core";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { db, schema, type Db, type Tx } from "../../db/index.ts";

/**
 * Netto und Steuer der Zeilen `privatentnahme` je Beleg (#1975). Eine Quelle für alle Leser der Vorsteuer: die
 * Nebenbücher (vorsteuer-belege.ts), die Zwischenkonten (vorsteuer-anteile.ts), die Gutschrift (gutschrift.ts) und die
 * Vorsteuer nach Leistungsdatum. Ohne Entnahmezeilen fehlt der Beleg in der Liste; dann gilt der Privatanteil in Prozent
 * (`belegPrivat` in packages/core/src/beleg-anteile.ts). Bei einer Abrechnung über einen Zeitraum sind die Positionen die
 * Aufstellung der Kosten und ihre Entnahme gilt für die Differenz (#3005, abrechnungPrivatteil): Maßgeblich ist der
 * Anteil an den Beträgen des Belegs, nicht die Entnahme der Aufstellung.
 */
export async function entnahmeZeilen(ids: readonly string[], q: Db | Tx): Promise<Map<string, Anteilszeile[]>> {
  const eindeutig = [...new Set(ids)];
  const result = new Map<string, Anteilszeile[]>();
  if (eindeutig.length === 0) return result;
  const rows = await q
    .select({
      documentId: schema.documentSplits.documentId,
      category: schema.documentSplits.category,
      taxRate: schema.documentSplits.taxRate,
      net: schema.documentSplits.net,
      tax: schema.documentSplits.tax,
    })
    .from(schema.documentSplits)
    .where(and(inArray(schema.documentSplits.documentId, eindeutig), eq(schema.documentSplits.category, PRIVATENTNAHME)));
  for (const row of rows) {
    const zeile: Anteilszeile = { category: PRIVATENTNAHME, taxRate: row.taxRate as number, net: row.net, tax: row.tax };
    result.set(row.documentId, [...(result.get(row.documentId) ?? []), zeile]);
  }
  // Abrechnung über einen Zeitraum (#3005): Ihre Entnahme gilt für die Differenz, gebucht wird sie so
  const abrechnungIds = (
    await q
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(and(inArray(schema.documents.id, eindeutig), isNotNull(schema.documents.abrechnung)))
  ).map((d) => d.id);
  if (abrechnungIds.length === 0) return result;
  const [splits, amounts] = await Promise.all([
    q
      .select({
        id: schema.documentSplits.id,
        documentId: schema.documentSplits.documentId,
        category: schema.documentSplits.category,
        taxRate: schema.documentSplits.taxRate,
        net: schema.documentSplits.net,
        tax: schema.documentSplits.tax,
        parentId: schema.documentSplits.parentId,
        allocation: schema.documentSplits.allocation,
      })
      .from(schema.documentSplits)
      .where(inArray(schema.documentSplits.documentId, abrechnungIds))
      .orderBy(asc(schema.documentSplits.documentId), asc(schema.documentSplits.position)),
    q
      .select({
        documentId: schema.documentAmounts.documentId,
        taxRate: schema.documentAmounts.taxRate,
        net: schema.documentAmounts.net,
        tax: schema.documentAmounts.tax,
      })
      .from(schema.documentAmounts)
      .where(inArray(schema.documentAmounts.documentId, abrechnungIds)),
  ]);
  // Der Verweis auf die Ausgangsposition zählt deren Platz in der Liste, wie in belege/positionen.ts
  const platzDer = new Map<string, number>();
  const zaehler = new Map<string, number>();
  for (const s of splits) {
    const platz = (zaehler.get(s.documentId) ?? 0) + 1;
    zaehler.set(s.documentId, platz);
    platzDer.set(s.id, platz);
  }
  const positionenJe = new Map<string, Abrechnungsposition[]>();
  for (const s of splits)
    positionenJe.set(s.documentId, [
      ...(positionenJe.get(s.documentId) ?? []),
      {
        category: s.category,
        taxRate: s.taxRate,
        net: s.net,
        tax: s.tax,
        parentId: s.parentId === null ? null : (platzDer.get(s.parentId) ?? null),
        allocation: s.allocation,
      },
    ]);
  for (const id of abrechnungIds) {
    const positionen = positionenJe.get(id) ?? [];
    const privat =
      positionen.length === 0
        ? null
        : abrechnungPrivatteil(
            amounts.filter((a) => a.documentId === id).map((a) => ({ taxRate: a.taxRate, net: a.net, tax: a.tax })),
            positionen,
          );
    if (!privat || privat.verschieden || privat.privatteil.length === 0) result.delete(id);
    else
      result.set(
        id,
        privat.privatteil.map((s) => ({ category: PRIVATENTNAHME, taxRate: s.rate, net: s.base, tax: s.tax })),
      );
  }
  return result;
}

/** Kennungen der Belege, deren Aufteilung eine Zeile `privatentnahme` trägt (#1975); für Skonto und die EÜR */
export async function documentsMitEntnahme(ids: readonly string[], q: Db | Tx = db): Promise<Set<string>> {
  return new Set((await entnahmeZeilen(ids, q)).keys());
}
